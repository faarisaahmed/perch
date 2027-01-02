//! Sound on Windows (WASAPI).
//!
//! What the PC plays goes to the viewer through *process loopback* (Windows 10 2004+), told to leave out Roost's
//! own process: so the viewer's microphone, which Roost plays here, never comes back to them as an echo. On older
//! Windows it falls back to ordinary loopback of the default output. While someone is connected the PC's own
//! speakers can be turned down ("PC speakers" level): process loopback takes the sound before the output's volume,
//! so the viewer still hears it at full level. The volume is put back when the session ends.
//!
//! The viewer's microphone is played on a chosen output (AudioOut), by device id, or the default one.
use crate::levels::{Control, Speakers};
use crate::system::{AudioCapture, AudioSink};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use windows::core::{implement, Interface, Ref, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
use windows::Win32::System::Com::*;
use windows::Win32::System::Threading::{CreateEventW, GetCurrentProcessId, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;
use windows::Win32::Foundation::PROPERTYKEY;

const RATE: u32 = 48_000;

fn com() { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); } }

fn float_stereo_48k() -> WAVEFORMATEX {
    WAVEFORMATEX { wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16, nChannels: 2, nSamplesPerSec: RATE, nAvgBytesPerSec: RATE * 8,
        nBlockAlign: 8, wBitsPerSample: 32, cbSize: 0 }
}

/// Process loopback is in Windows 10 version 2004 (build 19041) and later.
pub fn process_loopback_available() -> bool { super::build_number() >= 19041 }

// ---- the outputs' volume (for "PC speakers") -----------------------------------------------------------

static DOWN: Mutex<Speakers<Volume>> = Mutex::new(Speakers::new());

fn down() -> std::sync::MutexGuard<'static, Speakers<Volume>> { DOWN.lock().unwrap_or_else(|e| e.into_inner()) }

fn note() -> std::path::PathBuf { crate::options::paths::home().join("speakers.json") }

/// The PC's own speakers, 0 (silent) to 1 (as they were). Only with process loopback, where the viewer's copy is taken
/// before the volume.
pub fn speakers(level: f64) {
    if !process_loopback_available() { return; }
    com();
    down().turn(level as f32, endpoints, &note());
}

/// At the start and every few seconds: outputs left turned down that are there (again).
pub fn speakers_recover() {
    com();
    down().recover(endpoints, &note());
}

/// Outputs plugged in or chosen since then are turned down too. Called often, so it does nothing while nothing is down.
pub fn speakers_again() {
    let level = { let d = down(); if !d.is_down() { return; } d.level() };
    speakers(level as f64);
}

// SAFETY: the endpoint volume interface is free-threaded (MTA), and only used from the controller's thread.
struct Volume(IAudioEndpointVolume);
unsafe impl Send for Volume {}

impl Control for Volume {
    fn get(&self) -> Option<f32> { unsafe { self.0.GetMasterVolumeLevelScalar() }.ok() }
    fn set(&self, to: f32) -> bool { unsafe { self.0.SetMasterVolumeLevelScalar(to, std::ptr::null()) }.is_ok() }
}

/// The volume controls of the outputs in use: the default one, or all of them.
fn endpoints(only_default: bool) -> Vec<(String, Volume)> {
    let mut out = vec![];
    unsafe {
        let Ok(e) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) else { return out };
        let mut add = |d: IMMDevice| {
            let (Ok(id), Ok(v)) = (d.GetId(), d.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)) else { return };
            out.push((pwstr(id), Volume(v)));
        };
        if only_default { if let Ok(d) = e.GetDefaultAudioEndpoint(eRender, eConsole) { add(d); } return out; }
        let Ok(list) = e.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return out };
        for i in 0..list.GetCount().unwrap_or(0) { if let Ok(d) = list.Item(i) { add(d); } }
    }
    out
}

// ---- capture -------------------------------------------------------------------------------------------------------

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated(mpsc::Sender<()>);

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _op: Ref<IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

