//! Runs capture for the host's `capture` commands: picks the display and size, makes an encoder, starts the screen
//! (or the synthetic pattern) and the sound, and hands encoded video and audio to the host. docs/PROTOCOL.md,
//! "WebRTC" and "IPC". Commands come from the controller thread; pictures are taken and encoded on one session
//! thread; sound comes on its source's own thread.
use crate::pointer::{LookerFactory, PointerWatch};
use crate::media::h264::{self, H264};
use crate::media::opus::AudioPipeline;
use crate::media::yuv::I420;
use crate::planner::Rect;
use crate::sizing::{self, AudioLevels, CaptureRequest};
use crate::system::{self, AudioCapture, DisplayInfo, SourceError, VideoSource};
use crate::clock;
use serde_json::{json, Value};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Where encoded media and events go (the host link).
pub trait Sink: Send + Sync {
    fn video(&self, keyframe: bool, pts_us: u64, annex_b: &[u8]) -> bool;
    /// False while the pipe to the host is backed up: video is dropped (and a keyframe follows) instead of queued.
    fn can_send_video(&self) -> bool;
    fn audio(&self, pts_us: u64, packet: &[u8]);
    fn event(&self, e: Value);
}

/// Makes the picture source for a display: the real screen or the test pattern.
pub type SourceFactory = Arc<dyn Fn(&DisplayInfo, u32) -> Result<Box<dyn VideoSource>, String> + Send + Sync>;
/// Starts the sound: the PC's own, or the test tone.
pub type AudioFactory = Arc<dyn Fn(system::AudioSink) -> Result<Box<dyn AudioCapture>, String> + Send + Sync>;
/// The displays and windows right now.
pub type Displays = Arc<dyn Fn() -> Vec<DisplayInfo> + Send + Sync>;
pub type FindWindow = Arc<dyn Fn(u32) -> Option<system::WindowInfo> + Send + Sync>;

/// With nothing new on screen, send the last picture again this often so the viewer's stream stays alive.
const REPEAT_AFTER: Duration = Duration::from_millis(1000);
/// A keyframe that rate control dropped is retried this soon, even on a still screen.
const KEYFRAME_RETRY: Duration = Duration::from_millis(100);
/// The newest picture was dropped by rate control: the viewer has an older one, so try again this soon.
const DROP_RETRY: Duration = Duration::from_millis(40);
/// Just after movement stops the last picture is rough (encoded in a hurry): for this long send it again several
/// times a second, which costs little and lets the encoder sharpen what the viewer is reading.
const SHARPEN_FOR: Duration = Duration::from_millis(1500);
const SHARPEN_EVERY: Duration = Duration::from_millis(120);
/// With a detail cap, rate control can throw away the keyframe a viewer waits for again and again on a slow link;
/// after this many in a row the cap is lifted until one gets through.
const KEYFRAME_DROPS_BEFORE_RELAX: u32 = 2;

/// The capture loop looks for commands at least this often.
const LONGEST_SLEEP: Duration = Duration::from_millis(20);

/// When the next picture may be taken, for at most `fps` a second on average. The time counts from when a picture came
/// off the screen, not from when it had been converted: that work came on top of the interval, and a real screen asked
/// for 60 gave 30. It is ready a little early, so on a 60 Hz screen each picture is taken the moment it is shown.
struct Pacer { due: Instant }

/// Further apart than this, pictures are for a viewer who isn't looking.
const SLOW: Duration = Duration::from_millis(200);

impl Pacer {
    const EARLY: Duration = Duration::from_millis(4);

    /// How long to wait, at `now`, before asking the screen for a picture.
    fn wait(&self, now: Instant) -> Duration { self.due.saturating_duration_since(now + Self::EARLY) }

    /// A picture came off the screen at `at`.
    fn taken(&mut self, at: Instant, interval: Duration) { self.due = self.due.max(at) + interval; }
}

/// What a session's pictures cost, for the log.
#[derive(Default)]
struct Tally { taken: u32, sent: u32, held: u32, read: Duration, parts: [Duration; 3], encode: Duration }

impl Tally {
    fn log(&self, since: Instant) {
        if self.taken == 0 { return; }
        let each = |d: Duration, n: u32| d.as_secs_f64() * 1000.0 / n.max(1) as f64;
        info!("pictures: {} taken in {:.0} s, {} encoded, {} held back by the bitrate; read and converted in {:.1} ms (the graphics chip {:.1}, reading {:.1}, converting {:.1}), encoded in {:.1} ms each",
            self.taken, since.elapsed().as_secs_f64(), self.sent, self.held, each(self.read, self.taken), each(self.parts[0], self.taken), each(self.parts[1], self.taken), each(self.parts[2], self.taken), each(self.encode, self.sent + self.held));
    }
}

enum Msg {
    Keyframe,
    Bitrate(u32),
    /// A new detail cap (None: none), from Sharp giving way to a slow link (host session.mjs QP_MIN_FPS).
    MaxQp(Option<u8>),
    Fps(u32),
    Reconfigure { w: usize, h: usize, fps: u32, kbps: u32, max_qp: Option<u8>, high: bool, region: Option<Rect> },
    Move(Rect),
    Pointer(bool),
    Stop,
}

/// What a running session shows (shared with the input thread, which maps pointer positions onto it).
#[derive(Clone, Debug)]
pub struct Shown {
    pub display: DisplayInfo,
    /// The part of the display shown (its own pixels), when following one window.
    pub region: Option<Rect>,
    pub window: Option<u32>,
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    pub audio: bool,
}

/// The part of the screen in the picture when the button now held went down, with one window shown by itself. The picture goes
/// after a window being dragged: each move then counted from the window's new place, and it ran away from the finger.
pub type Dragged = Arc<Mutex<Option<Rect>>>;

impl Shown {
    /// Where input goes, and where the pointer is said to be.
    pub fn bounds_in(&self, dragged: &Dragged) -> Rect {
        match *dragged.lock().unwrap() { Some(r) if self.region.is_some() => r, _ => self.input_bounds() }
    }

