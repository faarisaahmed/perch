//! H.264 encoding with OpenH264 (Cisco, BSD): software, so it works on every Windows PC, including N editions with
//! no Media Foundation. Constrained Baseline, which every browser decodes; its rate control meets the bitrate by
//! skipping frames rather than overshooting (the same behaviour Perch gets from VideoToolbox's low-latency mode).
use super::yuv::I420;
use openh264_sys2::{ISVCEncoder, SEncParamExt, SFrameBSInfo};

pub struct Encoded {
    pub keyframe: bool,
    pub annex_b: Vec<u8>,
}

/// OpenH264's encoder, called directly (openh264-sys2). The openh264 crate's Encoder makes it on the first picture,
/// always in one slice; setting slices afterwards made it a second time, about 11 ms each at 1080p.
struct Raw(*mut ISVCEncoder);

// OpenH264's encoder may move between threads; it is only ever used from one at a time (it lives in an H264, whose
// `out` points into the encoder's own buffers and is read only right after EncodeFrame fills it).
unsafe impl Send for Raw {}
unsafe impl Send for H264 {}

macro_rules! call {
    ($raw:expr, $f:ident $(, $a:expr)*) => { unsafe { ((**$raw.0).$f.expect(stringify!($f)))($raw.0 $(, $a)*) } };
}

impl Raw {
    fn new() -> Result<Self, String> {
        let mut p: *mut ISVCEncoder = std::ptr::null_mut();
        let r = unsafe { openh264_sys2::source::APILoader::WelsCreateSVCEncoder(&raw mut p) };
        if r != 0 || p.is_null() { return Err(format!("OpenH264: no encoder ({r})")); }
        Ok(Self(p))
    }

    /// OpenH264's defaults with ours laid over them, as the crate did (GetDefaultParams, then the fields set), then
    /// InitializeExt once.
    fn init(&mut self, p: &SEncParamExt) -> Result<(), String> {
        let mut d = SEncParamExt::default();
        if call!(self, GetDefaultParams, &raw mut d) != 0 { return Err("OpenH264: no default parameters".into()); }
        let full = overlay(d, p);
        if call!(self, InitializeExt, &raw const full) != 0 { return Err("OpenH264: the encoder refused its parameters".into()); }
        let mut quiet = openh264_sys2::WELS_LOG_QUIET as i32;
        let mut format = openh264_sys2::videoFormatI420 as i32;
        call!(self, SetOption, openh264_sys2::ENCODER_OPTION_TRACE_LEVEL, (&raw mut quiet).cast());
        call!(self, SetOption, openh264_sys2::ENCODER_OPTION_DATAFORMAT, (&raw mut format).cast());
        Ok(())
    }