/// An audio client for everything the PC plays except Roost's own sound.
fn process_loopback_client() -> Result<IAudioClient, String> {
    unsafe {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 { ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: GetCurrentProcessId(), ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE } },
        };
        // Never dropped: dropping one has Windows free what it points to, and `params` is on this stack. Windows ends a
        // program for that at once, with nothing logged: every session with sound ended Roost just as it began.
        let pv = std::mem::ManuallyDrop::new(PROPVARIANT { Anonymous: PROPVARIANT_0 { Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
            vt: VT_BLOB, wReserved1: 0, wReserved2: 0, wReserved3: 0,
            Anonymous: PROPVARIANT_0_0_0 { blob: windows::Win32::System::Com::BLOB {
                cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32, pBlobData: &mut params as *mut _ as *mut u8 } },
        }) } });
        let (tx, rx) = mpsc::channel();
        let handler: IActivateAudioInterfaceCompletionHandler = Activated(tx).into();
        let op = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*pv), &handler)
            .map_err(|e| format!("process loopback: {e}"))?;
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "process loopback didn't start".to_string())?;
        let (mut hr, mut unknown) = (windows::core::HRESULT(0), None);
        op.GetActivateResult(&mut hr, &mut unknown).map_err(|e| e.to_string())?;
        hr.ok().map_err(|e| format!("process loopback: {e}"))?;
        unknown.ok_or("no audio client")?.cast::<IAudioClient>().map_err(|e| e.to_string())
    }
}

/// The incoming format, and how to turn it into 48 kHz stereo floats.
#[derive(Clone, Copy)]
struct Format { rate: u32, channels: usize, float: bool, bits: u16 }

impl Format {
    unsafe fn of(f: *const WAVEFORMATEX) -> Self {
        let w = unsafe { *f };
        let mut float = w.wFormatTag == WAVE_FORMAT_IEEE_FLOAT as u16;
        if w.wFormatTag == WAVE_FORMAT_EXTENSIBLE as u16 {
            let x = unsafe { *(f as *const WAVEFORMATEXTENSIBLE) };
            let sub = x.SubFormat;
            float = sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
            if !float && sub != KSDATAFORMAT_SUBTYPE_PCM { warn!("unusual sound format; it may sound wrong"); }
        }
        Self { rate: w.nSamplesPerSec, channels: w.nChannels.max(1) as usize, float, bits: w.wBitsPerSample }
    }