    /// The part of the virtual desktop in the picture: input maps onto it.
    pub fn input_bounds(&self) -> Rect {
        match self.region {
            Some(r) => Rect::new(self.display.rect.x + r.x, self.display.rect.y + r.y, r.w, r.h),
            None => self.display.rect,
        }
    }
}

struct Session {
    tx: Sender<Msg>,
    thread: Option<std::thread::JoinHandle<()>>,
    request: CaptureRequest,
}

pub struct CaptureController {
    sink: Arc<dyn Sink>,
    sources: SourceFactory,
    audio_factory: AudioFactory,
    displays: Displays,
    find_window: FindWindow,
    session: Option<Session>,
    pub shown: Arc<Mutex<Option<Shown>>>,
    pub dragged: Dragged,
    audio: Option<Box<dyn AudioCapture>>,
    pipeline: Arc<Mutex<Option<AudioPipeline>>>,
    levels: AudioLevels,
    last_request: Option<CaptureRequest>,
    /// A new window size is only taken once it has been seen twice in a row, so dragging an edge doesn't rebuild
    /// the encoder several times a second.
    pending_size: Option<(f64, f64)>,
    failures: Arc<Mutex<Vec<String>>>,
    /// Tells of the pointer while the picture is without it.
    pub looker: Option<LookerFactory>,
    pointer: Option<PointerWatch>,
}

impl CaptureController {
    pub fn new(sink: Arc<dyn Sink>, sources: SourceFactory, audio_factory: AudioFactory, displays: Displays, find_window: FindWindow) -> Self {
        Self { sink, sources, audio_factory, displays, find_window, session: None, shown: Arc::new(Mutex::new(None)), dragged: Arc::default(),
            audio: None, pipeline: Arc::new(Mutex::new(None)), levels: AudioLevels::NORMAL, last_request: None,
            pending_size: None, failures: Arc::new(Mutex::new(vec![])), looker: None, pointer: None }
    }

    pub fn levels(&self) -> AudioLevels { self.levels }
    pub fn is_capturing(&self) -> bool { self.session.is_some() }
    pub fn window_id(&self) -> Option<u32> { self.shown.lock().unwrap().as_ref().and_then(|s| s.window) }

    pub fn set_levels(&mut self, levels: AudioLevels) {
        self.levels = levels;
        if let Some(p) = self.pipeline.lock().unwrap().as_mut() { p.gain.target = levels.stream as f32; }
    }

    pub fn keyframe(&self) {
        if let Some(s) = &self.session { let _ = s.tx.send(Msg::Keyframe); }
    }

    pub fn set_bitrate(&mut self, kbps: u32) {
        let kbps = sizing::clamp_kbps(kbps as i64);
        if let Some(r) = &mut self.last_request { r.kbps = kbps; } // (a window reshaped went back to the first bitrate)
        if let Some(s) = &mut self.session { s.request.kbps = kbps; let _ = s.tx.send(Msg::Bitrate(kbps)); }
        self.fit_sound(kbps);
    }

    fn fit_sound(&self, kbps: u32) {
        if let Some(p) = self.pipeline.lock().unwrap().as_mut() { p.fit(kbps); }
    }

    /// A new detail cap on the running capture (51 or more: none). OpenH264 takes it as a new encoder, so the next
    /// picture is a keyframe; it changes only a few times when a link is too slow for Sharp.
    pub fn set_max_qp(&mut self, qp: i64) {
        let cap = if qp >= 51 { None } else { Some(sizing::clamp_qp(qp)) };
        if let Some(s) = &mut self.session {
            if s.request.max_qp == cap { return; }
            s.request.max_qp = cap;
            if let Some(r) = &mut self.last_request { r.max_qp = cap; }
            let _ = s.tx.send(Msg::MaxQp(cap));
            info!("detail cap now {} (the link)", cap.map(|q| format!("QP {q}")).unwrap_or_else(|| "off".into()));
        }
    }

    /// More or fewer pictures a second from the running capture: the same encoder, and no keyframe.
    pub fn set_fps(&mut self, fps: u32) {
        let Some(s) = &mut self.session else { return };
        if s.request.fps == fps { return; }
        s.request.fps = fps;
        if let Some(r) = &mut self.last_request { r.fps = fps; }
        if let Some(shown) = self.shown.lock().unwrap().as_mut() { shown.fps = fps; }
        let _ = s.tx.send(Msg::Fps(fps));
        info!("{fps} fps from now");
        self.emit_started();
    }

    /// Starts capture, or changes what is being captured.
    pub fn capture(&mut self, request: CaptureRequest) {
        self.last_request = Some(request.clone());
        self.pending_size = None;
        self.start(request);
    }