    #[cfg(test)]
    fn params(&self) -> SEncParamExt {
        let mut p = SEncParamExt::default();
        call!(self, GetOption, openh264_sys2::ENCODER_OPTION_SVC_ENCODE_PARAM_EXT, (&raw mut p).cast());
        p
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        call!(self, Uninitialize);
        unsafe { openh264_sys2::source::APILoader::WelsDestroySVCEncoder(self.0) };
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Complexity { Low, Medium }

pub struct H264 {
    enc: Raw,
    out: SFrameBSInfo,
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub kbps: u32,
    pub max_qp: Option<u8>,
    slices: u32,
    force_next: bool,
    content: Content,
}

/// OpenH264 has a mode for screens and one for cameras, and neither does for everything. For screens it knows text
/// that scrolls (at 3 Mbit/s a turn of the wheel stays readable, which the other smears), but a game or anything else
/// where the whole picture moves it takes for a new scene each time, and sends every picture whole: 2.7 pictures a
/// second at 1080p, where the mode for cameras gives 28. So it starts as a screen, whole pictures nobody asked for say
/// that it isn't one, and pictures that cost little say that it is one again.
#[derive(Default)]
struct Content {
    moving: bool,
    /// When whole pictures nobody asked for went out lately (the pictures' own clock, ms).
    whole: Vec<u64>,
    /// The bytes sent since `since`, to tell when things are calm.
    bytes: usize,
    since: u64,
    /// When it last went back to being a screen, and how long things had to be calm for it.
    back_at: Option<u64>,
    calm_ms: u64,
    /// Tests only: never change over.
    #[cfg(test)]
    held: bool,
}

const WHOLE_WITHIN_MS: u64 = 4_000;
const CALM_MS: u64 = 3_000;
const CALM_MOST_MS: u64 = 60_000;
/// Back within this long of calling it a screen: that was a mistake, so wait twice as long next time.
const MISTAKE_MS: u64 = 30_000;

impl Content {
    /// After a picture: Some(moving) when the encoder should change over.
    fn after(&mut self, at: u64, whole_unasked: bool, bytes: usize, kbps: u32) -> Option<bool> {
        #[cfg(test)]
        if self.held { return None; }
        if !self.moving {
            if !whole_unasked { return None; }
            self.whole.retain(|t| at.saturating_sub(*t) < WHOLE_WITHIN_MS);
            self.whole.push(at);
            if self.whole.len() < 2 { return None; }
            let mistake = self.back_at.is_some_and(|b| at.saturating_sub(b) < MISTAKE_MS);
            self.calm_ms = if mistake { (self.calm_ms * 2).min(CALM_MOST_MS) } else { CALM_MS };
            self.whole.clear();
            (self.moving, self.bytes, self.since) = (true, 0, at);
            return Some(true);
        }
        self.bytes += bytes;
        // More than a quarter of the bitrate: not calm, so start counting again.
        if self.bytes as u64 * 8 > kbps as u64 * self.calm_ms / 4 { (self.bytes, self.since) = (0, at); }
        if at.saturating_sub(self.since) < self.calm_ms { return None; }
        (self.moving, self.back_at) = (false, Some(at));
        Some(false)
    }
}

pub const NAME: &str = "OpenH264";

impl H264 {
    pub fn new(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>) -> Result<Self, String> {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        Self::with_slices(width, height, fps, kbps, max_qp, Self::slices_for(cores))
    }

    /// Two slices where OpenH264 has its assembly (x64): fast enough, and four lose up to 3 dB. On Windows ARM it is
    /// plain C, near 20 ms a 1080p frame in two slices, over the 16.7 a frame 60 a second allows: four there.
    pub fn slices_for(cores: usize) -> u32 {
        let want = if cfg!(all(windows, target_arch = "aarch64")) { 4 } else { 2 };
        want.min(cores.max(1) as u32)
    }

    /// `slices`: each picture in that many slices, encoded on as many threads. OpenH264 encodes one slice on one
    /// thread, and a 1080p frame took 11 ms that way on an Apple M1 (26 to 34 on Windows ARM, which has no NEON build
    /// under MSVC). Two slices: 7.5 ms, with the same picture quality (luma PSNR 44.4 dB against 43.8, same bitrate);
    /// four: 6.0 ms but 1.7 dB worse, so two.
    pub fn with_slices(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32)
        -> Result<Self, String> {
        let enc = Self::make(width, height, fps, kbps, max_qp, slices, false)?;
        Ok(Self { enc, out: Default::default(), width, height, fps, kbps, max_qp, slices, force_next: true, content: Default::default() })
    }

    fn make(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32, moving: bool) -> Result<Raw, String> {
        // Bigger pictures get the faster search, so 4K at 30 frames a second stays real time on ordinary CPUs.
        let complexity = if width * height > 2_100_000 { Complexity::Low } else { Complexity::Medium };
        let mut p = params(width, height, fps, kbps, max_qp, complexity, slices);
        if moving {
            p.iUsageType = openh264_sys2::CAMERA_VIDEO_REAL_TIME;
            p.bEnableSceneChangeDetect = false;
        }
        let mut enc = Raw::new()?;
        enc.init(&p)?;
        Ok(enc)
    }

    /// The same encoder made anew with what `self` says now; its next picture is whole. The old one stays if that fails.
    fn remake(&mut self) -> Result<(), String> {
        self.enc = Self::make(self.width, self.height, self.fps, self.kbps, self.max_qp, self.slices, self.content.moving)?;
        self.out = Default::default();
        self.force_next = true;
        Ok(())
    }

    /// A new detail cap. OpenH264 takes one only through a fresh encoder.
    pub fn set_max_qp(&mut self, max_qp: Option<u8>) -> Result<(), String> { self.max_qp = max_qp; self.remake() }

    /// For another size, frame rate, bitrate and cap, still knowing what kind of screen it is.
    pub fn resized(&mut self, width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>) -> Result<(), String> {
        let enc = Self::make(width, height, fps, kbps, max_qp, self.slices, self.content.moving)?;
        (self.enc, self.out, self.force_next) = (enc, Default::default(), true);
        (self.width, self.height, self.fps, self.kbps, self.max_qp) = (width, height, fps, kbps, max_qp);
        Ok(())
    }

    /// Whether it is set for a moving picture now rather than for a screen.
    pub fn moving(&self) -> bool { self.content.moving }

    #[allow(non_upper_case_globals)]
    /// Encodes one picture. None means rate control skipped it (the link is full): the caller tries again soon.
    pub fn encode(&mut self, pic: &I420, force_keyframe: bool, pts_ms: u64) -> Result<Option<Encoded>, String> {
        let asked = force_keyframe || self.force_next;
        if asked {
            call!(self.enc, ForceIntraFrame, true);
            self.force_next = false;
        }
        use openh264_sys2::{videoFrameTypeI, videoFrameTypeIDR, videoFrameTypeInvalid, videoFrameTypeSkip};
        let (ft, data) = self.encode_raw(pic, pts_ms)?;
        let whole = matches!(ft, videoFrameTypeIDR | videoFrameTypeI) && !data.is_empty();
        if let Some(moving) = self.content.after(pts_ms, whole && !asked, data.len(), self.kbps) {
            info!("the picture is {}", if moving { "moving all over: encoding it as a film" } else { "calm: encoding it as a screen again" });
            let _ = self.remake(); // (a failure leaves the encoder as it was)
        }
        match ft {
            videoFrameTypeSkip | videoFrameTypeInvalid => {
                // A forced keyframe that rate control threw away must be asked for again.
                if force_keyframe { self.force_next = true; }
                Ok(None)
            }
            _ if data.is_empty() => { if force_keyframe { self.force_next = true; } Ok(None) }
            videoFrameTypeIDR | videoFrameTypeI => Ok(Some(Encoded { keyframe: true, annex_b: data })),
            _ => Ok(Some(Encoded { keyframe: false, annex_b: data })),
        }
    }

    fn encode_raw(&mut self, pic: &I420, pts_ms: u64) -> Result<(openh264_sys2::EVideoFrameType, Vec<u8>), String> {
        use openh264_sys2::{SSourcePicture, videoFormatI420};
        let (w, h) = (self.width as i32, self.height as i32);
        if pic.width != self.width || pic.height != self.height { return Err("encode: picture size changed".into()); }
        let src = SSourcePicture {
            iColorFormat: videoFormatI420,
            iStride: [w, w / 2 + (w & 1), w / 2 + (w & 1), 0],
            pData: [pic.y.as_ptr().cast_mut(), pic.u.as_ptr().cast_mut(), pic.v.as_ptr().cast_mut(), std::ptr::null_mut()],
            iPicWidth: w,
            iPicHeight: h,
            uiTimeStamp: pts_ms as _,
            bPsnrY: false,
            bPsnrU: false,
            bPsnrV: false,
        };
        let r = call!(self.enc, EncodeFrame, &raw const src, &raw mut self.out);
        if r != 0 { return Err(format!("encode: OpenH264 error {r}")); }
        let mut data = Vec::new();
        for layer in &self.out.sLayerInfo[..self.out.iLayerNum.max(0) as usize] {
            let lens = unsafe { std::slice::from_raw_parts(layer.pNalLengthInByte, layer.iNalCount.max(0) as usize) };
            let total: usize = lens.iter().map(|n| *n as usize).sum();
            data.extend_from_slice(unsafe { std::slice::from_raw_parts(layer.pBsBuf, total) });
        }
        Ok((self.out.eFrameType, data))
    }

    /// A new target bitrate on the running encoder (no keyframe needed).
    pub fn set_bitrate(&mut self, kbps: u32) {
        self.kbps = kbps;
        let mut info = openh264_sys2::SBitrateInfo { iLayer: openh264_sys2::SPATIAL_LAYER_ALL, iBitrate: (kbps * 1000) as i32 };
        let mut max = openh264_sys2::SBitrateInfo { iLayer: openh264_sys2::SPATIAL_LAYER_ALL, iBitrate: (kbps * 1000) as i32 };
        // The max has to go first when raising the target, or the encoder clamps the target to the old max.
        call!(self.enc, SetOption, openh264_sys2::ENCODER_OPTION_MAX_BITRATE, (&raw mut max).cast());
        call!(self.enc, SetOption, openh264_sys2::ENCODER_OPTION_BITRATE, (&raw mut info).cast());
    }
}

/// The encoder's parameters, set the way the openh264 crate (0.9) sets them from an EncoderConfig in its `reinit`,
/// with `slices` slices on as many threads.
fn params(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, complexity: Complexity, slices: u32)
    -> SEncParamExt {
    use openh264_sys2::*;
    let mut p = SEncParamExt::default();
    let bps = (kbps * 1000) as i32;
    p.iPicWidth = width as i32;
    p.iPicHeight = height as i32;
    p.iRCMode = RC_BITRATE_MODE;
    p.bEnableFrameSkip = true;
    p.iTargetBitrate = bps;
    p.bEnableDenoise = false;
    p.fMaxFrameRate = fps as f32;
    p.eSpsPpsIdStrategy = CONSTANT_ID;
    p.iMultipleThreadIdc = if slices > 1 { slices as _ } else { 0 };
    p.iUsageType = SCREEN_CONTENT_REAL_TIME;
    p.bEnableSceneChangeDetect = true;
    p.bEnableAdaptiveQuant = false;
    p.bEnableBackgroundDetection = false;
    p.bEnableLongTermReference = false;
    p.iComplexityMode = if matches!(complexity, Complexity::Low) { LOW_COMPLEXITY } else { MEDIUM_COMPLEXITY };
    p.uiIntraPeriod = 0;
    p.iLoopFilterDisableIdc = 0;
    p.iMinQp = 10;
    p.iMaxQp = max_qp.unwrap_or(51).max(10) as i32;
    let l = &mut p.sSpatialLayers[0];
    l.bVideoSignalTypePresent = true;
    l.bColorDescriptionPresent = true;
    l.bFullRange = false;
    l.uiColorPrimaries = 1; // BT.709
    l.uiTransferCharacteristics = 1;
    l.uiColorMatrix = 1;
    p.iSpatialLayerNum = 1;
    p.iTemporalLayerNum = 1;
    p.iLtrMarkPeriod = 30;
    let l = &mut p.sSpatialLayers[0];
    l.iMaxSpatialBitrate = bps;
    l.iSpatialBitrate = bps;
    l.fFrameRate = fps as f32;
    l.iVideoWidth = width as i32;
    l.iVideoHeight = height as i32;
    if slices > 1 {
        l.sSliceArgument.uiSliceMode = SM_FIXEDSLCNUM_SLICE;
        l.sSliceArgument.uiSliceNum = slices;
    } else {
        l.sSliceArgument.uiSliceMode = SM_SINGLE_SLICE;
        l.sSliceArgument.uiSliceNum = 1;
    }
    p
}

/// Defaults with the fields `params` sets copied over (everything else as OpenH264 defaults it).
fn overlay(mut d: SEncParamExt, p: &SEncParamExt) -> SEncParamExt {
    d.iPicWidth = p.iPicWidth; d.iPicHeight = p.iPicHeight; d.iRCMode = p.iRCMode; d.bEnableFrameSkip = p.bEnableFrameSkip;
    d.iTargetBitrate = p.iTargetBitrate; d.bEnableDenoise = p.bEnableDenoise; d.fMaxFrameRate = p.fMaxFrameRate;
    d.eSpsPpsIdStrategy = p.eSpsPpsIdStrategy; d.iMultipleThreadIdc = p.iMultipleThreadIdc; d.iUsageType = p.iUsageType;
    d.bEnableSceneChangeDetect = p.bEnableSceneChangeDetect; d.bEnableAdaptiveQuant = p.bEnableAdaptiveQuant;
    d.bEnableBackgroundDetection = p.bEnableBackgroundDetection; d.bEnableLongTermReference = p.bEnableLongTermReference;
    d.iComplexityMode = p.iComplexityMode; d.uiIntraPeriod = p.uiIntraPeriod; d.iLoopFilterDisableIdc = p.iLoopFilterDisableIdc;
    d.iMinQp = p.iMinQp; d.iMaxQp = p.iMaxQp; d.iSpatialLayerNum = p.iSpatialLayerNum; d.iTemporalLayerNum = p.iTemporalLayerNum;
    d.iLtrMarkPeriod = p.iLtrMarkPeriod;
    let (dl, pl) = (&mut d.sSpatialLayers[0], &p.sSpatialLayers[0]);
    dl.bVideoSignalTypePresent = pl.bVideoSignalTypePresent; dl.bColorDescriptionPresent = pl.bColorDescriptionPresent;
    dl.bFullRange = pl.bFullRange; dl.uiColorPrimaries = pl.uiColorPrimaries;
    dl.uiTransferCharacteristics = pl.uiTransferCharacteristics; dl.uiColorMatrix = pl.uiColorMatrix;
    dl.iMaxSpatialBitrate = pl.iMaxSpatialBitrate; dl.iSpatialBitrate = pl.iSpatialBitrate; dl.fFrameRate = pl.fFrameRate;
    dl.iVideoWidth = pl.iVideoWidth; dl.iVideoHeight = pl.iVideoHeight;
    dl.sSliceArgument.uiSliceMode = pl.sSliceArgument.uiSliceMode; dl.sSliceArgument.uiSliceNum = pl.sSliceArgument.uiSliceNum;
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The encoder as it was made before (the openh264 crate's Encoder, made on a blank picture, then set to `slices`
    /// slices): its parameters, which the direct one must match.
    fn crate_params(w: usize, h: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32) -> SEncParamExt {
        use openh264::encoder::{self as e, EncoderConfig};
        let complexity = if w * h > 2_100_000 { e::Complexity::Low } else { e::Complexity::Medium };
        let config = EncoderConfig::new()
            .usage_type(e::UsageType::ScreenContentRealTime)
            .rate_control_mode(e::RateControlMode::Bitrate)
            .bitrate(e::BitRate::from_bps(kbps * 1000))
            .max_frame_rate(e::FrameRate::from_hz(fps as f32))
            .skip_frames(true)
            .complexity(complexity)
            .sps_pps_strategy(e::SpsPpsStrategy::ConstantId)
            .qp(e::QpRange::new(10, max_qp.unwrap_or(51).max(10)))
            .scene_change_detect(true)
            .adaptive_quantization(false)
            .background_detection(false)
            .vui(e::VuiConfig::bt709())
            .num_threads(0);
        let mut enc = e::Encoder::with_api_config(openh264::OpenH264API::from_source(), config).unwrap();
        enc.encode_at(&I420::new(w, h), openh264::Timestamp::from_millis(0)).unwrap();
        let mut p = SEncParamExt::default();
        unsafe {
            let api = enc.raw_api();
            api.get_option(openh264_sys2::ENCODER_OPTION_SVC_ENCODE_PARAM_EXT, (&raw mut p).cast());
            if slices > 1 {
                p.iMultipleThreadIdc = slices as _;
                p.sSpatialLayers[0].sSliceArgument.uiSliceMode = openh264_sys2::SM_FIXEDSLCNUM_SLICE;
                p.sSpatialLayers[0].sSliceArgument.uiSliceNum = slices;
                api.set_option(openh264_sys2::ENCODER_OPTION_SVC_ENCODE_PARAM_EXT, (&raw mut p).cast());
            }
            api.get_option(openh264_sys2::ENCODER_OPTION_SVC_ENCODE_PARAM_EXT, (&raw mut p).cast());
        }
        p
    }

    #[test]
    fn the_direct_encoder_has_the_crates_parameters() {
        for (w, h, fps, kbps, qp) in [(1920, 1080, 60, 6000, None), (2560, 1440, 30, 8000, Some(30)), (640, 360, 30, 1500, None)] {
            for slices in [1, 2, 4] {
                let ours = H264::with_slices(w, h, fps, kbps, qp, slices).unwrap().enc.params();
                let theirs = crate_params(w, h, fps, kbps, qp, slices);
                assert_eq!(format!("{ours:?}"), format!("{theirs:?}"), "{w}x{h} {slices} slices");
            }
        }
    }
    use crate::media::synthetic;

    fn nal_types(annex_b: &[u8]) -> Vec<u8> {
        openh264::nal_units(annex_b).map(|n| {
            let skip = if n.starts_with(&[0, 0, 0, 1]) { 4 } else { 3 };
            n[skip] & 0x1f
        }).collect()
    }

    #[test]
    fn two_slices_decode_to_whole_pictures() {
        let mut e = H264::with_slices(640, 360, 30, 2000, None, 2).unwrap();
        let mut d = openh264::decoder::Decoder::new().unwrap();
        let mut pic = I420::new(640, 360);
        let mut shown = 0;
        for i in 0..6 {
            synthetic::draw(&mut pic, i, None);
            if let Some(f) = e.encode(&pic, false, i * 33).unwrap() {
                if i == 0 {
                    assert!(f.keyframe);
                    assert_eq!(nal_types(&f.annex_b).iter().filter(|t| **t == 5).count(), 2, "an IDR in two slices");
                }
                if let Some(y) = d.decode(&f.annex_b).unwrap() {
                    use openh264::formats::YUVSource;
                    assert_eq!(y.dimensions(), (640, 360));
                    shown += 1;
                }
            }
        }
        assert!(shown >= 3, "{shown} pictures");
    }

    #[test]
    fn the_first_frame_is_a_keyframe_with_its_parameter_sets_and_later_ones_are_not() {
        let mut e = H264::new(640, 360, 30, 2000, None).unwrap();
        let mut pic = I420::new(640, 360);
        synthetic::draw(&mut pic, 0, None);
        let first = e.encode(&pic, false, 0).unwrap().unwrap();
        assert!(first.keyframe);
        let types = nal_types(&first.annex_b);
        assert!(types.contains(&7) && types.contains(&8) && types.contains(&5), "SPS, PPS and IDR: {types:?}");
        let mut later = None;
        for i in 1..5 {
            synthetic::draw(&mut pic, i, None);
            if let Some(f) = e.encode(&pic, false, i * 33).unwrap() { later = Some(f); }
        }
        assert!(!later.expect("some frame gets through").keyframe);
        e.set_bitrate(500);
        synthetic::draw(&mut pic, 9, None);
        let mut key = None;
        for i in 0..10 {
            if let Some(f) = e.encode(&pic, i == 0, 400 + i * 33).unwrap() { key = Some(f); break; }
        }
        assert!(key.expect("the keyframe comes, even if rate control skips one").keyframe);
    }

    /// A page of text-like marks (dark 1 to 2 pixel strokes on white), `rows` pixels tall.
    fn text_page(w: usize, rows: usize, seed: usize) -> Vec<u8> {
        let mut y = vec![235u8; w * rows];
        let mut r = seed as u32 * 2654435761 + 12345;
        let mut rnd = || { r ^= r << 13; r ^= r >> 17; r ^= r << 5; r as usize };
        for line in (6..rows - 16).step_by(20) {
            let mut x = 12;
            let end = w / 3 + rnd() % (w / 2);
            while x < end {
                if rnd() % 6 == 0 { x += 8; continue; }
                for _ in 0..3 {
                    let (vertical, a, b) = (rnd() % 2 == 0, rnd() % 7, rnd() % 11);
                    for k in 0..if vertical { 11 - b } else { 7 - a } {
                        let (cx, cy) = if vertical { (x + a, line + b + k) } else { (x + a + k, line + b) };
                        y[cy * w + cx] = 40;
                    }
                }
                x += 9;
            }
        }
        y
    }

    /// A detailed picture that slides and jumps, as a game's does.
    fn game(w: usize, h: usize, i: usize, p: &mut I420) {
        let at = |x: usize, y: usize| ((x / 13).wrapping_mul(7919) ^ (y / 11).wrapping_mul(6101)).wrapping_mul(2654435761) >> 11;
        let (ox, oy) = (i * 22 % 512, i * 14 % 512);
        for r in 0..h { for c in 0..w { p.y[r * w + c] = 40 + (at(c + ox, r + oy) % 180) as u8; } }
    }

    #[test]
    fn a_moving_picture_flows_and_a_calm_one_is_a_screen_again() {
        let (w, h, fps) = (640, 360, 30);
        let run = |held: bool| {
            let mut e = H264::with_slices(w, h, fps, 1000, None, 2).unwrap();
            e.content.held = held;
            let mut pic = I420::new(w, h);
            let (mut sent, mut i) = (0, 0);
            while i < 240 { game(w, h, i, &mut pic); sent += e.encode(&pic, false, i as u64 * 33).unwrap().is_some() as u32; i += 1; }
            let moving = e.moving();
            while i < 480 { e.encode(&pic, false, i as u64 * 33).unwrap(); i += 1; }
            (sent, moving, e.moving())
        };
        let (screen, ..) = run(true);
        let (sent, moving, after) = run(false);
        println!("pictures out of 240: {screen} as a screen, {sent} as it decides");
        assert!(moving && !after, "noticed: {moving}; still so once calm: {after}");
        assert!(sent > screen * 2, "{sent} pictures against {screen}");
    }

    #[test]
    fn typing_scrolling_and_asking_for_whole_pictures_stay_a_screen() {
        let (w, h) = (640, 360);
        let long = text_page(w, h * 3, 1);
        let mut e = H264::with_slices(w, h, 30, 1500, None, 2).unwrap();
        let mut pic = I420::new(w, h);
        for i in 0..300usize {
            let o = i / 20 * 120 % (h * 2);
            pic.y.copy_from_slice(&long[o * w..][..w * h]);
            e.encode(&pic, i % 50 == 0, i as u64 * 33).unwrap();
            assert!(!e.moving(), "picture {i}");
        }
    }

    #[test]
    fn going_back_too_soon_makes_the_next_wait_longer() {
        let mut c = Content::default();
        assert_eq!(c.after(0, true, 1000, 1000), None);
        assert_eq!(c.after(5_000, true, 1000, 1000), None, "too long ago to count");
        assert_eq!(c.after(6_000, true, 1000, 1000), Some(true));
        assert_eq!(c.after(8_000, false, 1000, 1000), None);
        assert_eq!(c.after(9_000, false, 1000, 1000), Some(false));
        assert_eq!(c.after(9_500, true, 1000, 1000), None);
        assert_eq!(c.after(10_000, true, 1000, 1000), Some(true));
        assert_eq!(c.after(13_500, false, 1000, 1000), None, "twice as long now");
        assert_eq!(c.after(16_000, false, 1000, 1000), Some(false));
        // A busy picture keeps it as it is.
        let mut c = Content { moving: true, calm_ms: CALM_MS, ..Default::default() };
        for i in 0..1000 { assert_eq!(c.after(i * 33, false, 3000, 1000), None); }
    }

    /// Measures, doesn't judge: what kinds of 1080p screen cost with variants of the parameters: pictures out, what
    /// they weigh, and how near the viewer's last picture is to the screen at each moment (skipped ones count too).
    /// `cargo test --release screens_compared -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn screens_compared() {
        use openh264::formats::YUVSource;
        use openh264_sys2::CAMERA_VIDEO_REAL_TIME;
        let (w, h) = (1920usize, 1080usize);
        let (nw, nh) = (w + 256, h + 256);
        let mut noise = I420::new(nw, nh);
        for i in 0..6000usize {
            let (x0, y0, rw, rh) = (i * 7907 % nw, i * 6101 % nh, 8 + i % 60, 8 + i % 43);
            let (y, u, v) = ((40 + i * 37 % 180) as u8, (60 + i * 53 % 136) as u8, (60 + i * 71 % 136) as u8);
            for r in y0..(y0 + rh).min(nh) { for c in x0..(x0 + rw).min(nw) {
                noise.y[r * nw + c] = y; noise.u[r / 2 * (nw / 2) + c / 2] = u; noise.v[r / 2 * (nw / 2) + c / 2] = v; } }
        }
        let long = text_page(w, h * 3, 1);
        let pages: Vec<Vec<u8>> = (2..6).map(|s| text_page(w, h, s)).collect();
        let kinds = ["typing", "small", "scroll", "wheel", "switch", "video", "game"];
        let draw = |kind: &str, f: usize, p: &mut I420| {
            p.u.fill(128); p.v.fill(128);
            let from = |p: &mut I420, o: usize| p.y.copy_from_slice(&long[o * w..][..w * h]);
            match kind {
                "typing" => { from(p, 0); for k in 0..f / 6 { for r in 0..11 { p.y[(900 + r) * w + 1000 + k * 9 + r % 6] = 40; } } }
                "small" => { from(p, 0); let x = 200 + f * 5 % 600; for r in 300..390 { p.y[r * w + x..r * w + x + 120].fill(120); } }
                "scroll" => from(p, f * 9 % (h * 2)),
                "wheel" => from(p, (f / 20 * 120 + [0, 20, 45, 70, 90, 105, 115, 120][(f % 20).min(7)]) % (h * 2)),
                "switch" => p.y.copy_from_slice(&pages[f / 45 % 4]),
                // A film: soft shapes sliding slowly, with grain. A game: a whole detailed scene sliding.
                "video" => for r in 0..h { for c in 0..w {
                    let a = ((c + f * 3) as f32 * 0.006).sin() + ((r * 2 + f * 2) as f32 * 0.004).cos() + ((c + r + f * 5) as f32 * 0.02).sin() * 0.4;
                    let g = (c.wrapping_mul(7919) ^ r.wrapping_mul(6101) ^ f.wrapping_mul(104729)).wrapping_mul(2654435761) >> 13 & 7;
                    p.y[r * w + c] = (120.0 + a * 35.0) as u8 + g as u8; } },
                _ => {
                    let t = f as f32 / 60.0;
                    let (ox, oy) = ((128.0 + 120.0 * (t * 2.1).sin()) as usize, (128.0 + 100.0 * (t * 1.3).cos()) as usize & !1);
                    let ox = ox & !1;
                    for r in 0..h { p.y[r * w..(r + 1) * w].copy_from_slice(&noise.y[(r + oy) * nw + ox..][..w]); }
                    for r in 0..h / 2 { let s = (r + oy / 2) * (nw / 2) + ox / 2;
                        p.u[r * w / 2..(r + 1) * w / 2].copy_from_slice(&noise.u[s..][..w / 2]);
                        p.v[r * w / 2..(r + 1) * w / 2].copy_from_slice(&noise.v[s..][..w / 2]); }
                }
            }
        };
        type Tweak = fn(&mut SEncParamExt);
        let variants: [(&str, Tweak); 4] = [
            ("roost", |_| {}),
            ("screen", |_| {}),
            ("camera", |p| { p.iUsageType = CAMERA_VIDEO_REAL_TIME; p.bEnableSceneChangeDetect = false; }),
            ("camera+aq", |p| { p.iUsageType = CAMERA_VIDEO_REAL_TIME; p.bEnableSceneChangeDetect = false; p.bEnableAdaptiveQuant = true; }),
        ];
        for (fps, kbps) in [(30u32, 3000u32), (60, 6000)] { for kind in kinds { for (name, tweak) in variants {
            let mut p = params(w, h, fps, kbps, None, Complexity::Medium, 2);
            tweak(&mut p);
            let mut enc = Raw::new().unwrap();
            enc.init(&p).unwrap();
            let mut e = H264 { enc, out: Default::default(), width: w, height: h, fps, kbps, max_qp: None, slices: 2, force_next: true, content: Default::default() };
            let mut d = openh264::decoder::Decoder::new().unwrap();
            let (mut out, mut keys, mut bytes, mut most, mut took) = (0, 0, 0usize, 0usize, 0.0);
            let (mut seen, mut psnr) = (vec![0u8; w * h], vec![]);
            let mut pic = I420::new(w, h);
            let n = fps as usize * 6;
            e.content.held = name != "roost";
            for i in 0..n {
                draw(kind, i * 60 / fps as usize, &mut pic);
                let t = std::time::Instant::now();
                let r = e.encode(&pic, false, (i * 1000 / fps as usize) as u64).unwrap();
                took += t.elapsed().as_secs_f64() * 1000.0;
                if let Some(f) = r {
                    out += 1; keys += f.keyframe as usize; bytes += f.annex_b.len(); if i > 0 { most = most.max(f.annex_b.len()); }
                    if let Some(y) = d.decode(&f.annex_b).unwrap() {
                        let st = y.strides().0;
                        for r in 0..h { seen[r * w..(r + 1) * w].copy_from_slice(&y.y()[r * st..][..w]); }
                    }
                }
                if i % 3 == 0 {
                    let m = (0..h).step_by(4).map(|r| (0..w).map(|c| { let x = seen[r * w + c] as f64 - pic.y[r * w + c] as f64; x * x }).sum::<f64>()).sum::<f64>() / (w * h / 4) as f64;
                    psnr.push((10.0 * (65025.0 / m.max(0.01)).log10() * 10.0) as i64);
                }
            }
            psnr.sort();
            println!("{fps} fps {kbps} kbit/s {kind:<7}{name:<10} {:5.1} fps out, {keys:3} keyframes, {:6.0} kbit/s, biggest {:4} KB, {:4.1} ms, as seen: median {:.1} dB, worst tenth {:.1}",
                out as f64 / 6.0, bytes as f64 / 750.0, most / 1000, took / n as f64, psnr[psnr.len() / 2] as f64 / 10.0, psnr[psnr.len() / 10] as f64 / 10.0);
        } } }
    }
}