    /// Interleaved stereo floats at the source rate.
    fn to_stereo(&self, data: &[u8], frames: usize, out: &mut Vec<f32>) {
        out.clear();
        let bps = (self.bits / 8) as usize;
        let sample = |i: usize| -> f32 {
            let b = &data[i * bps..i * bps + bps];
            match (self.float, bps) {
                (true, 4) => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
                (false, 2) => i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0,
                (false, 3) => (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0,
                (false, 4) => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0,
                _ => 0.0,
            }
        };
        for f in 0..frames {
            let base = f * self.channels;
            let (l, r) = if self.channels == 1 { let v = sample(base); (v, v) } else { (sample(base), sample(base + 1)) };
            out.push(l);
            out.push(r);
        }
    }
}

/// A small linear resampler for stereo frames, keeping its position between buffers.
struct Resampler { ratio: f64, pos: f64, last: (f32, f32) }

impl Resampler {
    fn run(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        if (self.ratio - 1.0).abs() < 1e-9 { out.extend_from_slice(input); return; }
        let n = input.len() / 2;
        let at = |i: isize| -> (f32, f32) { if i < 0 { self.last } else { (input[i as usize * 2], input[i as usize * 2 + 1]) } };
        while self.pos < n as f64 - 1.0 + 1.0 {
            let i = self.pos.floor() as isize - 1;
            let t = (self.pos - self.pos.floor()) as f32;
            let (a, b) = (at(i), at(i + 1));
            out.push(a.0 + (b.0 - a.0) * t);
            out.push(a.1 + (b.1 - a.1) * t);
            self.pos += self.ratio;
        }
        self.pos -= n as f64;
        if n > 0 { self.last = (input[(n - 1) * 2], input[(n - 1) * 2 + 1]); }
    }
}

pub struct Loopback {
    stop: Arc<AtomicBool>,
    /// Waiting for Windows to hand the sound over: up to 5 s, which whoever stops the capture doesn't wait for.
    opening: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

pub fn capture(mut sink: AudioSink) -> Result<Box<dyn AudioCapture>, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let s = stop.clone();
    let opening = Arc::new(AtomicBool::new(false));
    let o = opening.clone();
    let thread = std::thread::Builder::new().name("roost-sound".into()).spawn(move || {
        com();
        keep_going(&s, ready_tx, |start| {
            o.store(true, Ordering::Relaxed);
            let opened = open_loopback(start.tell.is_some());
            o.store(false, Ordering::Relaxed);
            let (client, process_mode) = opened?;
            run_capture(client, process_mode, &s, &mut sink, start)
        });
    }).map_err(|e| e.to_string())?;
    // (Too late is never: started after all, it would feed its sound beside the next capture's.)
    ready_rx.recv_timeout(Duration::from_secs(6)).map_err(|_| { stop.store(true, Ordering::Relaxed); "sound capture didn't start".to_string() })??;
    Ok(Box::new(Loopback { stop, opening, thread: Some(thread) }))
}

/// Who waits for the first start, and when the capture last started.
struct Start { tell: Option<mpsc::Sender<Result<(), String>>>, at: Option<std::time::Instant> }

impl Start {
    fn started(&mut self) {
        self.at = Some(std::time::Instant::now());
        match self.tell.take() { Some(t) => { let _ = t.send(Ok(())); } None => info!("sound capture runs again") }
    }
}

const SOUND_AGAIN: Duration = Duration::from_millis(250);
const SOUND_AGAIN_MOST: Duration = Duration::from_secs(4);

/// Runs the capture, and again after an error: Windows takes the sound back when its audio service starts anew, or an output
/// goes away or changes its format. (One such error was the end of the sound until everybody had left.) If it never
/// started at all, whoever waits for it is told, and goes on without sound.
fn keep_going(stop: &AtomicBool, tell: mpsc::Sender<Result<(), String>>, mut run: impl FnMut(&mut Start) -> Result<(), String>) {
    let mut start = Start { tell: Some(tell), at: None };
    let mut wait = SOUND_AGAIN;
    while !stop.load(Ordering::Relaxed) {
        start.at = None;
        let Err(e) = run(&mut start) else { return };
        if let Some(tell) = start.tell.take() { let _ = tell.send(Err(e)); return; }
        if start.at.is_some_and(|t| t.elapsed() > SOUND_AGAIN_MOST) { wait = SOUND_AGAIN; }
        if wait == SOUND_AGAIN { warn!("sound capture stopped: {e}; starting it again"); }
        let until = std::time::Instant::now() + wait;
        while std::time::Instant::now() < until && !stop.load(Ordering::Relaxed) { std::thread::sleep(Duration::from_millis(20)); }
        wait = (wait * 2).min(SOUND_AGAIN_MOST);
    }
}

fn open_loopback(first: bool) -> Result<(IAudioClient, bool), String> {
    match process_loopback_available().then(process_loopback_client) {
        Some(Ok(c)) => Ok((c, true)),
        other => {
            if let (true, Some(Err(e))) = (first, other) { info!("{e}; using ordinary loopback"); }
            default_loopback_client().map(|c| (c, false))
        }
    }
}

fn default_loopback_client() -> Result<IAudioClient, String> {
    unsafe {
        let e: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        let d = e.GetDefaultAudioEndpoint(eRender, eConsole).map_err(|_| "This PC has no sound output.".to_string())?;
        d.Activate::<IAudioClient>(CLSCTX_ALL, None).map_err(|e| e.to_string())
    }
}

fn run_capture(client: IAudioClient, process_mode: bool, stop: &AtomicBool, sink: &mut AudioSink,
               start: &mut Start) -> Result<(), String> {
    unsafe {
        let event = CreateEventW(None, false, false, None).map_err(|e| e.to_string())?;
        let _guard = scopeguard(event);
        let wanted = float_stereo_48k();
        let format = if process_mode {
            // Process loopback has no mix format of its own: it delivers whatever is asked for.
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                200_000, 0, &wanted, None).map_err(|e| format!("Initialize: {e}"))?;
            client.SetEventHandle(event).map_err(|e| e.to_string())?;
            Format { rate: RATE, channels: 2, float: true, bits: 32 }
        } else {
            let mix = client.GetMixFormat().map_err(|e| e.to_string())?;
            let f = Format::of(mix);
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 200_000, 0, mix, None).map_err(|e| format!("Initialize: {e}"))?;
            CoTaskMemFree(Some(mix as *const _));
            f
        };
        let cap: IAudioCaptureClient = client.GetService().map_err(|e| e.to_string())?;
        client.Start().map_err(|e| e.to_string())?;
        start.started();
        let mut stereo = Vec::new();
        let mut resampled = Vec::new();
        let mut rs = Resampler { ratio: format.rate as f64 / RATE as f64, pos: 0.0, last: (0.0, 0.0) };
        while !stop.load(Ordering::Relaxed) {
            if process_mode { WaitForSingleObject(event, 20); } else { std::thread::sleep(Duration::from_millis(10)); }
            loop {
                let n = cap.GetNextPacketSize().map_err(|e| e.to_string())?;
                if n == 0 { break; }
                let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0u32, 0u32);
                cap.GetBuffer(&mut data, &mut frames, &mut flags, None, None).map_err(|e| e.to_string())?;
                let now = crate::clock::now_us();
                let bytes = frames as usize * format.channels * (format.bits / 8) as usize;
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    stereo.clear();
                    stereo.resize(frames as usize * 2, 0.0);
                } else {
                    format.to_stereo(std::slice::from_raw_parts(data, bytes), frames as usize, &mut stereo);
                }
                cap.ReleaseBuffer(frames).map_err(|e| e.to_string())?;
                rs.run(&stereo, &mut resampled);
                if !resampled.is_empty() {
                    let dur = (resampled.len() / 2) as u64 * 1_000_000 / RATE as u64;
                    sink(&resampled, now.saturating_sub(dur));
                }
            }
        }
        let _ = client.Stop();
        Ok(())
    }
}