    fn start(&mut self, request: CaptureRequest) {
        let all = (self.displays)();
        let Some(mut display) = request.display.and_then(|id| all.iter().find(|d| d.id == id).cloned())
            .or_else(|| all.iter().find(|d| d.main).cloned()).or_else(|| all.first().cloned())
        else {
            self.sink.event(json!({"e": "capture-error", "code": "capture-failed", "message": "This PC has no display to capture."}));
            return;
        };
        if let Some(want) = request.display.filter(|want| *want != display.id && request.only && request.window.is_none()) {
            info!("display {want} is not connected; only guests are watching, who see no other");
            self.silence();
            self.sink.event(json!({"e": "display-gone", "display": want}));
            return;
        }
        if let Some(want) = request.display { if want != display.id { info!("display {want} is not connected; capturing display {} instead", display.id); } }
        // One window: the part of its display it covers right now. A window that is gone (closed, minimised, on
        // another desktop) means the whole display again, and the host is told.
        let mut region = None;
        if let Some(wid) = request.window {
            if let Some(w) = (self.find_window)(wid) {
                let mid = w.rect.mid();
                if !system::contains(display.rect, mid) {
                    if let Some(other) = all.iter().find(|d| system::contains(d.rect, mid)) { display = other.clone(); }
                }
                region = system::region_of(w.rect, display.rect);
            }
            if region.is_none() && request.only {
                info!("window {wid} is no longer on screen; a guest link is out, so nothing else is shown");
                self.silence();
                self.sink.event(json!({"e": "window-gone", "window": wid}));
                return;
            }
            if region.is_none() {
                if let Some(r) = self.last_request.as_mut() { if r.window == Some(wid) { r.window = None; } }
                info!("window {wid} is no longer on screen; showing the whole display");
                self.sink.event(json!({"e": "window-gone", "window": wid}));
            }
        }
        let (pw, ph) = region.map(|r| (r.w, r.h)).unwrap_or((display.rect.w, display.rect.h));
        let (w, h) = sizing::output_size(pw as u32, ph as u32, request.max_edge);
        let (w, h) = (w as usize, h as usize);
        let window = if region.is_some() { request.window } else { None };

        let current = self.shown.lock().unwrap().clone();
        if let (Some(cur), Some(s)) = (current, self.session.as_mut()) {
            // (Another resolution or scaling: everything anew, as if it were another display.)
            if cur.display.id == display.id && cur.display.rect == display.rect && cur.audio == request.audio {
                if s.request.pointer != request.pointer { let _ = s.tx.send(Msg::Pointer(request.pointer)); }
                if cur.width == w && cur.height == h && cur.region == region && cur.fps == request.fps && s.request.max_qp == request.max_qp && s.request.high == request.high {
                    // Same picture: keep the stream, take the new bitrate, and send a keyframe for whoever asked.
                    let _ = s.tx.send(Msg::Bitrate(request.kbps));
                    let _ = s.tx.send(Msg::Keyframe);
                    let kbps = request.kbps;
                    s.request = request;
                    self.fit_sound(kbps);
                    self.emit_started();
                    return;
                }
                // Same display, new size, region or frame rate: a new encoder on the running stream, so the sound
                // carries on.
                let _ = s.tx.send(Msg::Reconfigure { w, h, fps: request.fps, kbps: request.kbps, max_qp: request.max_qp, high: request.high, region });
                s.request = request.clone();
                *self.shown.lock().unwrap() = Some(Shown { display, region, window, width: w, height: h, fps: request.fps, audio: request.audio });
                info!("capture changed to {w}x{h} at {} fps, {} kbit/s{}", request.fps, request.kbps, if region.is_some() { ", one window" } else { "" });
                self.emit_started();
                return;
            }
        }
        self.teardown();
        // The encoder is made on its own thread while the screen capture starts: it takes 20 to 30 ms at 1080p (two
        // slices, media/h264.rs) and doesn't need it.
        let started = std::time::Instant::now();
        let (fps, kbps, max_qp, high) = (request.fps, request.kbps, request.max_qp, request.high);
        let making = std::thread::Builder::new().name("roost-encoder".into())
            .spawn(move || { let t = std::time::Instant::now(); H264::for_viewers(w, h, fps, kbps, max_qp, high).map(|e| (e, t.elapsed())) })
            .expect("encoder thread");
        let mut source = match (self.sources)(&display, request.fps) {
            Ok(s) => s,
            Err(e) => {
                warn!("capture failed to start: {e}");
                self.sink.event(json!({"e": "capture-error", "code": "capture-failed", "message": format!("Couldn't capture the screen: {e}")}));
                return;
            }
        };
        source.configure(region, w, h);
        source.draw_pointer(request.pointer);
        let source_took = started.elapsed();
        let (encoder, encoder_took) = match making.join().unwrap_or_else(|_| Err("the encoder thread stopped".into())) {
            Ok(e) => e,
            Err(e) => {
                self.sink.event(json!({"e": "capture-error", "code": "capture-failed", "message": format!("Couldn't start the video encoder: {e}")}));
                return;
            }
        };
        let shown = Shown { display: display.clone(), region, window, width: w, height: h, fps: request.fps, audio: request.audio };
        *self.shown.lock().unwrap() = Some(shown);
        let (tx, rx) = mpsc::channel();
        let sink = self.sink.clone();
        let sources = self.sources.clone();
        let failures = self.failures.clone();
        let req = request.clone();
        let source_name = source.name();
        let thread = std::thread::Builder::new().name("roost-video".into()).spawn(move || {
            run_session(rx, source, encoder, req, display, region, sink, sources, failures);
        }).expect("video thread");
        info!("capture started: {source_name} at {w}x{h}, {} fps, {} kbit/s{}, audio {} (in {} ms: screen {}, encoder {} alongside)",
            request.fps, request.kbps, request.max_qp.map(|q| format!(", detail cap QP {q}")).unwrap_or_default(), request.audio,
            started.elapsed().as_millis(), source_took.as_millis(), encoder_took.as_millis());
        let (audio, kbps) = (request.audio, request.kbps);
        self.session = Some(Session { tx, thread: Some(thread), request });
        self.emit_started();
        // The sound last, so the picture never waits for it: it mostly starts in 1 to 3 ms, but the first time took 20
        // to 140, and where it can't start Windows may take 6 s to say so.
        if audio && self.audio.is_none() {
            let t = Instant::now();
            self.start_audio();
            self.fit_sound(kbps);
            info!("sound {} in {} ms, the picture already on its way", if self.audio.is_some() { "started" } else { "not started" }, t.elapsed().as_millis());
        }
    }

