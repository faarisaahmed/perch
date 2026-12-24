//! H.264 through Media Foundation: the graphics chip's own encoder (NVIDIA, AMD, Intel, Qualcomm), or Microsoft's in
//! software. For now only `--selftest` uses it, to say what a PC has and how fast it is beside OpenH264.
//!
//! mfplat.dll is looked up at run time: N editions of Windows don't have it, and an import would keep roost.exe from
//! starting there at all.
use crate::media::h264::{Encoded, H264};
use crate::media::yuv::I420;
use std::ffi::c_void;
use std::mem::ManuallyDrop;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use windows::core::{s, w, Interface, GUID, HRESULT, PWSTR};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};
use windows::Win32::System::Variant::VARIANT;

type Make = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type MakeBuffer = unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT;
type Enum = unsafe extern "system" fn(GUID, u32, *const MFT_REGISTER_TYPE_INFO, *const MFT_REGISTER_TYPE_INFO, *mut *mut Option<IMFActivate>, *mut u32) -> HRESULT;

struct Mf { sample: Make, media_type: Make, buffer: MakeBuffer, list: Enum }

/// Media Foundation, started once and kept for as long as Roost runs.
fn mf() -> Result<&'static Mf, String> {
    static MF: OnceLock<Result<Mf, String>> = OnceLock::new();
    MF.get_or_init(|| unsafe {
        let dll: HMODULE = LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).map_err(|_| "this Windows has no Media Foundation")?;
        macro_rules! get { ($name:literal, $t:ty) => { std::mem::transmute::<_, $t>(GetProcAddress(dll, s!($name)).ok_or(concat!("no ", $name))?) } }
        let start = get!("MFStartup", Startup);
        start(MF_VERSION, MFSTARTUP_LITE).ok().map_err(|e| format!("MFStartup: {e}"))?;
        Ok(Mf { sample: get!("MFCreateSample", Make), media_type: get!("MFCreateMediaType", Make),
            buffer: get!("MFCreateMemoryBuffer", MakeBuffer), list: get!("MFTEnumEx", Enum) })
    }).as_ref().map_err(Clone::clone)
}

/// What a Media Foundation "create" call handed back, owned.
unsafe fn made<T: Interface>(what: &str, f: impl FnOnce(*mut *mut c_void) -> HRESULT) -> Result<T, String> {
    let mut p = std::ptr::null_mut();
    f(&mut p).ok().map_err(|e| format!("{what}: {e}"))?;
    if p.is_null() { return Err(format!("{what}: nothing")); }
    Ok(T::from_raw(p))
}

/// The H.264 encoders for NV12 pictures, best first: the graphics chip's, or those in software.
fn encoders(hardware: bool) -> Result<Vec<IMFActivate>, String> {
    let mf = mf()?;
    let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
    let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
    let flags = if hardware { MFT_ENUM_FLAG_HARDWARE.0 } else { MFT_ENUM_FLAG_SYNCMFT.0 } | MFT_ENUM_FLAG_SORTANDFILTER.0;
    let (mut list, mut n) = (std::ptr::null_mut::<Option<IMFActivate>>(), 0u32);
    unsafe {
        (mf.list)(MFT_CATEGORY_VIDEO_ENCODER, flags as u32, &input, &output, &mut list, &mut n).ok().map_err(|e| format!("MFTEnumEx: {e}"))?;
        if list.is_null() { return Ok(vec![]); }
        let out = (0..n as usize).filter_map(|i| std::ptr::read(list.add(i))).collect();
        CoTaskMemFree(Some(list as *const c_void));
        Ok(out)
    }
}

fn name_of(a: &IMFActivate) -> String {
    let (mut p, mut n) = (PWSTR::null(), 0u32);
    unsafe {
        if a.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut p, &mut n).is_err() || p.is_null() { return "unnamed".into(); }
        let s = p.to_string().unwrap_or_default();
        CoTaskMemFree(Some(p.0 as *const c_void));
        s
    }
}

/// Longer than this for one picture: it holds pictures back, or hangs.
const TOO_LONG: Duration = Duration::from_millis(500);

struct MfH264 {
    activate: IMFActivate,
    mft: IMFTransform,
    events: Option<IMFMediaEventGenerator>,
    api: Option<ICodecAPI>,
    input: u32,
    output: u32,
    width: usize,
    height: usize,
    fps: u32,
    /// Pictures an asynchronous encoder has asked for and not had yet.
    wanted: u32,
    /// Settings it would not take.
    refused: Vec<&'static str>,
}

