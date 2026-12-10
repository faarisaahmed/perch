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
    force_next: bool,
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
        // Bigger pictures get the faster search, so 4K at 30 frames a second stays real time on ordinary CPUs.
        let complexity = if width * height > 2_100_000 { Complexity::Low } else { Complexity::Medium };
        let mut enc = Raw::new()?;
        enc.init(&params(width, height, fps, kbps, max_qp, complexity, slices))?;
        Ok(Self { enc, out: Default::default(), width, height, fps, kbps, max_qp, force_next: true })
    }

    #[allow(non_upper_case_globals)]
    /// Encodes one picture. None means rate control skipped it (the link is full): the caller tries again soon.
    pub fn encode(&mut self, pic: &I420, force_keyframe: bool, pts_ms: u64) -> Result<Option<Encoded>, String> {
        if force_keyframe || self.force_next {
            call!(self.enc, ForceIntraFrame, true);
            self.force_next = false;
        }
        use openh264_sys2::{videoFrameTypeI, videoFrameTypeIDR, videoFrameTypeInvalid, videoFrameTypeSkip};
        let (ft, data) = self.encode_raw(pic, pts_ms)?;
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
}