struct EventGuard(HANDLE);
impl Drop for EventGuard { fn drop(&mut self) { unsafe { let _ = CloseHandle(self.0); } } }
fn scopeguard(h: HANDLE) -> EventGuard { EventGuard(h) }

impl AudioCapture for Loopback {
    fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // (Left alone while opening, it ends by itself: nothing is heard from it once `stop` is set.)
        if let Some(t) = self.thread.take() { if !self.opening.load(Ordering::Relaxed) { let _ = t.join(); } }
    }
}

impl Drop for Loopback { fn drop(&mut self) { self.stop(); } }

// ---- outputs ---------------------------------------------------------------------------------------------------

const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 14 };

/// The PC's sound outputs: (device id, name, is the default).
pub fn outputs() -> Vec<(String, String, bool)> {
    com();
    let mut out = vec![];
    unsafe {
        let Ok(e) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) else { return out };
        let default = e.GetDefaultAudioEndpoint(eRender, eConsole).ok().and_then(|d| d.GetId().ok()).map(|p| pwstr(p)).unwrap_or_default();
        let Ok(list) = e.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return out };
        for i in 0..list.GetCount().unwrap_or(0) {
            let Ok(d) = list.Item(i) else { continue };
            let Ok(id) = d.GetId() else { continue };
            let id = pwstr(id);
            let name = d.OpenPropertyStore(STGM_READ).ok().and_then(|s| s.GetValue(&PKEY_DEVICE_FRIENDLY_NAME).ok())
                .map(|v| v.to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Sound output".into());
            out.push((id.clone(), name, id == default));
        }
    }
    out
}

unsafe fn pwstr(p: PWSTR) -> String {
    let s = unsafe { p.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(p.0 as *const _)); }
    s
}

static LAST_OUTPUTS: Mutex<Vec<(String, String, bool)>> = Mutex::new(Vec::new());

/// True when the list changed since last asked.
pub fn outputs_changed() -> bool {
    let now = outputs();
    let mut last = LAST_OUTPUTS.lock().unwrap();
    if *last == now { return false; }
    *last = now;
    true
}

// ---- playing the viewer's microphone -----------------------------------------------------------------------------

pub struct AudioOut {
    tx: mpsc::SyncSender<Vec<f32>>,
    failed: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
}