impl MfH264 {
    fn new(activate: &IMFActivate, width: usize, height: usize, fps: u32, kbps: u32, high: bool) -> Result<Self, String> {
        let mf = mf()?;
        let err = |what: &'static str| move |e: windows::core::Error| format!("{what}: {e}");
        unsafe {
            let mft: IMFTransform = activate.ActivateObject().map_err(err("activate"))?;
            // Hardware encoders are asynchronous, and refuse every call until told that the caller knows.
            let is_async = mft.GetAttributes().ok().is_some_and(|a| {
                let is = a.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) != 0;
                if is { let _ = a.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1); }
                let _ = a.SetUINT32(&MF_LOW_LATENCY, 1);
                is
            });
            let events = if is_async { Some(mft.cast::<IMFMediaEventGenerator>().map_err(err("events"))?) } else { None };
            let (mut i, mut o) = ([0u32], [0u32]);
            let _ = mft.GetStreamIDs(&mut i, &mut o); // (not implemented means both are 0)
            let api = mft.cast::<ICodecAPI>().ok();
            let mut me = Self { activate: activate.clone(), mft, events, api, input: i[0], output: o[0], width, height, fps, wanted: 0, refused: vec![] };
            me.set("rate control", &CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR.0 as u32);
            me.set("bitrate", &CODECAPI_AVEncCommonMeanBitRate, kbps * 1000);
            me.set("no B-pictures", &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
            me.set("low latency", &CODECAPI_AVLowLatencyMode, true);

            // The output type goes first: encoders list no input types before it.
            let out = me.media_type(mf, MFVideoFormat_H264)?;
            out.SetUINT32(&MF_MT_AVG_BITRATE, kbps * 1000).map_err(err("bitrate"))?;
            out.SetUINT32(&MF_MT_MPEG2_PROFILE, if high { eAVEncH264VProfile_High.0 } else { eAVEncH264VProfile_ConstrainedBase.0 } as u32).map_err(err("profile"))?;
            me.mft.SetOutputType(me.output, &out, 0).map_err(err("output type"))?;
            let input = me.media_type(mf, MFVideoFormat_NV12)?;
            me.mft.SetInputType(me.input, &input, 0).map_err(err("input type"))?;
            me.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0).map_err(err("begin"))?;
            me.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0).map_err(err("start"))?;
            Ok(me)
        }
    }

    fn media_type(&self, mf: &Mf, subtype: GUID) -> Result<IMFMediaType, String> {
        let pair = |a: u32, b: u32| (a as u64) << 32 | b as u64;
        unsafe {
            let t: IMFMediaType = made("MFCreateMediaType", |p| (mf.media_type)(p))?;
            (|| {
                t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                t.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
                t.SetUINT64(&MF_MT_FRAME_SIZE, pair(self.width as u32, self.height as u32))?;
                t.SetUINT64(&MF_MT_FRAME_RATE, pair(self.fps, 1))?;
                t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pair(1, 1))?;
                t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                // BT.709 in video range, as media/yuv.rs makes them.
                t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
                t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
                t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
                t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)
            })().map_err(|e: windows::core::Error| format!("media type: {e}"))?;
            Ok(t)
        }
    }

    fn set(&mut self, what: &'static str, key: &GUID, value: impl Into<VARIANT>) {
        let value = value.into();
        let taken = self.api.as_ref().is_some_and(|a| unsafe { a.SetValue(key, &value) }.is_ok());
        if !taken && !self.refused.contains(&what) { self.refused.push(what); }
    }

    /// Waits for an asynchronous encoder's next event of this kind, counting the pictures it asks for on the way.
    fn wait(&mut self, kind: MF_EVENT_TYPE, until: Instant) -> Result<(), String> {
        let Some(events) = self.events.clone() else { return Ok(()) };
        loop {
            if kind == METransformNeedInput && self.wanted > 0 { self.wanted -= 1; return Ok(()); }
            match unsafe { events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(e) => {
                    let t = unsafe {
                        e.GetStatus().and_then(|s| s.ok()).map_err(|e| format!("the encoder failed: {e}"))?;
                        e.GetType().map_err(|e| e.to_string())? as i32
                    };
                    if t == METransformNeedInput.0 { self.wanted += 1; }
                    if t == kind.0 && kind != METransformNeedInput { return Ok(()); }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                    if Instant::now() >= until {
                        return Err(if kind == METransformNeedInput { "it asked for no picture" } else { "a picture went in and none came out" }.into());
                    }
                    std::thread::sleep(Duration::from_micros(200));
                }
                Err(e) => return Err(format!("events: {e}")),
            }
        }
    }

    /// One picture in and the same one out. None: its rate control left the picture out.
    fn encode(&mut self, pic: &I420, key: bool, pts_ms: u64) -> Result<Option<Encoded>, String> {
        if (pic.width, pic.height) != (self.width, self.height) { return Err("encode: picture size changed".into()); }
        let until = Instant::now() + TOO_LONG;
        if key { self.set("whole pictures on request", &CODECAPI_AVEncVideoForceKeyFrame, 1u32); }
        self.wait(METransformNeedInput, until)?;
        let sample = self.sample(pic, pts_ms)?;
        unsafe { self.mft.ProcessInput(self.input, &sample, 0) }.map_err(|e| format!("picture in: {e}"))?;
        self.wait(METransformHaveOutput, until)?;
        self.take()
    }

    fn sample(&self, pic: &I420, pts_ms: u64) -> Result<IMFSample, String> {
        let mf = mf()?;
        let (y, c) = (pic.y.len(), pic.u.len());
        let size = (y + 2 * c) as u32;
        unsafe {
            let buffer: IMFMediaBuffer = made("MFCreateMemoryBuffer", |p| (mf.buffer)(size, p))?;
            let sample: IMFSample = made("MFCreateSample", |p| (mf.sample)(p))?;
            (|| {
                let mut to = std::ptr::null_mut();
                buffer.Lock(&mut to, None, None)?;
                let to = std::slice::from_raw_parts_mut(to, size as usize);
                to[..y].copy_from_slice(&pic.y);
                for ((uv, u), v) in to[y..].chunks_exact_mut(2).zip(&pic.u).zip(&pic.v) { uv[0] = *u; uv[1] = *v; }
                buffer.Unlock()?;
                buffer.SetCurrentLength(size)?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(pts_ms as i64 * 10_000)?;
                sample.SetSampleDuration(10_000_000 / self.fps.max(1) as i64)
            })().map_err(|e: windows::core::Error| format!("sample: {e}"))?;
            Ok(sample)
        }
    }

    fn take(&mut self) -> Result<Option<Encoded>, String> {
        let mf = mf()?;
        for _ in 0..3 {
            unsafe {
                let info = self.mft.GetOutputStreamInfo(self.output).map_err(|e| format!("output: {e}"))?;
                let own = if info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0 { None } else {
                    let room = info.cbSize.max((self.width * self.height * 3 / 2) as u32);
                    let buffer: IMFMediaBuffer = made("MFCreateMemoryBuffer", |p| (mf.buffer)(room, p))?;
                    let sample: IMFSample = made("MFCreateSample", |p| (mf.sample)(p))?;
                    sample.AddBuffer(&buffer).map_err(|e| format!("output buffer: {e}"))?;
                    Some(sample)
                };
                let mut out = [MFT_OUTPUT_DATA_BUFFER { dwStreamID: self.output, pSample: ManuallyDrop::new(own), dwStatus: 0, pEvents: ManuallyDrop::new(None) }];
                let mut status = 0;
                let r = self.mft.ProcessOutput(0, &mut out, &mut status);
                let [mut out] = out;
                let sample = ManuallyDrop::take(&mut out.pSample);
                drop(ManuallyDrop::take(&mut out.pEvents));
                match r {
                    Ok(()) => {
                        let Some(sample) = sample else { return Ok(None) };
                        let keyframe = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
                        let buffer = sample.ConvertToContiguousBuffer().map_err(|e| format!("output: {e}"))?;
                        let (mut p, mut n) = (std::ptr::null_mut(), 0u32);
                        buffer.Lock(&mut p, None, Some(&mut n)).map_err(|e| format!("output: {e}"))?;
                        let annex_b = if n == 0 { vec![] } else { std::slice::from_raw_parts(p, n as usize).to_vec() };
                        let _ = buffer.Unlock();
                        return Ok(if annex_b.is_empty() { None } else { Some(Encoded { keyframe, annex_b }) });
                    }
                    Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                    Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                        // It filled its output type in (the headers, usually) and wants that agreed to.
                        let t = self.mft.GetOutputAvailableType(self.output, 0).map_err(|e| format!("new output type: {e}"))?;
                        self.mft.SetOutputType(self.output, &t, 0).map_err(|e| format!("new output type: {e}"))?;
                        self.wait(METransformHaveOutput, Instant::now() + TOO_LONG)?;
                    }
                    Err(e) => return Err(format!("picture out: {e}")),
                }
            }
        }
        Err("its output type kept changing".into())
    }
}