    fn start_audio(&mut self) {
        if self.audio.is_some() { return; }
        match AudioPipeline::new() {
            Ok(mut p) => { p.gain.target = self.levels.stream as f32; *self.pipeline.lock().unwrap() = Some(p); }
            Err(e) => { warn!("no sound: {e}"); return; }
        }
        let pipeline = self.pipeline.clone();
        let sink = self.sink.clone();
        let feed: system::AudioSink = Box::new(move |pcm: &[f32], pts: u64| {
            if let Some(p) = pipeline.lock().unwrap().as_mut() { p.feed(pcm, pts, |t, pk| sink.audio(t, &pk)); }
        });
        match (self.audio_factory)(feed) {
            Ok(a) => self.audio = Some(a),
            Err(e) => warn!("no sound from this PC: {e}"),
        }
    }

    fn emit_started(&mut self) {
        self.pointer = None;
        let Some(s) = self.shown.lock().unwrap().clone() else { return };
        let mut e = json!({"e": "capture-started", "display": s.display.id, "width": s.width, "height": s.height,
                           "fps": s.fps, "profile": "baseline", "encoder": h264::NAME});
        if let Some(w) = s.window { e["window"] = json!(w); }
        let without = self.session.as_ref().is_some_and(|s| !s.request.pointer);
        if without { e["pointer"] = json!(false); }
        self.sink.event(e);
        if let (true, Some(l)) = (without, &self.looker) { self.pointer = Some(PointerWatch::start(l(), self.shown.clone(), self.dragged.clone(), self.sink.clone())); }
    }

    /// Stops capture. `notify` false is for when there is no host left to tell.
    /// No picture and no sound any more.
    fn silence(&mut self) {
        self.teardown();
        if let Some(mut a) = self.audio.take() { a.stop(); }
        *self.pipeline.lock().unwrap() = None;
    }

    pub fn stop(&mut self, reason: &str, notify: bool) {
        self.last_request = None;
        self.silence();
        if notify { self.sink.event(json!({"e": "capture-stopped", "reason": reason})); }
    }

    fn teardown(&mut self) {
        self.pointer = None;
        if let Some(mut s) = self.session.take() {
            let _ = s.tx.send(Msg::Stop);
            if let Some(t) = s.thread.take() { let _ = t.join(); }
        }
        *self.shown.lock().unwrap() = None;
    }

    /// Called a few times a second by the controller: follows the one window being shown, and notices a session
    /// that ended by itself (the display went away for good).
    pub fn tick(&mut self) {
        // (Said just before the thread is over: kept until it is, or nobody was told.)
        let over = self.session.as_ref().is_some_and(|s| s.thread.as_ref().is_some_and(|t| t.is_finished()));
        let failed: Vec<String> = if over { std::mem::take(&mut *self.failures.lock().unwrap()) } else { vec![] };
        if !failed.is_empty() {
            self.teardown();
            if let Some(mut a) = self.audio.take() { a.stop(); }
            *self.pipeline.lock().unwrap() = None;
            self.sink.event(json!({"e": "capture-error", "code": "capture-failed", "message": failed.join("; ")}));
            self.sink.event(json!({"e": "capture-stopped", "reason": "error"}));
            self.last_request = None;
            return;
        }
        let Some(request) = self.last_request.clone() else { return };
        let Some(wid) = request.window else { return };
        let Some(cur) = self.shown.lock().unwrap().clone() else { return };
        if cur.window != Some(wid) { return; }
        let Some(shown) = cur.region else { return };
        let target = (self.find_window)(wid)
            .filter(|w| system::contains(cur.display.rect, w.rect.mid()))
            .and_then(|w| system::region_of(w.rect, cur.display.rect));
        let Some(target) = target else { return self.start(request) };
        if target == shown { self.pending_size = None; return; }
        if (target.w, target.h) == (shown.w, shown.h) {
            self.pending_size = None;
            if let Some(s) = &self.session { let _ = s.tx.send(Msg::Move(target)); }
            if let Some(sh) = self.shown.lock().unwrap().as_mut() { sh.region = Some(target); }
        } else if self.pending_size == Some((target.w, target.h)) {
            self.pending_size = None;
            self.start(request);
        } else {
            self.pending_size = Some((target.w, target.h));
        }
    }
}

/// When to try for the better capture again: after 1 s, then twice as long each time, five minutes at most (a PC may never have it, and a try may cost a picture or two).
struct SecondBest { next: Instant, wait: Duration }

impl SecondBest {
    fn new(now: Instant) -> Self { let wait = Duration::from_secs(1); Self { next: now + wait, wait } }
    fn due(&mut self, now: Instant) -> bool {
        if now < self.next { return false; }
        self.wait = (self.wait * 2).min(Duration::from_secs(300));
        self.next = now + self.wait;
        true
    }
}

/// Until a keyframe has gone out, and again after any frame that couldn't be sent, only a keyframe may: every other
/// frame builds on pictures the viewer would never have had.
struct Gate { awaiting: bool }

impl Gate {
    fn admit(&mut self, keyframe: bool, can_send: bool) -> bool {
        if !can_send { self.awaiting = true; return false; }
        if keyframe { self.awaiting = false; return true; }
        !self.awaiting
    }
}