impl AudioOut {
    pub fn open(device: Option<&str>) -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel::<Vec<f32>>(50);
        let failed = Arc::new(Mutex::new(None));
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel();
        let (f, s, dev) = (failed.clone(), stop.clone(), device.map(str::to_owned));
        std::thread::Builder::new().name("roost-mic-out".into()).spawn(move || {
            com();
            if let Err(e) = play(dev.as_deref(), rx, &s, &ready_tx) {
                let _ = ready_tx.send(Err(e.clone()));
                *f.lock().unwrap() = Some(e);
            }
        }).map_err(|e| e.to_string())?;
        // (One that starts later than that ends at once: nobody would stop it.)
        ready_rx.recv_timeout(Duration::from_secs(5)).map_err(|_| { stop.store(true, Ordering::Relaxed); "the sound output didn't start".to_string() })??;
        Ok(Self { tx, failed, stop })
    }

    pub fn push(&mut self, pcm: &[f32]) -> Result<(), String> {
        if let Some(e) = self.failed.lock().unwrap().clone() { return Err(e); }
        // A full queue means the output stalled: drop rather than build up delay.
        let _ = self.tx.try_send(pcm.to_vec());
        Ok(())
    }
}

impl Drop for AudioOut { fn drop(&mut self) { self.stop.store(true, Ordering::Relaxed); } }