impl Drop for MfH264 {
    fn drop(&mut self) {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            let _ = self.activate.ShutdownObject();
        }
    }
}

const W: usize = 1920;
const H: usize = 1080;
const PICTURES: usize = 60;
/// A whole picture is asked for here, as a viewer that lost one does.
const ASKED_AT: usize = 40;

/// Times one encoder on the test pattern at 1080p, and decodes what it made to see how close it is.
fn time(started: Instant, pics: &[I420], mut encode: impl FnMut(&I420, bool, u64) -> Result<Option<Encoded>, String>) -> Result<String, String> {
    let made_ms = started.elapsed().as_secs_f64() * 1000.0;
    let mut dec = openh264::decoder::Decoder::new().map_err(|e| e.to_string())?;
    let (mut took, mut first, mut bytes, mut none, mut unread, mut err, mut read) = (vec![], 0.0, 0usize, 0, 0, 0f64, 0u32);
    let mut answered = false;
    for (i, pic) in pics.iter().enumerate() {
        let t = Instant::now();
        let out = encode(pic, i == 0 || i == ASKED_AT, i as u64 * 1000 / 60)?;
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        if i == 0 { first = ms } else { took.push(ms) }
        let Some(f) = out else { none += 1; continue };
        if i == ASKED_AT { answered = f.keyframe; }
        bytes += f.annex_b.len();
        match dec.decode(&f.annex_b) {
            Ok(Some(yuv)) => {
                use openh264::formats::YUVSource;
                if yuv.dimensions() != (W, H) { unread += 1; continue; }
                let (stride, y) = (yuv.strides().0, yuv.y());
                let sum: u64 = (0..H).map(|r| y[r * stride..][..W].iter().zip(&pic.y[r * W..][..W]).map(|(a, b)| (a.abs_diff(*b) as u64).pow(2)).sum::<u64>()).sum();
                err += sum as f64 / (W * H) as f64;
                read += 1;
            }
            _ => unread += 1,
        }
    }
    took.sort_by(f64::total_cmp);
    let psnr = if read == 0 { 0.0 } else { 10.0 * (65025.0 / (err / read as f64).max(1e-6)).log10() };
    Ok(format!("made in {made_ms:.0} ms, first picture {first:.1} ms, then {:.1} ms median, {:.1} p95; {} KB, {psnr:.1} dB; {none} left out, {unread} not decoded, whole picture on request: {}",
        took[took.len() / 2], took[took.len() * 95 / 100], bytes / 1000, if answered { "yes" } else { "no" }))
}

