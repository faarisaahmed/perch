//! H.264 encoding with OpenH264 (Cisco, BSD): software, so it works on every Windows PC, including N editions with
//! no Media Foundation. Constrained Baseline, which every browser decodes, or, for viewers that all agreed to it, Constrained
//! High, which here is Baseline with CABAC: the same picture in fewer bits. Its rate control meets the bitrate by
//! skipping frames rather than overshooting (the same behaviour Perch gets from VideoToolbox's low-latency mode).
use super::yuv::I420;
use openh264_sys2::{ISVCEncoder, SEncParamExt, SFrameBSInfo};

pub struct Encoded {
    pub keyframe: bool,
    pub annex_b: Vec<u8>,
}

/// OpenH264's encoder, called directly (openh264-sys2). The openh264 crate's Encoder makes it on the first picture,
/// always in one slice; setting slices afterwards made it a second time, about 11 ms each at 1080p.
struct Raw(*mut ISVCEncoder, Option<super::lines::Lines>);

// OpenH264's encoder may move between threads; it is only ever used from one at a time (it lives in an H264, whose
// `out` points into the encoder's own buffers and is read only right after EncodeFrame fills it).
unsafe impl Send for Raw {}
unsafe impl Send for H264 {}

extern "C" {
    /// lines.cpp: gives an encoder the faster search of lines.rs. Null if it keeps its own.
    fn roost_quicken(encoder: *mut ISVCEncoder) -> *const ();
    /// lines.cpp: a big picture doesn't hold back the ones after it.
    fn roost_go_on(encoder: *mut ISVCEncoder);
    /// lines.cpp: sharp.rs says how fine its pictures are.
    fn roost_sharpen(encoder: *mut ISVCEncoder);
}