/// Plays until it is stopped. Without a chosen output it goes along when the PC's own changes (headphones plugged in, or gone).
fn play(device: Option<&str>, rx: mpsc::Receiver<Vec<f32>>, stop: &AtomicBool, ready: &mpsc::Sender<Result<(), String>>) -> Result<(), String> {
    let mut queue = std::collections::VecDeque::new();
    let (mut played, mut lost) = (false, 0);
    loop {
        let mut from = None;
        let end = play_on(device, &rx, stop, &mut queue, || { let _ = ready.send(Ok(())); from = Some(std::time::Instant::now()); });
        played |= from.is_some();
        // (Not one that starts and fails over and over, nor one that takes long to fail.)
        if from.is_some_and(|f| f.elapsed() > Duration::from_secs(10)) { lost = 0; }
        match end {
            Ok(Ended::Stopped) => return Ok(()),
            Ok(Ended::Moved) => info!("microphone: the PC's sound output changed, going along"),
            // The next one may take a moment to become the PC's own: five seconds at most.
            Err(e) => {
                lost += 1;
                if !played || device.is_some() || lost > 25 { return Err(e); }
                if lost == 1 { info!("microphone: its sound output went away ({e}), looking for the next"); }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        if stop.load(Ordering::Relaxed) { return Ok(()); }
    }
}

enum Ended { Stopped, Moved }

fn play_on(device: Option<&str>, rx: &mpsc::Receiver<Vec<f32>>, stop: &AtomicBool, queue: &mut std::collections::VecDeque<f32>, started: impl FnOnce()) -> Result<Ended, String> {
    unsafe {
        let e: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        let d = match device {
            Some(id) => {
                let w: Vec<u16> = id.encode_utf16().chain([0]).collect();
                e.GetDevice(PCWSTR(w.as_ptr())).map_err(|_| "That sound output is no longer connected.".to_string())?
            }
            None => e.GetDefaultAudioEndpoint(eRender, eConsole).map_err(|_| "This PC has no sound output.".to_string())?,
        };
        let client: IAudioClient = d.Activate(CLSCTX_ALL, None).map_err(|e| e.to_string())?;
        let fmt = float_stereo_48k();
        // Windows converts to the output's own format and rate.
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            1_000_000, 0, &fmt, None).map_err(|e| format!("Initialize: {e}"))?;
        let size = client.GetBufferSize().map_err(|e| e.to_string())?;
        let render: IAudioRenderClient = client.GetService().map_err(|e| e.to_string())?;
        client.Start().map_err(|e| e.to_string())?;
        started();
        // (What was said while there was no output is not said late.)
        queue.clear();
        while rx.try_recv().is_ok() {}
        let id = d.GetId().map(|p| pwstr(p)).unwrap_or_default();
        let mut looked = std::time::Instant::now();
        // About 60 ms of the viewer's voice is kept in hand before playing, to ride out network jitter.
        let prime = (RATE as usize * 6 / 100) * 2;
        let mut primed = false;
        while !stop.load(Ordering::Relaxed) {
            if device.is_none() && looked.elapsed() >= Duration::from_secs(1) {
                looked = std::time::Instant::now();
                let now = e.GetDefaultAudioEndpoint(eRender, eConsole).ok().and_then(|d| d.GetId().ok()).map(|p| pwstr(p));
                if !id.is_empty() && now.is_some_and(|n| n != id) { let _ = client.Stop(); return Ok(Ended::Moved); }
            }
            while let Ok(chunk) = rx.try_recv() { queue.extend(chunk); }
            if !primed && queue.len() >= prime { primed = true; }
            // Too far behind (over 300 ms): skip ahead.
            if queue.len() > RATE as usize * 6 / 10 { let n = queue.len() - prime; queue.drain(..n & !1); }
            let padding = client.GetCurrentPadding().map_err(|e| e.to_string())?;
            let free = (size - padding) as usize;
            if free > 0 && primed {
                let n = free.min(queue.len() / 2);
                if n > 0 {
                    let buf = render.GetBuffer(n as u32).map_err(|e| e.to_string())?;
                    let out = std::slice::from_raw_parts_mut(buf as *mut f32, n * 2);
                    for v in out.iter_mut() { *v = queue.pop_front().unwrap_or(0.0); }
                    render.ReleaseBuffer(n as u32, 0).map_err(|e| e.to_string())?;
                }
                if queue.is_empty() { primed = false; }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = client.Stop();
        Ok(Ended::Stopped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The PC's own sound, started and stopped twice as two sessions do. A PC without sound may refuse: that is an
    /// error, not the end of Roost (and of this test run), which freeing Windows' parameter block twice was.
    /// On a PC with outputs: all silent, and all as before afterwards. (Build machines have none.)
    #[test]
    fn the_speakers_go_silent_and_come_back() {
        if std::env::var_os("CI").is_none() { return; }
        com();
        let look = || endpoints(false).iter().map(|(_, v)| v.get().unwrap_or(-1.0)).collect::<Vec<f32>>();
        let before = look();
        println!("outputs: {before:?}");
        speakers(0.0);
        speakers_again();
        assert!(look().iter().all(|v| *v == 0.0), "{:?}", look());
        // Switched off here: the next start puts them back.
        assert_eq!(note().exists(), !before.is_empty());
        speakers_recover();
        assert!(look().iter().all(|v| *v == 0.0), "not while they are to be silent");
        *down() = Speakers::new();
        speakers_recover();
        assert!(look().iter().zip(&before).all(|(a, b)| (a - b).abs() < 0.01), "recovered: {before:?} then {:?}", look());
        speakers(0.5);
        speakers(1.0);
        assert!(!note().exists());
        assert!(look().iter().zip(&before).all(|(a, b)| (a - b).abs() < 0.01), "{before:?} then {:?}", look());
    }

    #[test]
    fn sound_taken_back_by_windows_is_opened_again() {
        let stop = AtomicBool::new(false);
        let (tx, rx) = mpsc::channel();
        let mut runs = 0;
        keep_going(&stop, tx, |start| {
            runs += 1;
            start.started();
            if runs == 3 { stop.store(true, Ordering::Relaxed); return Ok(()); }
            Err("the device went away".into())
        });
        assert_eq!(runs, 3);
        assert_eq!(rx.recv().unwrap(), Ok(()));
        // No sound to begin with: said, and not tried for ever.
        let (tx, rx) = mpsc::channel();
        let mut runs = 0;
        keep_going(&AtomicBool::new(false), tx, |_| { runs += 1; Err("no output".into()) });
        assert_eq!((runs, rx.recv().unwrap()), (1, Err("no output".to_string())));
    }

    #[test]
    fn sound_capture_starts_and_stops() {
        com();
        for _ in 0..2 {
            match process_loopback_client() { Ok(_) => println!("process loopback: started"), Err(e) => println!("process loopback: {e}") }
            match capture(Box::new(|_: &[f32], _: u64| {})) {
                Ok(mut c) => { std::thread::sleep(Duration::from_millis(300)); c.stop(); println!("sound capture: ran"); }
                Err(e) => println!("sound capture: {e}"),
            }
        }
    }
}