/// Every H.264 encoder this PC has, one line each, beside OpenH264 on the same pictures. No hardware one is no failure.
/// Each is named before it starts, so a crash in a graphics driver says whose it is.
pub fn selftest(say: impl Fn(&str)) {
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
    let pics: Vec<I420> = (0..PICTURES).map(|i| { let mut p = I420::new(W, H); crate::media::synthetic::draw(&mut p, i as u64, None); p }).collect();
    let result = |r: Result<String, String>| say(&format!("  {}", r.unwrap_or_else(|e| format!("doesn't work: {e}"))));
    say("1080p with OpenH264:");
    let started = Instant::now();
    result(H264::for_viewers(W, H, 60, 6000, None, true).and_then(|mut e| time(started, &pics, |p, k, t| e.encode(p, k, t))));
    for hardware in [true, false] {
        let kind = if hardware { "the graphics chip" } else { "Media Foundation in software" };
        say(&format!("1080p with {kind}:"));
        match encoders(hardware) {
            Err(e) => say(&format!("  not here: {e}")),
            Ok(list) if list.is_empty() => say("  no encoder on this PC"),
            Ok(list) => for a in &list {
                say(&format!("  {}:", name_of(a)));
                let started = Instant::now();
                result(MfH264::new(a, W, H, 60, 6000, true).and_then(|mut e| {
                    let said = time(started, &pics, |p, k, t| e.encode(p, k, t))?;
                    Ok(if e.refused.is_empty() { said } else { format!("{said}; refused: {}", e.refused.join(", ")) })
                }));
            },
        }
    }
}