#[allow(clippy::too_many_arguments)]
fn run_session(rx: Receiver<Msg>, mut source: Box<dyn VideoSource>, mut enc: H264, request: CaptureRequest, display: DisplayInfo,
               mut region: Option<Rect>, sink: Arc<dyn Sink>, sources: SourceFactory, failures: Arc<Mutex<Vec<String>>>) {
    let mut gate = Gate { awaiting: true };
    let mut pic = I420::new(enc.width, enc.height);
    let mut have = false;
    let mut fps = request.fps;
    let mut max_qp = request.max_qp;
    let mut pointer = request.pointer;
    let mut second_best = SecondBest::new(Instant::now());
    let mut last_encode = Instant::now() - Duration::from_secs(10);
    let mut pacer = Pacer { due: Instant::now() };
    let (mut tally, began) = (Tally::default(), Instant::now());
    let mut last_new = Instant::now() - Duration::from_secs(10);
    let mut dropped = false;
    let mut keyframe_drops = 0u32;
    let mut relaxed = false;
    let mut clock = clock::Monotonic::default();
    let mut lost_since: Option<Instant> = None;
    let mut rebuilds = 0u32;

    loop {
        // Commands first.
        loop {
            match rx.try_recv() {
                Ok(Msg::Stop) | Err(mpsc::TryRecvError::Disconnected) => return tally.log(began),
                Ok(Msg::Keyframe) => gate.awaiting = true,
                Ok(Msg::Bitrate(k)) => enc.set_bitrate(k),
                Ok(Msg::MaxQp(q)) => if q != max_qp { max_qp = q; relaxed = false; rebuild_cap(&mut enc, q); },
                Ok(Msg::Fps(f)) => { fps = f; enc.set_fps(f); pacer = Pacer { due: Instant::now() }; }
                Ok(Msg::Pointer(on)) => { pointer = on; source.draw_pointer(on); }
                Ok(Msg::Move(r)) => { region = Some(r); source.configure(region, enc.width, enc.height); }
                Ok(Msg::Reconfigure { w, h, fps: f, kbps, max_qp: q, high, region: r }) => {
                    match enc.resized(w, h, f, kbps, q, high) {
                        Ok(()) => {
                            fps = f;
                            pacer = Pacer { due: Instant::now() }; // not the old rate's next turn, up to a second away
                            max_qp = q;
                            relaxed = false;
                            region = r;
                            source.configure(region, w, h);
                            pic = I420::new(w, h);
                            have = false; // the old size; a picture of the new size arrives in a moment
                            gate.awaiting = true;
                        }
                        Err(e) => warn!("could not resize capture: {e}"),
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }

        // At most `fps` pictures a second.
        let interval = Duration::from_micros(1_000_000 / fps.max(1) as u64);
        let wait = pacer.wait(Instant::now());
        // (In short sleeps: at one a second, for a viewer out of sight, a command to speed up again mustn't wait for it.)
        if !wait.is_zero() { std::thread::sleep(wait.min(LONGEST_SLEEP)); }
        if wait > LONGEST_SLEEP { continue; }

        // Back from a UAC prompt or the lock screen just before the better capture was: that one is tried again, now and then.
        if source.second_best() && second_best.due(Instant::now()) {
            if let Ok(mut s) = sources(&display, fps) {
                if !s.second_best() {
                    s.configure(region, enc.width, enc.height);
                    s.draw_pointer(pointer);
                    info!("capture: {} again", s.name());
                    source = s;
                }
            }
        }

        let looked = source.taken();
        let got = match source.next(&mut pic, Duration::from_millis(40)) {
            Ok(g) => { lost_since = None; g }
            Err(SourceError::Lost(why)) => {
                // Display mode change, the lock screen or a UAC prompt (the secure desktop can't be captured), a
                // lost graphics device: keep the viewer's stream alive with the last picture and try again.
                if lost_since.is_none() { info!("capture interrupted ({why}); retrying"); }
                lost_since.get_or_insert_with(Instant::now);
                std::thread::sleep(Duration::from_millis(250));
                match sources(&display, fps) {
                    Ok(mut s) => { s.configure(region, enc.width, enc.height); s.draw_pointer(pointer); source = s; rebuilds += 1; second_best = SecondBest::new(Instant::now()); }
                    Err(e) => if rebuilds == 0 { warn!("capture can't restart yet: {e}") },
                }
                false
            }
            Err(SourceError::Fatal(why)) => {
                warn!("capture stopped: {why}");
                failures.lock().unwrap().push(why);
                return;
            }
        };
        let now = Instant::now();
        let idle = now - last_encode;
        let repeat = have && (idle >= REPEAT_AFTER
            || (gate.awaiting && idle >= KEYFRAME_RETRY)
            || (dropped && idle >= DROP_RETRY)
            || (now - last_new < SHARPEN_FOR && idle >= SHARPEN_EVERY));
        if got { have = true; last_new = now; }
        if !(got || repeat) {
            // Something changed, but beside the window that is shown: at one picture a second, for a viewer out of sight,
            // the next look waits its turn as well, or a video there is copied 60 times a second for nothing.
            if interval > SLOW && source.taken() != looked { pacer.taken(now, interval); }
            continue;
        }
        let at = if got { source.taken().unwrap_or(now) } else { now };
        pacer.taken(at, interval);
        if got { tally.taken += 1; tally.read += now - at; for (sum, d) in tally.parts.iter_mut().zip(source.took()) { *sum += d; } }

        last_encode = now;
        let force = gate.awaiting;
        // (A whole picture is as rough as a new one, also of a screen that stood still for long: sharpened too, or a page being read
        // stays rough after one was asked for.)
        if force { last_new = now; }
        let pts = clock.next(clock::now_us());
        let t = Instant::now();
        let film = enc.moving();
        let encoded = enc.encode(&pic, force, pts / 1000);
        tally.encode += t.elapsed();
        // (The host may want it smaller: at once, before the next picture, which is a whole one.)
        if enc.moving() != film { sink.event(serde_json::json!({"e": "film", "on": !film})); }
        match encoded {
            Ok(Some(f)) => {
                tally.sent += 1;
                dropped = false;
                if f.keyframe {
                    last_new = now; // (also one nobody asked for: the first of a new encoder)
                    keyframe_drops = 0;
                    // A keyframe got through: put the detail cap back.
                    if relaxed { relaxed = false; rebuild_cap(&mut enc, max_qp); }
                }
                if gate.admit(f.keyframe, sink.can_send_video()) { sink.video(f.keyframe, pts, &f.annex_b); }
            }
            Ok(None) => {
                tally.held += 1;
                dropped = true;
                if force {
                    keyframe_drops += 1;
                    if max_qp.is_some() && !relaxed && keyframe_drops >= KEYFRAME_DROPS_BEFORE_RELAX {
                        relaxed = true;
                        rebuild_cap(&mut enc, None);
                        info!("detail cap lifted until a keyframe gets through");
                    }
                }
            }
            Err(e) => {
                warn!("{e}");
                failures.lock().unwrap().push(e);
                return;
            }
        }
    }
}

/// OpenH264 takes a new QP range only through a fresh encoder; the next frame is then a keyframe.
fn rebuild_cap(enc: &mut H264, qp: Option<u8>) {
    if let Err(e) = enc.set_max_qp(qp) { warn!("the detail cap can't change: {e}"); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Collect { frames: Mutex<Vec<(bool, u64, usize)>>, audio: Mutex<usize>, events: Mutex<Vec<Value>> }
    impl Sink for Collect {
        fn video(&self, k: bool, pts: u64, d: &[u8]) -> bool { self.frames.lock().unwrap().push((k, pts, d.len())); true }
        fn can_send_video(&self) -> bool { true }
        fn audio(&self, _: u64, _: &[u8]) { *self.audio.lock().unwrap() += 1; }
        // ("film" comes whenever the encoder says so, also between the others.)
        fn event(&self, e: Value) { if e["e"] != "film" { self.events.lock().unwrap().push(e); } }
    }

    fn controller(sink: Arc<Collect>) -> CaptureController {
        let s: Arc<dyn Sink> = sink;
        CaptureController::new(s,
            Arc::new(|_, fps| Ok(Box::new(system::SyntheticVideo::new(fps)) as Box<dyn VideoSource>)),
            Arc::new(|feed| Ok(Box::new(system::SyntheticAudio::start(feed)) as Box<dyn AudioCapture>)),
            Arc::new(|| vec![system::synthetic_display()]),
            Arc::new(|id| (id == system::SYNTHETIC_WINDOW).then(system::synthetic_window)))
    }

    /// Pictures a second from a screen that shows one every `every` ms, when reading and converting one takes 7 ms.
    fn paced(every: f64, fps: u32) -> (f64, f64) {
        let t0 = Instant::now();
        let at = |ms: f64| t0 + Duration::from_secs_f64(ms / 1000.0);
        let (mut now, mut p, mut n, mut late) = (0.0f64, Pacer { due: t0 }, 0, 0.0f64);
        let mut last = -1.0;
        while now < 10_000.0 {
            now += p.wait(at(now)).as_secs_f64() * 1000.0;
            // The newest picture the screen has shown, if it is new to us; else the next one, when it comes.
            let shown = (now / every).floor();
            let k = if shown > last { shown } else { last + 1.0 };
            now = now.max(k * every);
            last = k;
            p.taken(at(now), Duration::from_micros(1_000_000 / fps as u64));
            n += 1;
            if now > 1000.0 { late = late.max(now - k * every); }
            now += 7.0 + 5.0; // converted, encoded
        }
        (n as f64 / 10.0, late)
    }

    #[test]
    fn the_work_on_a_picture_does_not_slow_the_next_one() {
        let (fps, late) = paced(1000.0 / 60.0, 60);
        assert!(fps > 59.0 && fps < 61.0, "60 Hz screen: {fps}");
        assert!(late < 1.0, "each is taken as it is shown: {late} ms late");
        for hz in [59.94, 64.0, 75.0, 120.0, 144.0, 240.0] {
            let (fps, _) = paced(1000.0 / hz, 60);
            assert!(fps > 57.0 && fps < 61.0, "{hz} Hz screen: {fps}");
        }
        let (fps, _) = paced(1000.0 / 60.0, 30);
        assert!(fps > 29.0 && fps < 31.0, "30 asked for: {fps}");
    }

    /// Sound that is slow to start (up to 6 s where it can't) doesn't hold the picture up.
    #[test]
    fn the_picture_does_not_wait_for_the_sound() {
        let sink = Arc::new(Collect::default());
        let (s, seen, waiting): (Arc<dyn Sink>, _, _) = (sink.clone(), Arc::new(Mutex::new(false)), sink.clone());
        let there = seen.clone();
        let mut c = CaptureController::new(s,
            Arc::new(|_, fps| Ok(Box::new(system::SyntheticVideo::new(fps)) as Box<dyn VideoSource>)),
            Arc::new(move |feed| {
                let until = Instant::now() + Duration::from_secs(5);
                while waiting.frames.lock().unwrap().is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
                *there.lock().unwrap() = !waiting.frames.lock().unwrap().is_empty();
                Ok(Box::new(system::SyntheticAudio::start(feed)) as Box<dyn AudioCapture>)
            }),
            Arc::new(|| vec![system::synthetic_display()]), Arc::new(|_| None));
        c.capture(CaptureRequest { max_edge: 640, fps: 30, kbps: 1500, ..Default::default() });
        assert!(*seen.lock().unwrap(), "a picture went out while the sound was still starting");
        c.stop("requested", true);
    }

    /// Measures, doesn't judge: how long `capture` takes to start at 1080p when the screen capture itself takes
    /// 60 ms to come up. `cargo test --release capture_start_timing -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn capture_start_timing() {
        for _ in 0..3 {
            let sink = Arc::new(Collect::default());
            let s: Arc<dyn Sink> = sink.clone();
            let mut c = CaptureController::new(s,
                Arc::new(|_, fps| { std::thread::sleep(Duration::from_millis(60)); Ok(Box::new(system::SyntheticVideo::new(fps)) as Box<dyn VideoSource>) }),
                Arc::new(|feed| Ok(Box::new(system::SyntheticAudio::start(feed)) as Box<dyn AudioCapture>)),
                Arc::new(|| vec![system::synthetic_display()]),
                Arc::new(|_| None));
            let t = std::time::Instant::now();
            c.capture(CaptureRequest { max_edge: 1920, fps: 60, kbps: 6000, ..Default::default() });
            println!("capture started in {} ms", t.elapsed().as_millis());
            c.stop("requested", true);
        }
    }

    #[test]
    fn without_the_pointer_it_is_told_of_instead() {
        let sink = Arc::new(Collect::default());
        let mut c = controller(sink.clone());
        c.looker = Some(Arc::new(crate::pointer::synthetic));
        let named = |from: usize, e: &str| sink.events.lock().unwrap()[from..].iter().filter(|v| v["e"] == e).cloned().collect::<Vec<_>>();
        let told = |from: usize| {
            let until = std::time::Instant::now() + Duration::from_secs(5);
            while named(from, "pointer-at").is_empty() && std::time::Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
            (named(from, "capture-started"), named(from, "pointer-shape"), named(from, "pointer-at"))
        };
        let without = CaptureRequest { max_edge: 640, pointer: false, ..Default::default() };
        // Afresh every time: a viewer that has just come knows no shape yet.
        for _ in 0..2 {
            let from = sink.events.lock().unwrap().len();
            c.capture(without.clone());
            let (started, shape, at) = told(from);
            assert_eq!(started[0]["pointer"], false);
            assert!(shape[0]["png"].is_string() && shape[0]["n"] == 1);
            assert_eq!((&at[0]["x"], &at[0]["y"]), (&json!(0.5), &json!(0.5)));
        }
        let from = sink.events.lock().unwrap().len();
        c.capture(CaptureRequest { pointer: true, ..without });
        std::thread::sleep(Duration::from_millis(100));
        assert!(named(from, "capture-started")[0].get("pointer").is_none(), "in the picture again");
        assert!(named(from, "pointer-at").is_empty() && named(from, "pointer-shape").is_empty(), "and no more of it");
        c.stop("requested", true);
    }

    /// One picture, and then nothing new.
    struct Still(bool);
    impl VideoSource for Still {
        fn configure(&mut self, _: Option<Rect>, _: usize, _: usize) {}
        fn next(&mut self, _: &mut I420, t: Duration) -> Result<bool, SourceError> {
            if !std::mem::replace(&mut self.0, true) { return Ok(true); }
            std::thread::sleep(t.min(Duration::from_millis(5)));
            Ok(false)
        }
        fn name(&self) -> String { "still".into() }
    }

    #[test]
    fn a_whole_picture_of_a_still_screen_is_sharpened_like_a_new_one() {
        let sink = Arc::new(Collect::default());
        let mut c = controller(sink.clone());
        c.sources = Arc::new(|_, _| Ok(Box::new(Still(false)) as Box<dyn VideoSource>));
        c.capture(CaptureRequest { max_edge: 320, fps: 30, kbps: 2000, ..Default::default() });
        let count = |secs: f64| {
            sink.frames.lock().unwrap().clear();
            std::thread::sleep(Duration::from_secs_f64(secs));
            let f = sink.frames.lock().unwrap();
            (f.len(), f.iter().filter(|f| f.0).count())
        };
        std::thread::sleep(Duration::from_secs(3));
        let resting = count(1.5);
        c.keyframe();
        let asked = count(1.5);
        // Another detail cap makes a new encoder, and so a whole picture too.
        std::thread::sleep(Duration::from_secs(3));
        c.set_max_qp(30);
        let capped = count(2.5);
        c.stop("requested", true);
        assert!(capped.0 >= 7 && capped.1 >= 1, "{capped:?} in 2.5 s after another detail cap");
        assert!(resting.0 <= 2 && asked.0 >= 6 && asked.1 == 1, "{resting:?} pictures (whole ones) in 1.5 s, {asked:?} after one was asked for");
    }

    /// A source that notes what it was told to show; the first one made is interrupted once, or is second best.
    struct Noting { told: Arc<Mutex<Vec<(usize, Option<Rect>)>>>, nr: usize, lost: bool, second: bool }
    impl VideoSource for Noting {
        fn configure(&mut self, region: Option<Rect>, _: usize, _: usize) { self.told.lock().unwrap().push((self.nr, region)); }
        fn next(&mut self, _: &mut I420, t: Duration) -> Result<bool, SourceError> {
            if std::mem::take(&mut self.lost) { return Err(SourceError::Lost("a prompt".into())); }
            std::thread::sleep(t.min(Duration::from_millis(5)));
            Ok(true)
        }
        fn second_best(&self) -> bool { self.second }
        fn name(&self) -> String { "noting".into() }
    }
    type Told = Arc<Mutex<Vec<(usize, Option<Rect>)>>>;
    fn noting(lost: bool, second: bool) -> (CaptureController, Arc<Collect>, Told) {
        let (sink, told, made) = (Arc::new(Collect::default()), Told::default(), Arc::new(Mutex::new(0)));
        let mut c = controller(sink.clone());
        let t = told.clone();
        c.sources = Arc::new(move |_, _| {
            let mut n = made.lock().unwrap();
            *n += 1;
            Ok(Box::new(Noting { told: t.clone(), nr: *n, lost: lost && *n == 1, second: second && *n == 1 }) as Box<dyn VideoSource>)
        });
        (c, sink, told)
    }
    fn until(secs: u64, ok: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while !ok() && Instant::now() < end { std::thread::sleep(Duration::from_millis(20)); }
        ok()
    }

    #[test]
    fn one_window_stays_one_window_after_an_interruption() {
        let (mut c, _, told) = noting(true, false);
        c.capture(CaptureRequest { window: Some(system::SYNTHETIC_WINDOW), audio: false, ..Default::default() });
        assert!(until(5, || told.lock().unwrap().iter().any(|t| t.0 == 2)), "captured again");
        c.stop("requested", false);
        let told = told.lock().unwrap();
        assert!(told.iter().all(|t| t.1.is_some() && t.1 == told[0].1), "{told:?}");
    }

    #[test]
    fn the_better_capture_is_taken_when_it_is_there_again() {
        let (mut c, _, told) = noting(false, true);
        c.capture(CaptureRequest { audio: false, ..Default::default() });
        assert!(until(5, || told.lock().unwrap().iter().any(|t| t.0 == 2)));
        std::thread::sleep(Duration::from_millis(1500));
        c.stop("requested", false);
        assert!(!told.lock().unwrap().iter().any(|t| t.0 > 2), "and nothing is tried after that");
        // Where there is none: 1 s, then twice as long each time, five minutes at most.
        let t0 = Instant::now();
        let (mut s, mut tries) = (SecondBest::new(t0), vec![]);
        for i in 0..3600 { if s.due(t0 + Duration::from_secs(i)) { tries.push(i); } }
        assert_eq!(tries[..6], [1, 3, 7, 15, 31, 63]);
        assert!(tries.windows(2).all(|w| w[1] - w[0] <= 300) && tries.len() < 22, "{tries:?}");
    }

    #[test]
    fn guests_left_with_one_window_see_nothing_once_it_is_gone() {
        let sink = Arc::new(Collect::default());
        let mut c = controller(sink.clone());
        let there = Arc::new(Mutex::new(true));
        let t = there.clone();
        c.find_window = Arc::new(move |id| (id == system::SYNTHETIC_WINDOW && *t.lock().unwrap()).then(system::synthetic_window));
        c.capture(CaptureRequest { window: Some(system::SYNTHETIC_WINDOW), only: true, kbps: 6000, ..Default::default() });
        assert!(until(5, || !sink.frames.lock().unwrap().is_empty()));
        // (What the link called for since is kept for when the window is reshaped.)
        c.set_bitrate(2000);
        assert_eq!(c.last_request.as_ref().unwrap().kbps, 2000);
        *there.lock().unwrap() = false;
        c.tick();
        assert!(!c.is_capturing());
        assert_eq!(sink.events.lock().unwrap().last().unwrap()["e"], "window-gone");
        let n = sink.frames.lock().unwrap().len();
        for _ in 0..3 { c.tick(); std::thread::sleep(Duration::from_millis(50)); }
        assert_eq!(sink.frames.lock().unwrap().len(), n, "not the whole screen");
        assert!(c.audio.is_none(), "nor the sound");
        c.capture(CaptureRequest { display: Some(77), only: true, ..Default::default() });
        assert!(!c.is_capturing());
        assert_eq!(sink.events.lock().unwrap().last().unwrap()["e"], "display-gone");
    }

    #[test]
    fn a_window_being_dragged_is_measured_from_where_the_button_went_down() {
        let display = crate::system::synthetic_display();
        let (from, now) = (Rect::new(10.0, 20.0, 400.0, 300.0), Rect::new(90.0, 20.0, 400.0, 300.0));
        let mut s = Shown { display: display.clone(), region: Some(now), window: Some(7), width: 400, height: 300, fps: 30, audio: false };
        let dragged = Dragged::default();
        assert_eq!(s.bounds_in(&dragged), s.input_bounds());
        *dragged.lock().unwrap() = Some(from);
        assert_eq!(s.bounds_in(&dragged), from);
        s.region = None; // the whole screen again meanwhile
        assert_eq!(s.bounds_in(&dragged), display.rect);
    }

    #[test]
    fn capture_starts_with_a_keyframe_resizes_follows_a_window_and_stops() {
        let sink = Arc::new(Collect::default());
        let mut c = controller(sink.clone());
        c.capture(CaptureRequest { max_edge: 640, fps: 30, kbps: 1500, ..Default::default() });
        // Waits for frames and sound rather than a fixed time: CI's ARM machines run the debug build slowly.
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while (sink.frames.lock().unwrap().len() < 5 || *sink.audio.lock().unwrap() < 10) && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        {
            let f = sink.frames.lock().unwrap();
            assert!(f.len() >= 5, "frames flow: {}", f.len());
            assert!(f[0].0, "the first frame is a keyframe");
            assert!(f.windows(2).all(|w| w[1].1 > w[0].1), "timestamps go forward");
        }
        assert!(*sink.audio.lock().unwrap() >= 10, "sound flows");
        assert_eq!(sink.events.lock().unwrap()[0]["width"], 640);
        // A new size on the same display: same stream, a new keyframe.
        sink.frames.lock().unwrap().clear();
        c.capture(CaptureRequest { max_edge: 1280, fps: 30, kbps: 1500, ..Default::default() });
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while !sink.frames.lock().unwrap().iter().any(|f| f.0) && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(sink.frames.lock().unwrap().iter().any(|f| f.0), "a keyframe starts the new size");
        assert_eq!(sink.events.lock().unwrap().last().unwrap()["width"], 1280);
        // More pictures a second: they go on. (That it takes no keyframe is tested with the encoder: here one also comes
        // when this machine is so busy that the pattern has jumped, which OpenH264 takes for a new scene.)
        std::thread::sleep(Duration::from_millis(300));
        sink.frames.lock().unwrap().clear();
        c.set_fps(60);
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while sink.frames.lock().unwrap().len() < 3 && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(sink.frames.lock().unwrap().len() >= 3, "pictures go on");
        assert_eq!(sink.events.lock().unwrap().last().unwrap()["fps"], 60);
        // One window.
        c.capture(CaptureRequest { max_edge: 1920, window: Some(system::SYNTHETIC_WINDOW), ..Default::default() });
        let e = sink.events.lock().unwrap().last().unwrap().clone();
        assert_eq!((e["width"].as_u64(), e["height"].as_u64(), e["window"].as_u64()), (Some(800), Some(600), Some(7)));
        assert_eq!(c.shown.lock().unwrap().as_ref().unwrap().input_bounds(), Rect::new(200.0, 100.0, 800.0, 600.0));
        c.capture(CaptureRequest { window: Some(99), ..Default::default() });
        assert!(sink.events.lock().unwrap().iter().any(|e| e["e"] == "window-gone"));
        c.stop("requested", true);
        assert_eq!(sink.events.lock().unwrap().last().unwrap()["e"], "capture-stopped");
        let n = sink.frames.lock().unwrap().len();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(sink.frames.lock().unwrap().len(), n, "nothing after stop");
    }
}