#[cfg(test)]
thread_local! { static OWN_SEARCH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

macro_rules! call {
    ($raw:expr, $f:ident $(, $a:expr)*) => { unsafe { ((**$raw.0).$f.expect(stringify!($f)))($raw.0 $(, $a)*) } };
}

impl Raw {
    fn new() -> Result<Self, String> {
        let mut p: *mut ISVCEncoder = std::ptr::null_mut();
        let r = unsafe { openh264_sys2::source::APILoader::WelsCreateSVCEncoder(&raw mut p) };
        if r != 0 || p.is_null() { return Err(format!("OpenH264: no encoder ({r})")); }
        Ok(Self(p, None))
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
        // (For a film, a picture that big is a new scene, and the next ones are big as well.)
        if full.iUsageType == openh264_sys2::SCREEN_CONTENT_REAL_TIME { unsafe { roost_go_on(self.0); roost_sharpen(self.0); } }
        #[cfg(test)]
        if OWN_SEARCH.get() { return Ok(()); }
        self.1 = super::lines::Lines::new(unsafe { roost_quicken(self.0) }, full.iPicWidth as usize, full.iPicHeight as usize);
        // (One set for a film doesn't search that way at all.)
        if self.1.is_none() && full.iUsageType == openh264_sys2::SCREEN_CONTENT_REAL_TIME { info!("the encoder keeps its own search for what moved"); }
        Ok(())
    }

    fn params(&self) -> SEncParamExt {
        let mut p = SEncParamExt::default();
        call!(self, GetOption, openh264_sys2::ENCODER_OPTION_SVC_ENCODE_PARAM_EXT, (&raw mut p).cast());
        p
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // First, while the encoder still has the memory its search is known by: an encoder another thread makes meanwhile may be
        // given the same, and would find this one's, about to go. (Windows' tests crashed so once.)
        self.1 = None;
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
    pub high: bool,
    slices: u32,
    force_next: bool,
    content: Content,
    pace: Pace,
}

/// How often pictures really come. OpenH264 shares the bitrate out by the frame rate it was told, and a PC that can't
/// keep up with the 60 asked for gives 25 to 30: each picture got half of what there was for it and most of a busy
/// screen was held back, with half the bitrate never used. So it is told what comes, at least every other picture's
/// worth: less, and one picture after a pause could fill the link for long.
///
/// Text that scrolls is sharp with half as much. Given all of it, it became finer than anyone can see, and when the page
/// then jumped, the whole new picture was as fine (one quantizer for all of it, a few steps from the last): 400 to 600 KB
/// and 130 ms to encode where it had been 60 to 90 KB, and every other picture held back for the next second. So while
/// pictures are fine the encoder hears the rate asked for, and what is over stays unused.
#[derive(Default)]
struct Pace {
    last: Option<u64>,
    /// The usual time between pictures lately, ms.
    gap: Option<f32>,
    told: f32,
    /// Pictures look fine as they are: more for each would not show.
    fine: bool,
    /// A big picture went out: until then (ms) what it cost is made good at the rate pictures really come.
    heavy_until: u64,
    /// Tests only: never say anything else.
    #[cfg(test)]
    held: bool,
}

impl Pace {
    /// A picture comes at `at` (ms), `fps` a second were asked for: Some(rate) when the encoder should be told another.
    fn at(&mut self, at: u64, fps: u32) -> Option<f32> {
        #[cfg(test)]
        if self.held { return None; }
        let fps = fps as f32;
        if self.told == 0.0 { self.told = fps; }
        let gap = self.last.replace(at).map(|l| at.saturating_sub(l) as f32);
        // (A longer one is a pause: nothing moved.)
        let gap = gap.filter(|g| *g > 0.0 && *g <= 150.0)?;
        let usual = self.gap.map_or(gap, |u| u + (gap - u) / 12.0);
        self.gap = Some(usual);
        let comes = if self.fine && at >= self.heavy_until { fps } else { (1000.0 / usual).clamp((fps / 2.0).max(fps.min(24.0)), fps) };
        if (comes - self.told).abs() < self.told * 0.12 { return None; }
        self.told = comes;
        Some(comes)
    }

    /// The picture of `at` took `bytes` and had `qp` for its quantizer (lower is finer).
    fn after(&mut self, at: u64, bytes: usize, qp: u32, kbps: u32) {
        if bytes == 0 || qp == 0 { return; }
        if qp <= FINE_QP { self.fine = true; } else if qp >= ROUGH_QP { self.fine = false; }
        if bytes as u64 * 8 > kbps as u64 * HEAVY_MS { self.heavy_until = at + 1000; }
    }
}

/// Chosen on real Windows: from 26 and 32, pages that jump still came slower than in 0.2.56.
const FINE_QP: u32 = 32;
const ROUGH_QP: u32 = 38;
/// More than this much of the bitrate in one picture is a big one.
const HEAVY_MS: u64 = 200;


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
    /// The pictures in a row that were a page scrolling (page.rs), those that stood still not counted.
    page: super::page::Page,
    pages: u64,
    /// Tests only: never change over.
    #[cfg(test)]
    held: bool,
}

const WHOLE_WITHIN_MS: u64 = 4_000;
const CALM_MS: u64 = 3_000;
const CALM_MOST_MS: u64 = 60_000;
/// Back within this long of calling it a screen: that was a mistake, so wait twice as long next time.
const MISTAKE_MS: u64 = 30_000;
/// So many pictures of a page scrolling: it is a screen again, calm or not. (More after a mistake, as with CALM_MS.)
const PAGES: u64 = 8;

impl Content {
    /// A picture about to be encoded.
    fn look(&mut self, pic: &I420) {
        if !self.moving { return; }
        match self.page.look(&pic.y, pic.width, pic.height) {
            super::page::Seen::Page => self.pages += 1,
            super::page::Seen::Other => self.pages = 0,
            super::page::Seen::Still => {}
        }
    }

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
            (self.moving, self.bytes, self.since, self.pages) = (true, 0, at, 0);
            self.page.forget();
            return Some(true);
        }
        self.bytes += bytes;
        // More than a quarter of the bitrate: not calm, so start counting again.
        if self.bytes as u64 * 8 > kbps as u64 * self.calm_ms / 4 { (self.bytes, self.since) = (0, at); }
        if at.saturating_sub(self.since) < self.calm_ms && self.pages < PAGES * (self.calm_ms / CALM_MS).max(1) { return None; }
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

    /// The same, in the High profile if `high`.
    pub fn for_viewers(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, high: bool) -> Result<Self, String> {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        Self::in_profile(width, height, fps, kbps, max_qp, Self::slices_for(cores), high)
    }

    /// Two slices: fast enough, and four lose up to 3 dB. (Windows ARM had four while OpenH264 was plain C there, 19 ms a
    /// 1080p frame in two; with its assembly, build.rs, two take 5.)
    pub fn slices_for(cores: usize) -> u32 { 2.min(cores.max(1) as u32) }

    /// `slices`: each picture in that many slices, encoded on as many threads. OpenH264 encodes one slice on one
    /// thread, and a 1080p frame took 11 ms that way on an Apple M1. Two slices: 7.5 ms, with the same picture quality (luma PSNR 44.4 dB against 43.8, same bitrate);
    /// four: 6.0 ms but 1.7 dB worse, so two.
    pub fn with_slices(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32)
        -> Result<Self, String> {
        Self::in_profile(width, height, fps, kbps, max_qp, slices, false)
    }

    fn in_profile(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32, high: bool) -> Result<Self, String> {
        let enc = Self::make(width, height, fps, kbps, max_qp, slices, high, false)?;
        Ok(Self { enc, out: Default::default(), width, height, fps, kbps, max_qp, high, slices, force_next: true, content: Default::default(), pace: Default::default() })
    }

    fn make(width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, slices: u32, high: bool, moving: bool) -> Result<Raw, String> {
        // Bigger pictures get the faster search, so 4K at 30 frames a second stays real time on ordinary CPUs.
        let complexity = if width * height > 2_100_000 { Complexity::Low } else { Complexity::Medium };
        let mut p = params(width, height, fps, kbps, max_qp, complexity, slices);
        if high { cabac(&mut p); }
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
        self.enc = Self::make(self.width, self.height, self.fps, self.kbps, self.max_qp, self.slices, self.high, self.content.moving)?;
        self.out = Default::default();
        self.force_next = true;
        self.pace.told = self.fps as f32;
        Ok(())
    }

    /// A new detail cap. OpenH264 takes one only through a fresh encoder.
    pub fn set_max_qp(&mut self, max_qp: Option<u8>) -> Result<(), String> { self.max_qp = max_qp; self.remake() }

    /// Pictures come `fps` a second at most from now on: the same encoder goes on, with no keyframe.
    pub fn set_fps(&mut self, fps: u32) {
        let mut rate = fps as f32;
        call!(self.enc, SetOption, openh264_sys2::ENCODER_OPTION_FRAME_RATE, (&raw mut rate).cast());
        self.fps = fps;
        self.pace.told = rate;
    }

    /// For another size, frame rate, bitrate and cap, still knowing what kind of screen it is.
    pub fn resized(&mut self, width: usize, height: usize, fps: u32, kbps: u32, max_qp: Option<u8>, high: bool) -> Result<(), String> {
        let enc = Self::make(width, height, fps, kbps, max_qp, self.slices, high, self.content.moving)?;
        (self.enc, self.out, self.force_next) = (enc, Default::default(), true);
        (self.width, self.height, self.fps, self.kbps, self.max_qp, self.high) = (width, height, fps, kbps, max_qp, high);
        self.pace.told = fps as f32;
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
        if let Some(mut rate) = self.pace.at(pts_ms, self.fps) { call!(self.enc, SetOption, openh264_sys2::ENCODER_OPTION_FRAME_RATE, (&raw mut rate).cast()); }
        use openh264_sys2::{videoFrameTypeI, videoFrameTypeIDR, videoFrameTypeInvalid, videoFrameTypeSkip};
        self.content.look(pic);
        let (ft, data) = self.encode_raw(pic, pts_ms)?;
        let mut st = openh264_sys2::SEncoderStatistics::default();
        call!(self.enc, GetOption, openh264_sys2::ENCODER_OPTION_GET_STATISTICS, (&raw mut st).cast());
        self.pace.after(pts_ms, data.len(), st.uiAverageFrameQP, self.kbps);
        let whole = matches!(ft, videoFrameTypeIDR | videoFrameTypeI) && !data.is_empty();
        if let Some(moving) = self.content.after(pts_ms, whole && !asked, data.len(), self.kbps) {
            info!("the picture is {}", if moving { "moving all over: encoding it as a film" } else { "calm, or a page: encoding it as a screen again" });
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
        if let Some(lines) = &self.enc.1 { lines.next(); }
        let r = super::moved::with(self.enc.0, || call!(self.enc, EncodeFrame, &raw const src, &raw mut self.out));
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
    ///
    /// The most allowed (MOST_OVER) goes to the layer itself: said for all layers it is written down and never used
    /// (openh264's welsEncoderExt.cpp), so it stayed what it was when the encoder was made. A session that had climbed
    /// from 6 to 18 Mbit/s had pictures held back for 0.3 to 1 s on end, every 2.5 s, whenever the whole screen moved.
    /// It only ever goes up: it is there to be out of the way, and the target alone keeps a slow link's bitrate.
    pub fn set_bitrate(&mut self, kbps: u32) {
        use openh264_sys2::{SBitrateInfo, ENCODER_OPTION_BITRATE, ENCODER_OPTION_MAX_BITRATE, SPATIAL_LAYER_0, SPATIAL_LAYER_ALL};
        self.kbps = kbps;
        let bps = (kbps * 1000) as i32;
        // First, as the target may not be over it.
        if bps * MOST_OVER > self.enc.params().sSpatialLayers[0].iMaxSpatialBitrate {
            let mut max = SBitrateInfo { iLayer: SPATIAL_LAYER_0, iBitrate: bps * MOST_OVER };
            call!(self.enc, SetOption, ENCODER_OPTION_MAX_BITRATE, (&raw mut max).cast());
        }
        let mut info = SBitrateInfo { iLayer: SPATIAL_LAYER_ALL, iBitrate: bps };
        call!(self.enc, SetOption, ENCODER_OPTION_BITRATE, (&raw mut info).cast());
    }
}

/// OpenH264 also counts what went out in each five seconds, and once that is the most allowed it sends nothing until the
/// next five: pictures stood still for 1 to 2 s when the most was the bitrate itself and all of it was in use. The bitrate
/// is kept without that (half a second's worth at most goes out ahead of it), so the most allowed is out of the way.
const MOST_OVER: i32 = 2;

/// No picture finer than this. It was 10, which nobody can tell from 20 (45 dB), and a small thing moving on a still
/// screen took 1,600 kbit/s where it takes 600 now.
const FINEST_QP: u8 = 20;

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
    p.iMinQp = FINEST_QP as i32;
    p.iMaxQp = max_qp.unwrap_or(51).max(FINEST_QP) as i32;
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
    l.iMaxSpatialBitrate = bps * MOST_OVER;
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

/// The High profile, which OpenH264 means as CABAC and nothing else.
fn cabac(p: &mut SEncParamExt) {
    p.iEntropyCodingModeFlag = 1;
    p.sSpatialLayers[0].uiProfileIdc = openh264_sys2::PRO_HIGH;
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
    d.iLtrMarkPeriod = p.iLtrMarkPeriod; d.iEntropyCodingModeFlag = p.iEntropyCodingModeFlag;
    let (dl, pl) = (&mut d.sSpatialLayers[0], &p.sSpatialLayers[0]);
    dl.uiProfileIdc = pl.uiProfileIdc;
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
            .qp(e::QpRange::new(FINEST_QP, max_qp.unwrap_or(51).max(FINEST_QP)))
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
                let mut theirs = crate_params(w, h, fps, kbps, qp, slices);
                assert_eq!(ours.sSpatialLayers[0].iMaxSpatialBitrate, theirs.sSpatialLayers[0].iMaxSpatialBitrate * MOST_OVER);
                theirs.sSpatialLayers[0].iMaxSpatialBitrate *= MOST_OVER; // the one difference meant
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
        // Neither another frame rate nor another bitrate takes one.
        e.set_fps(60);
        e.set_bitrate(500);
        let mut went = 0;
        for i in 5..15 {
            synthetic::draw(&mut pic, i, None);
            if let Some(f) = e.encode(&pic, false, 132 + (i - 4) * 17).unwrap() { assert!(!f.keyframe, "picture {i}"); went += 1; }
        }
        assert!(went > 0, "some get through");
        let mut key = None;
        for i in 0..10 {
            if let Some(f) = e.encode(&pic, i == 0, 400 + i * 33).unwrap() { key = Some(f); break; }
        }
        assert!(key.expect("the keyframe comes, even if rate control skips one").keyframe);
    }

    /// Encoders come and go on several threads at once, where one is soon given the memory of another: each has its own search.
    #[test]
    fn encoders_made_and_dropped_side_by_side_keep_apart() {
        std::thread::scope(|scope| for t in 0..6usize { scope.spawn(move || {
            let sizes = [(160, 96), (320, 192), (480, 272)];
            let texts = sizes.map(|(w, h)| [1, 2].map(|page| text_page(w, h, page)));
            for round in 0..60 {
                let ((w, h), pages) = (sizes[(t + round) % 3], &texts[(t + round) % 3]);
                let mut e = H264::in_profile(w, h, 30, 3000, None, 1, true).unwrap();
                let mut pic = I420::new(w, h);
                for (i, page) in pages.iter().enumerate() { pic.y.copy_from_slice(page); e.encode(&pic, false, i as u64 * 33).unwrap(); }
            }
        }); });
    }

    /// Another page of text on a slow link: in half the data at first, and then sharp, though nothing moves any more.
    #[test]
    fn a_new_page_comes_soon_and_is_then_sharpened() {
        use openh264::formats::YUVSource;
        let (w, h, kbps) = (1280usize, 720usize, 1500u32);
        let mut e = H264::in_profile(w, h, 30, kbps, None, 2, true).unwrap();
        let mut d = openh264::decoder::Decoder::new().unwrap();
        let mut pic = I420::new(w, h);
        pic.u.fill(128); pic.v.fill(128);
        let (mut at, mut sizes, mut db) = (0u64, vec![], vec![]);
        for page in 1..3 {
            pic.y.copy_from_slice(&text_page(w, h, page));
            for i in 0..60 {
                at += 33;
                let Some(f) = e.encode(&pic, false, at).unwrap() else { continue };
                let out = d.decode(&f.annex_b).unwrap();
                if page < 2 { continue; }
                sizes.push(f.annex_b.len());
                if let Some(y) = out.filter(|_| i % 10 == 0 || sizes.len() == 1) {
                    let off: f64 = (0..h).map(|r| y.y()[r * y.strides().0..][..w].iter().zip(&pic.y[r * w..]).map(|(a, b)| (*a as f64 - *b as f64).powi(2)).sum::<f64>()).sum();
                    db.push(10.0 * (65025.0 / (off / (w * h) as f64).max(0.01)).log10());
                }
            }
        }
        let rest: usize = sizes[1..].iter().sum();
        assert!(sizes[0] > 20_000 && sizes[0] < 80_000, "the page itself: {} bytes, {rest} after it", sizes[0]);
        assert!(db[0] > 28.0 && *db.last().unwrap() > 38.0, "{db:?} dB, {sizes:?}");
    }

    /// ... also while something small goes on moving beside it, as a video does.
    #[test]
    fn a_new_page_is_sharpened_beside_a_video() {
        use openh264::formats::YUVSource;
        let (w, h, kbps) = (1280usize, 720usize, 2500u32);
        let mut e = H264::in_profile(w, h, 30, kbps, None, 2, true).unwrap();
        let mut d = openh264::decoder::Decoder::new().unwrap();
        let mut pic = I420::new(w, h);
        pic.u.fill(128); pic.v.fill(128);
        let (mut at, mut db, mut sizes) = (0u64, vec![], vec![]);
        let mut seen = vec![0u8; w * h];
        for page in 1..3 {
            pic.y.copy_from_slice(&text_page(w, h, page));
            for i in 0..120usize {
                for r in 0..200 { for c in 0..320 { pic.y[(400 + r) * w + 900 + c] = (108.0 + 50.0 * ((c + i * 4) as f32 * 0.05).sin() * ((r + i * 2) as f32 * 0.04).cos()) as u8 + (((c / 3) * 7919 ^ (r / 3) * 6101 ^ (i / 2) * 7477).wrapping_mul(2654435761) >> 13 & 31) as u8; } }
                at += 33;
                let Some(f) = e.encode(&pic, false, at).unwrap() else { continue };
                if let Some(y) = d.decode(&f.annex_b).unwrap() { for r in 0..h { seen[r * w..][..w].copy_from_slice(&y.y()[r * y.strides().0..][..w]); } }
                if page < 2 { continue; }
                sizes.push(f.annex_b.len());
                if i % 10 == 0 {
                    let off: f64 = (0..390 * w).map(|k| (seen[k] as f64 - pic.y[k] as f64).powi(2)).sum();
                    db.push((10.0 * (65025.0 / (off / (390 * w) as f64).max(0.01)).log10()).round());
                }
            }
        }
        assert!(*db.last().unwrap() >= 38.0, "{db:?} dB, {sizes:?}");
    }

    /// The High profile (CABAC) for viewers that take it: said in the SPS with no B pictures (constraint sets 4 and 5), kept
    /// when the encoder is made anew, left when a viewer without it joins, and whole pictures come out of it.
    #[test]
    fn high_for_viewers_that_take_it() {
        let sps = |b: &[u8]| { let at = b.windows(5).position(|x| x[..4] == [0, 0, 0, 1] && x[4] & 0x1f == 7).expect("an SPS") + 5; (b[at], b[at + 1]) };
        let mut e = H264::for_viewers(640, 360, 30, 2000, None, true).unwrap();
        let mut d = openh264::decoder::Decoder::new().unwrap();
        let (mut pic, mut shown) = (I420::new(640, 360), 0);
        for i in 0..8 {
            synthetic::draw(&mut pic, i, None);
            if i == 4 { e.set_max_qp(Some(40)).unwrap(); }
            if let Some(f) = e.encode(&pic, false, i * 33).unwrap() {
                if i == 0 || i == 4 { assert!(f.keyframe); assert_eq!(sps(&f.annex_b), (100, 0b1100)); }
                shown += d.decode(&f.annex_b).unwrap().is_some() as u32;
            }
        }
        assert!(shown >= 5, "{shown} pictures");
        e.resized(640, 360, 30, 2000, None, false).unwrap();
        assert_eq!(sps(&e.encode(&pic, false, 400).unwrap().unwrap().annex_b).0, 66);
    }

    /// A page of text-like marks (dark 1 to 2 pixel strokes on white), `rows` pixels tall.
    fn text_page(w: usize, rows: usize, seed: usize) -> Vec<u8> {
        let mut y = vec![235u8; w * rows];
        let mut r = (seed as u32).wrapping_mul(2654435761).wrapping_add(12345);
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

    /// Bigger pictures by slices: time, bytes and how close the picture is, for text that scrolls and a game (cargo test
    /// --release big_pictures -- --ignored --nocapture).
    #[test]
    #[ignore]
    fn big_pictures() {
        use openh264::formats::YUVSource;
        for (w, h, kbps) in [(1920usize, 1080usize, 8000u32), (2560, 1440, 12000), (2880, 1800, 14000), (3840, 2160, 16000)] {
            if std::env::var("ROOST_BIG_ONLY").is_ok_and(|v| v != w.to_string()) { continue; }
            let page = text_page(w, h * 3, 7);
            for what in ["text", "game"] {
                if std::env::var("ROOST_BIG_WHAT").is_ok_and(|v| v != what) { continue; }
                let mut line = format!("{w}x{h} {what}:");
                let pics: Vec<I420> = (0..45).map(|i| {
                    let mut p = I420::new(w, h);
                    if what == "text" { p.y.copy_from_slice(&page[i * 24 * w..][..w * h]); } else { game(w, h, i, &mut p); }
                    p
                }).collect();
                for slices in [1u32, 2, 3, 4, 6] {
                    let mut e = H264::in_profile(w, h, 60, kbps, None, slices, true).unwrap();
                    let mut d = openh264::decoder::Decoder::new().unwrap();
                    let (mut took, mut bytes, mut sent, mut err) = (vec![], 0, 0, 0f64);
                    for (i, pic) in pics.iter().enumerate() {
                        let t = std::time::Instant::now();
                        let out = e.encode(pic, false, i as u64 * 1000 / 60).unwrap();
                        took.push(t.elapsed().as_secs_f64() * 1000.0);
                        let Some(f) = out else { continue };
                        bytes += f.annex_b.len();
                        if let Ok(Some(yuv)) = d.decode(&f.annex_b) {
                            let (st, y) = (yuv.strides().0, yuv.y());
                            let sum: u64 = (0..h).step_by(2).map(|r| y[r * st..][..w].iter().zip(&pic.y[r * w..][..w]).map(|(a, b)| (a.abs_diff(*b) as u64).pow(2)).sum::<u64>()).sum();
                            err += sum as f64 / (w * h / 2) as f64;
                            sent += 1;
                        }
                    }
                    took.sort_by(f64::total_cmp);
                    let psnr = 10.0 * (65025.0 / (err / sent as f64).max(1e-6)).log10();
                    line += &format!("  [{slices}] {:.1}/{:.1} ms {}/45 {} KB {psnr:.1} dB", took[22], took[40], sent, bytes / 1000);
                }
                println!("{line}");
            }
        }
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

    /// A page scrolled right after a film, without a pause: soon a screen again, though it takes as much as a film. And a film
    /// stays one.
    #[test]
    fn a_page_scrolled_after_a_film_is_a_screen_again() {
        let (w, h, fps) = (1280, 720, 30);
        let long = text_page(w, h * 3, 1);
        let mut e = H264::with_slices(w, h, fps, 3000, None, 2).unwrap();
        let mut pic = I420::new(w, h);
        for i in 0..90 { game(w, h, i, &mut pic); e.encode(&pic, false, i as u64 * 33).unwrap(); }
        assert!(e.moving());
        pic.u.fill(128); pic.v.fill(128);
        let mut back = None;
        for i in 0..90 {
            pic.y.copy_from_slice(&long[(i * 9) * w..][..w * h]);
            e.encode(&pic, false, (90 + i as u64) * 33).unwrap();
            if back.is_none() && !e.moving() { back = Some(i); }
            assert!(back.is_none() || !e.moving(), "and it stays one: picture {i}");
        }
        assert!(back.is_some_and(|i| i < 15), "{back:?}");
        // Another film within half a minute: that was a mistake, so it takes twice as many.
        for i in 0..90 { game(w, h, i, &mut pic); e.encode(&pic, false, (180 + i as u64) * 33).unwrap(); }
        assert!(e.moving());
        assert_eq!(e.content.calm_ms, CALM_MS * 2);
    }

    /// Asked for 60 pictures a second, and given 30: the bitrate is used all the same.
    #[test]
    fn a_pc_that_gives_fewer_pictures_still_uses_the_bitrate() {
        let (w, h) = (640, 360);
        let run = |held: bool, gap: u64, kbps: u32| {
            let mut e = H264::with_slices(w, h, 60, kbps, None, 2).unwrap();
            (e.pace.held, e.content.held) = (held, true);
            let mut pic = I420::new(w, h);
            let mut bytes = 0;
            for i in 0..300usize {
                for r in 0..h { for c in 0..w {
                    let soft = 120.0 + ((c + i * 3) as f32 * 0.02).sin() * 40.0 + ((r * 2 + i * 2) as f32 * 0.013).cos() * 30.0;
                    pic.y[r * w + c] = soft as u8 + ((c.wrapping_mul(7919) ^ r.wrapping_mul(6101) ^ i.wrapping_mul(104729)).wrapping_mul(2654435761) >> 13 & 15) as u8;
                } }
                if let Some(f) = e.encode(&pic, false, i as u64 * gap).unwrap() { if i >= 60 { bytes += f.annex_b.len(); } }
            }
            bytes as u64 * 8 / (240 * gap)
        };
        let (before, now, full) = (run(true, 33, 90), run(false, 33, 90), run(false, 17, 90));
        println!("of 90 kbit/s: {before} as it was told, {now} as they come, {full} with all 60");
        assert!(before < 60 && now > 70 && now < 110, "{before} and {now}");
        assert!(full > 70 && full < 110, "{full}");
        // Fine already: more would not show, and would only be in the way of the next whole new picture.
        let enough = run(false, 33, 4000);
        println!("of 4000 kbit/s, where it is fine with less: {enough}");
        assert!(enough < 2600, "{enough}");
    }

    #[test]
    fn a_new_bitrate_brings_the_most_allowed_with_it() {
        let mut e = H264::new(640, 360, 60, 6000, None).unwrap();
        for (kbps, most) in [(6000, 12_000), (9000, 18_000), (18_000, 36_000), (20_000, 40_000), (5000, 40_000), (300, 40_000), (14_000, 40_000)] {
            e.set_bitrate(kbps as u32);
            let l = &e.enc.params().sSpatialLayers[0];
            assert_eq!((l.iSpatialBitrate, l.iMaxSpatialBitrate), (kbps * 1000, most * 1000));
        }
    }

    #[test]
    fn the_encoder_is_told_how_often_pictures_come() {
        let told = |gaps: &[u64], fps: u32| {
            let (mut p, mut at) = (Pace::default(), 0);
            p.at(0, fps);
            for g in gaps.iter().cycle().take(200) { at += g; p.at(at, fps); }
            p.told
        };
        assert_eq!(told(&[17, 16, 17], 60), 60.0);
        assert_eq!(told(&[33, 33, 34], 30), 30.0);
        assert!((told(&[33, 34], 60) - 30.0).abs() < 4.0);
        assert!((told(&[25], 60) - 40.0).abs() < 5.0);
        assert_eq!(told(&[100], 60), 30.0, "never more than two pictures' worth for one");
        assert_eq!(told(&[100], 30), 24.0);
        assert_eq!(told(&[900], 60), 60.0, "a pause says nothing");
        // Quick again: told so within a quarter of a second.
        let mut p = Pace::default();
        let mut at = 0;
        for _ in 0..100 { at += 40; p.at(at, 60); }
        assert!(p.told < 32.0);
        for _ in 0..16 { at += 16; p.at(at, 60); }
        assert!(p.told > 42.0, "{}", p.told);
    }

    #[test]
    fn fine_pictures_are_not_made_finer_and_big_ones_are_made_good_quickly() {
        let mut p = Pace::default();
        let mut at = 0;
        let mut go = |p: &mut Pace, n: usize, bytes: usize, qp: u32| { for _ in 0..n { at += 33; p.at(at, 60); p.after(at, bytes, qp, 6000); } p.told };
        assert!(go(&mut p, 60, 20_000, 42) < 32.0, "rough: all of the bitrate");
        assert_eq!(go(&mut p, 5, 20_000, 24), 60.0, "fine: no more than it needs");
        assert_eq!(go(&mut p, 60, 20_000, 35), 60.0, "in between: as it was");
        go(&mut p, 1, 400_000, 24);
        assert!(go(&mut p, 5, 20_000, 24) < 32.0, "after a big one, the next come at the full rate");
        assert_eq!(go(&mut p, 40, 20_000, 24), 60.0, "for a second");
        assert!(go(&mut p, 5, 20_000, 40) < 32.0, "rough again");
        go(&mut p, 5, 0, 0);
        assert!(p.told < 32.0, "one that was held back says nothing");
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
    /// The faster search finds the very same: the same bytes as with OpenH264's own, for pages that are new, new in part,
    /// scrolled and moved sideways, at sizes with and without odd edges. (In one slice: in two, OpenH264 doesn't even
    /// repeat itself.)
    #[test]
    fn a_faster_search_changes_nothing() {
        for (w, h, high) in [(1280usize, 720usize, true), (1366, 768, false), (640, 400, true)] {
            let text: Vec<Vec<u8>> = (1..4).map(|s| text_page(w, h, s)).collect();
            let film = |own: bool| {
                OWN_SEARCH.set(own);
                let mut e = H264::in_profile(w, h, 60, 8000, None, 1, high).unwrap();
                OWN_SEARCH.set(false);
                let mut pic = I420::new(w, h);
                pic.u.fill(128); pic.v.fill(128);
                pic.y.copy_from_slice(&text[0]);
                let (mut at, mut all) = (0u64, vec![]);
                for i in 0..24usize {
                    match i % 8 {
                        1 => pic.y[..w * (h * 6 / 10)].copy_from_slice(&text[1 + i / 8 % 2][..w * (h * 6 / 10)]),
                        2 => pic.y.copy_within(w * 37.., 0),
                        3 => for row in pic.y.chunks_exact_mut(w) { row.copy_within(..w - 90, 90); },
                        4 => for (row, new) in pic.y.chunks_exact_mut(w).zip(text[2].chunks_exact(w)).skip(h / 3) { row[w / 4..w / 2].copy_from_slice(&new[w / 3..][..w / 2 - w / 4]); },
                        5 => pic.y.copy_from_slice(&text[(i / 8 + 1) % 3]),
                        _ => {}
                    }
                    all.push(e.encode(&pic, false, at).unwrap().map(|f| f.annex_b));
                    at += 200;
                }
                all
            };
            let (own, fast) = (film(true), film(false));
            for (i, (a, b)) in own.iter().zip(&fast).enumerate() { assert!(a == b, "{w}x{h}: picture {i} differs"); }
            assert!(own.iter().flatten().count() > 12, "{w}x{h}: hardly any pictures");
        }
    }

    /// After a new page every picture goes out: every other one was held back until the page's cost was made good.
    #[test]
    fn a_new_page_holds_nothing_back() {
        let (w, h) = (1920usize, 1080usize);
        let mut e = H264::in_profile(w, h, 60, 6000, None, 2, true).unwrap();
        let mut pic = I420::new(w, h);
        pic.u.fill(128); pic.v.fill(128);
        let mut held = 0;
        for i in 0..40usize {
            if i % 20 == 0 { pic.y.copy_from_slice(&text_page(w, h, 1 + i / 20)); }
            pic.y[900 * w + 20 + i * 12..][..8].fill(40);
            if e.encode(&pic, false, i as u64 * 33).unwrap().is_none() && i > 20 { held += 1; }
        }
        assert_eq!(held, 0);
    }

    /// (Elsewhere OpenH264 keeps its own two steps, see moved.rs.)
    #[test]
    #[cfg_attr(not(windows), ignore)]
    fn the_last_picture_is_listed_only_to_scroll() {
        use crate::media::moved::LISTED;
        let (w, h) = (1280usize, 720usize);
        let long = text_page(w, h * 2, 1);
        let mut e = H264::in_profile(w, h, 30, 6000, None, 2, true).unwrap();
        let mut pic = I420::new(w, h);
        pic.u.fill(128); pic.v.fill(128);
        pic.y.copy_from_slice(&long[..w * h]);
        let mut at = 0;
        let mut listed = |pic: &I420| { let n = LISTED.get(); at += 33; e.encode(pic, false, at).unwrap(); LISTED.get() - n };
        listed(&pic);
        let typed: u32 = (0..10).map(|k| { for r in 0..11 { pic.y[(500 + r) * w + 300 + k * 9] = 40; } listed(&pic) }).sum();
        assert_eq!(typed, 0, "typing");
        // By a line of text at a time, next to nothing comes into view: not worth it either.
        let slowly: u32 = (1..11).map(|k| { pic.y.copy_from_slice(&long[k * 20 * w..][..w * h]); listed(&pic) }).sum();
        assert_eq!(slowly, 0, "scrolling slowly");
        let scrolled: u32 = (1..11).map(|k| { pic.y.copy_from_slice(&long[k * 60 * w..][..w * h]); listed(&pic) }).sum();
        assert!(scrolled >= 8, "{scrolled} of 10 while scrolling");
        listed(&pic);
        assert_eq!(listed(&pic), 0, "still again");
        let pane: u32 = (1..11).map(|k| {
            for r in 0..240 { pic.y[(100 + r) * w + 80..][..400].copy_from_slice(&long[(300 + r + k * 3) * w + 80..][..400]); }
            listed(&pic)
        }).sum();
        assert_eq!(pane, 0, "a pane that scrolls");
    }

    /// Another page after a still one: as it comes, or as a whole picture asked for. What its first picture weighs and takes,
    /// and how sharp it is then and a little later. `cargo test --release another_page -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn another_page() {
        use openh264::formats::YUVSource;
        let (w, h) = (1920usize, 1080usize);
        let text: Vec<Vec<u8>> = (1..9).map(|s| text_page(w, h, s)).collect();
        for (kind, share) in [("text", 100usize), ("text", 60), ("text", 30), ("photo", 100)] { for kbps in [600u32, 1500, 3000, 6000, 14_000] { for ask in [false, true] {
            // PAGE="text,60,6000,now": only that one. PAGES, PICTURES: how many, and of each. OWN=1: with OpenH264's own search.
            if std::env::var("PAGE").is_ok_and(|v| v != format!("{kind},{share},{kbps},{}", if ask { "whole" } else { "now" })) { continue; }
            OWN_SEARCH.set(std::env::var("OWN").is_ok());
            let mut e = H264::in_profile(w, h, 60, kbps, None, 2, true).unwrap();
            let mut d = openh264::decoder::Decoder::new().unwrap();
            let mut pic = I420::new(w, h);
            pic.u.fill(128); pic.v.fill(128);
            let mut seen = vec![0u8; w * h];
            let (mut rows, mut at) = (vec![], 0u64);
            // A link that carries the bitrate: when each picture is through it, and so when the page shows and is sharp.
            let (mut through, mut shows) = (0.0f64, vec![]);
            for page in 0..std::env::var("PAGES").ok().and_then(|v| v.parse().ok()).unwrap_or(12usize) {
                let changed = h * share / 100;
                for r in 0..if page == 0 { h } else { changed } { for c in 0..w {
                    pic.y[r * w + c] = if kind == "text" { text[page % 8][r * w + c] } else {
                        let (x, y, p) = (c as f32, r as f32, page as f32);
                        (120.0 + 50.0 * ((x * 0.011 + p) .sin() + (y * 0.017 + x * 0.004 * (p + 1.0)).cos()) + ((c * 7919 ^ r * 6101).wrapping_mul(2654435761) >> 13 & 15) as f32) as u8 }; } }
                let (from, mut show, mut good, mut sum) = (at as f64, 0.0f64, 0.0f64, 0usize);
                let (mut first, mut held, mut db) = ((0usize, 0.0f64, 0u32), 0, [0f64; 4]);
                for i in 0..std::env::var("PICTURES").ok().and_then(|v| v.parse().ok()).unwrap_or(45u64) {
                    let t = std::time::Instant::now();
                    let out = e.encode(&pic, ask && i == 0 && page > 0, at).unwrap();
                    let took = t.elapsed().as_secs_f64() * 1000.0;
                    if let Some(f) = &out {
                        if let Ok(Some(y)) = d.decode(&f.annex_b) { let st = y.strides().0; for r in 0..h { seen[r * w..][..w].copy_from_slice(&y.y()[r * st..][..w]); } }
                    } else if i < 12 { held += 1; }
                    if let Some(f) = &out {
                        sum += f.annex_b.len();
                        through = through.max(at as f64) + f.annex_b.len() as f64 * 8.0 / kbps as f64;
                        if show == 0.0 { show = through - from; }
                        if good == 0.0 {
                            let m = (0..changed).map(|r| (0..w).map(|c| { let x = seen[r * w + c] as f64 - pic.y[r * w + c] as f64; x * x }).sum::<f64>()).sum::<f64>() / (w * changed) as f64;
                            if 10.0 * (65025.0 / m.max(0.01)).log10() >= 38.0 { good = through - from; }
                        }
                    }
                    if i == 0 {
                        let mut st = openh264_sys2::SEncoderStatistics::default();
                        call!(e.enc, GetOption, openh264_sys2::ENCODER_OPTION_GET_STATISTICS, (&raw mut st).cast());
                        first = (out.map_or(0, |f| f.annex_b.len()), took, st.uiAverageFrameQP);
                    }
                    if let Some(k) = [0u64, 6, 15, 85].iter().position(|k| *k == i) {
                        let m = (0..changed).map(|r| (0..w).map(|c| { let x = seen[r * w + c] as f64 - pic.y[r * w + c] as f64; x * x }).sum::<f64>()).sum::<f64>() / (w * changed) as f64;
                        db[k] = 10.0 * (65025.0 / m.max(0.01)).log10();
                    }
                    at += 33;
                }
                if page > 1 { rows.push((first, held, db)); shows.push((show, good, sum)); }
            }
            let n = rows.len() as f64;
            let mean = |f: &dyn Fn(&((usize, f64, u32), i32, [f64; 4])) -> f64| rows.iter().map(f).sum::<f64>() / n;
            let (k, sharp) = (shows.len() as f64, shows.iter().filter(|s| s.1 > 0.0).count());
            print!("shows {:4.0} ms, 38 dB {:4.0} ms ({sharp} of {k}), all {:4.0} KB | ", shows.iter().map(|s| s.0).sum::<f64>() / k,
                shows.iter().map(|s| s.1).sum::<f64>() / sharp.max(1) as f64, shows.iter().map(|s| s.2 as f64).sum::<f64>() / k / 1000.0);
            println!("{kind:<6}{share:3}% {kbps:5} kbit/s {} first {:4.0} KB {:5.1} ms QP {:4.1}, held {:.1} of 12, dB at once {:.1}, 0.2 s {:.1}, 0.5 s {:.1}, 2.8 s {:.1}", if ask { "whole  " } else { "as now " },
                mean(&|r| r.0.0 as f64) / 1000.0, mean(&|r| r.0.1), mean(&|r| r.0.2 as f64), mean(&|r| r.1 as f64), mean(&|r| r.2[0]), mean(&|r| r.2[1]), mean(&|r| r.2[2]), mean(&|r| r.2[3]));
        } } }
    }

    /// Somebody reads for eight seconds, then scrolls for one, twelve times: how much of the rate goes out in each tenth of a second,
    /// and how late the pictures are through a link that carries the rate. `cargo test --release reading_then -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn reading_then_scrolling() {
        use openh264::formats::YUVSource;
        // (ROOST_AT=1280@1100,960@700: these instead)
        let at = std::env::var("ROOST_AT").ok().map(|v| v.split(',').filter_map(|p| p.split_once('@').map(|(w, k)| (w.parse().unwrap(), k.parse().unwrap()))).collect::<Vec<(usize, u32)>>());
        for (w, kbps) in at.unwrap_or(vec![(640usize, 300u32), (640, 450), (960, 500), (960, 800), (1280, 900), (1280, 1400), (1600, 1500), (1920, 2200), (1920, 3000)]) {
            if std::env::var("ROOST_WIDTH").is_ok_and(|v| v != w.to_string()) { continue; }
            let h = w * 9 / 16 / 2 * 2;
            let page = text_page(w, h * 4, 7);
            for step in [8usize, 22, 44] {
                let mut e = H264::in_profile(w, h, 30, kbps, None, 2, true).unwrap();
                let mut pic = I420::new(w, h);
                pic.u.fill(128); pic.v.fill(128);
                let (mut at, mut top, mut through, mut bins, mut worst, mut all, mut none) = (0u64, 0usize, 0.0f64, [0.0f64; 10], vec![], vec![], 0);
                let (mut d, mut db) = (openh264::decoder::Decoder::new().unwrap(), vec![]);
                for n in 0..13 {
                    // (Down the page and up again: a jump back to its top is another page.)
                    let show = |top: usize, pic: &mut I420| { let t = top % (h * 6); pic.y.copy_from_slice(&page[t.min(h * 6 - t) * w..][..w * h]); };
                    show(top, &mut pic);
                    for i in 0..18 {
                        if let Some(f) = e.encode(&pic, false, at).unwrap() { through = through.max(at as f64) + f.annex_b.len() as f64 * 8.0 / kbps as f64; let _ = d.decode(&f.annex_b); }
                        at += if i < 12 { 120 } else { 1000 };
                    }
                    let mut most = 0.0f64;
                    for i in 0..30 {
                        top += step * w / 1280;
                        show(top, &mut pic);
                        match e.encode(&pic, false, at).unwrap() {
                            Some(f) => {
                                through = through.max(at as f64) + f.annex_b.len() as f64 * 8.0 / kbps as f64;
                                if let Ok(Some(y)) = d.decode(&f.annex_b) { if n > 0 {
                                    let (st, y) = (y.strides().0, y.y());
                                    let sum: u64 = (0..h).step_by(2).map(|r| y[r * st..][..w].iter().zip(&pic.y[r * w..][..w]).map(|(a, b)| (a.abs_diff(*b) as u64).pow(2)).sum::<u64>()).sum();
                                    db.push(10.0 * (65025.0 / (sum as f64 / (w * h / 2) as f64).max(0.01)).log10());
                                } }
                                if n > 0 { most = most.max(through - at as f64); all.push(through - at as f64); bins[i / 3] += f.annex_b.len() as f64 * 8.0 / 100.0 / kbps as f64 * 100.0 / 12.0; }
                            }
                            None => none += (n > 0) as u32,
                        }
                        at += 33;
                    }
                    if n > 0 { worst.push(most as u32); }
                }
                worst.sort();
                println!("{w}@{kbps} {step:2} | % of rate per 100 ms {} | late {:.0} ms, worst {} | {:.1} dB, least {:.1} | none {none} of 360",
                    bins.iter().map(|b| format!("{b:3.0}")).collect::<Vec<_>>().join(" "), all.iter().sum::<f64>() / all.len().max(1) as f64,
                    worst.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(" "), db.iter().sum::<f64>() / db.len().max(1) as f64, db.iter().copied().fold(99.0, f64::min));
            }
        }
    }

    /// `cargo test --release screens_compared -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn screens_compared() {
        use openh264::formats::YUVSource;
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
        let all = ["typing", "small", "scroll", "pale", "wheel", "switch", "video", "game", "busy", "window", "pane-600x400-3", "pane-1500x900-3", "editor"];
        let only = std::env::var("KINDS").unwrap_or_default();
        // (A pane of any size and speed: pane-<width>x<height>-<rows a picture>.)
        let kinds: Vec<&str> = if only.is_empty() { all.to_vec() } else { only.split(',').filter(|k| all.contains(k) || k.starts_with("pane-")).collect() };
        let draw = |kind: &str, f: usize, p: &mut I420| {
            p.u.fill(128); p.v.fill(128);
            let from = |p: &mut I420, o: usize| p.y.copy_from_slice(&long[o * w..][..w * h]);
            match kind {
                "typing" => { from(p, 0); for k in 0..f / 6 { for r in 0..11 { p.y[(900 + r) * w + 1000 + k * 9 + r % 6] = 40; } } }
                "small" => { from(p, 0); let x = 200 + f * 5 % 600; for r in 300..390 { p.y[r * w + x..r * w + x + 120].fill(120); } }
                "scroll" => from(p, f * 9 % (h * 2)),
                "pale" => { from(p, f * 9 % (h * 2)); for y in &mut p.y { *y = 235 - (235 - (*y).min(235)) / 3; } } // (grey on white)
                "wheel" => from(p, (f / 20 * 120 + [0, 20, 45, 70, 90, 105, 115, 120][(f % 20).min(7)]) % (h * 2)),
                // A window dragged over the page; a pane that scrolls in a page that doesn't, small or most of it; and a line of
                // text pushed along by what is typed in it, everything below going down now and then.
                "window" => { from(p, 0); let (a, b) = (f * 8 % 2400, f * 3 % 1200); let (x0, y0) = (a.min(2400 - a), b.min(1200 - b));
                    for r in 0..400 { p.y[(y0 + r) * w + x0..][..640].copy_from_slice(&pages[1][(100 + r) * w + 100..][..640]); } }
                k if k.starts_with("pane-") => { from(p, 0); let n: Vec<usize> = k[5..].split(['x', '-']).map(|n| n.parse().unwrap()).collect();
                    for r in 0..n[1] { p.y[(100 + r) * w + 200..][..n[0]].copy_from_slice(&long[(400 + r + f * n[2] % 1700) * w + 100..][..n[0]]); } }
                "editor" => { from(p, 0); let (down, push) = (f / 120 % 20 * 20, f / 6 * 9 % 180);
                    for r in 500 + down..h { p.y[r * w..][..w].copy_from_slice(&long[(r - down) * w..][..w]); }
                    for r in 480..500 { p.y[r * w + 400 + push..(r + 1) * w].copy_from_slice(&long[r * w + 400..(r + 1) * w - push]); } }
                "switch" => p.y.copy_from_slice(&pages[f / 45 % 4]),
                // A film: soft shapes sliding slowly, with grain. A game: a whole detailed scene sliding.
                "video" => for r in 0..h { for c in 0..w {
                    let a = ((c + f * 3) as f32 * 0.006).sin() + ((r * 2 + f * 2) as f32 * 0.004).cos() + ((c + r + f * 5) as f32 * 0.02).sin() * 0.4;
                    let g = (c.wrapping_mul(7919) ^ r.wrapping_mul(6101) ^ f.wrapping_mul(104729)).wrapping_mul(2654435761) >> 13 & 7;
                    p.y[r * w + c] = (120.0 + a * 35.0) as u8 + g as u8; } },
                _ => {
                    let t = f as f32 / 60.0;
                    let (ox, oy) = ((128.0 + 120.0 * (t * 2.1).sin()) as usize, (128.0 + 100.0 * (t * 1.3).cos()) as usize & !1);
                    // (Busy: real.bench.mjs's, which also jumps when it has gone all the way.)
                    let (ox, oy) = if kind == "busy" { (f * 11 % 256, f * 7 % 256 & !1) } else { (ox, oy) };
                    let ox = ox & !1;
                    for r in 0..h { p.y[r * w..(r + 1) * w].copy_from_slice(&noise.y[(r + oy) * nw + ox..][..w]); }
                    for r in 0..h / 2 { let s = (r + oy / 2) * (nw / 2) + ox / 2;
                        p.u[r * w / 2..(r + 1) * w / 2].copy_from_slice(&noise.u[s..][..w / 2]);
                        p.v[r * w / 2..(r + 1) * w / 2].copy_from_slice(&noise.v[s..][..w / 2]); }
                }
            }
        };
        type Tweak = fn(&mut SEncParamExt);
        let variants: [(&str, Tweak); 5] = [
            ("roost", |_| {}),
            ("high", cabac),
            ("film", |p| { cabac(p); p.iUsageType = openh264_sys2::CAMERA_VIDEO_REAL_TIME; p.bEnableSceneChangeDetect = false; }), // taken for a film
            ("paced always", |p| p.iMinQp = 10), // 0.2.57
            ("as told 1x", |p| { p.iMinQp = 10; p.sSpatialLayers[0].iMaxSpatialBitrate /= MOST_OVER }), // until 0.2.56
        ];
        let rates = match std::env::var("RATE") { // "60,30,2500": asked for, given, kbit/s
            Ok(r) => { let v: Vec<u32> = r.split(',').map(|n| n.parse().unwrap()).collect(); vec![(v[0], v[1], v[2])] }
            Err(_) => vec![(30u32, 30u32, 3000u32), (60, 30, 6000), (60, 60, 6000)],
        };
        let named = std::env::var("VARIANTS").unwrap_or_default();
        for (asked, fps, kbps) in rates { for kind in kinds.iter().copied() { for (name, tweak) in variants {
            if !named.is_empty() && !named.split(',').any(|v| v == name) { continue; }
            let mut p = params(w, h, asked, kbps, None, Complexity::Medium, 2);
            tweak(&mut p);
            let mut enc = Raw::new().unwrap();
            enc.init(&p).unwrap();
            let mut e = H264 { enc, out: Default::default(), width: w, height: h, fps: asked, kbps, max_qp: None, high: name == "high" || name == "film", slices: 2, force_next: true, content: Default::default(), pace: Default::default() };
            let mut d = openh264::decoder::Decoder::new().unwrap();
            let (mut out, mut keys, mut bytes, mut most, mut took) = (0, 0, 0usize, 0usize, 0.0);
            let (mut seen, mut psnr) = (vec![0u8; w * h], vec![]);
            let mut pic = I420::new(w, h);
            let n = fps as usize * 20;
            e.content.held = name == "film";
            e.pace.held = name.starts_with("as told");
            let (mut last, mut longest) = (0u64, 0u64);
            let mut sent: Vec<(u64, usize)> = vec![];
            // CLIMB=6000: from there up to the bitrate asked for, a quarter more each second and a half, as a session does.
            let climb: u32 = std::env::var("CLIMB").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
            if climb > 0 { e.set_bitrate(climb); }
            let mut row = 0;
            for i in 0..n {
                if climb > 0 && i > 0 && i % (fps as usize * 3 / 2) == 0 && e.kbps < kbps { let k = (e.kbps * 5 / 4).min(kbps); e.set_bitrate(k); }
                // Given half of what was asked for, a PC is uneven about it too.
                let at = (i * 1000 / fps as usize) as u64 + if asked != fps { [0, 9, 3, 14, 6][i % 5] } else { 0 };
                draw(kind, at as usize * 60 / 1000, &mut pic);
                let t = std::time::Instant::now();
                let r = e.encode(&pic, false, at).unwrap();
                took += t.elapsed().as_secs_f64() * 1000.0;
                if r.is_none() { row += 1; } else { if row > 5 { println!("  at {at} ms: {row} held in a row, {} kbit/s, told {:.0}", e.kbps, e.pace.told); } row = 0; }
                if let Some(f) = r {
                    longest = longest.max(at - last); last = at;
                    sent.push((at, f.annex_b.len()));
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
            // (After the first picture, which is always big.)
            let second = (0..sent.len()).filter(|k| sent[*k].0 > 2000).map(|k| sent[k..].iter().take_while(|x| x.0 < sent[k].0 + 1000).map(|x| x.1).sum::<usize>()).max().unwrap_or(0) / 125;
            // How long each picture takes over a link a quarter faster than the bitrate, with what waits before it.
            let (mut free, mut late) = (0.0f64, vec![]);
            for (at, b) in sent.iter().filter(|x| x.0 > 2000) { free = free.max(*at as f64) + *b as f64 * 8.0 / (kbps as f64 * 1.25); late.push((free - *at as f64) as u32); }
            late.sort();
            let on_the_way = (late[late.len() / 2], late[late.len() * 95 / 100], late[late.len() - 1]);
            println!("{fps} fps of {asked}, {kbps} kbit/s {kind:<7}{name:<11} {:5.1} fps out, longest without {longest:4} ms, {keys:3} keyframes, {:6.0} kbit/s (most in a second {second}), biggest {:4} KB, on the way {on_the_way:?} ms, {:4.1} ms, as seen: median {:.1} dB, worst tenth {:.1}",
                out as f64 / 20.0, bytes as f64 / 2500.0, most / 1000, took / n as f64, psnr[psnr.len() / 2] as f64 / 10.0, psnr[psnr.len() / 10] as f64 / 10.0);
        } } }
    }
}
