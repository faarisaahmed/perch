// Runs capture for the host's `capture` commands: picks the display and size, makes an encoder, starts the screen
// (or the synthetic pattern), and hands encoded video and audio back. docs/PROTOCOL.md, "WebRTC" and "IPC".
//
// Threads: commands arrive on the main thread and are run one after another (starting ScreenCaptureKit is async,
// and a quick capture-on/capture-off pair must not overlap). Everything about pictures runs on one video queue;
// encoded frames come back on VideoToolbox's thread; audio has its own queue.
import Foundation
import CoreMedia
import CoreVideo
import CoreGraphics
import ScreenCaptureKit
import PerchCore

/// The host clock in microseconds: what ScreenCaptureKit stamps its buffers with, so video and audio line up.
public func hostMicros() -> UInt64 { micros(CMClockGetTime(CMClockGetHostTimeClock())) ?? 0 }

func micros(_ t: CMTime) -> UInt64? {
    guard t.isValid, t.isNumeric else { return nil }
    return UInt64(max(0, t.seconds) * 1_000_000)
}

/// Timestamps that only ever go forward (the protocol promises monotonic pts). Use from one queue.
final class MonotonicClock {
    private var last: UInt64 = 0
    func next(_ candidate: UInt64) -> UInt64 {
        last = max(last + 1, candidate)
        return last
    }
}

/// Decides which encoded frames may go to the host. Until a keyframe has gone out, and again after any frame that
/// couldn't be sent, only a keyframe may: every other frame builds on pictures the viewer would never have had.
final class KeyframeGate {
    private let lock = NSLock()
    private var awaiting = true
    private var closed = false

    var isAwaiting: Bool { lock.withLock { awaiting } }
    func request() { lock.withLock { awaiting = true } }
    func close() { lock.withLock { closed = true } }

    func admit(_ frame: EncodedFrame, canSend: Bool) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if closed { return false }
        if !canSend { awaiting = true; return false }
        if frame.isKeyframe { awaiting = false; return true }
        return !awaiting
    }
}

/// System audio (or the test tone) → 20 ms Opus packets with their timestamps. Audio queue only.
final class AudioPipeline {
    private let encoder: OpusEncoder
    private let clock = MonotonicClock()
    var onPacket: ((UInt64, Data) -> Void)?
    /// How loud what is sent is ("sent to this device", AudioLevels.stream).
    var gain = GainStage()

    private var kbps = 64

    init() throws { encoder = try OpusEncoder(channels: 2, bitRate: 64_000) }

    /// Less for the sound while the picture has next to nothing (CaptureSizing.audioKbps).
    func fit(video: Int) {
        let to = CaptureSizing.audioKbps(video: video, was: kbps)
        if to == kbps { return }
        kbps = to
        encoder.setBitRate(to * 1000)
    }

    /// `pts` is the time of the first frame in `pcm` (interleaved stereo, 48 kHz).
    func feed(_ pcm: [Float], pts: UInt64) {
        var pcm = pcm
        gain.apply(&pcm)
        // Frames still waiting from the previous buffer come first in the next packet.
        var t = Double(pts) - Double(encoder.bufferedFrames) * 1_000_000 / Double(OpusEncoder.sampleRate)
        for packet in encoder.encode(pcm) {
            onPacket?(clock.next(UInt64(max(0, t))), packet)
            t += 1_000_000 * Double(OpusEncoder.framesPerPacket) / Double(OpusEncoder.sampleRate)
        }
    }
}

/// One running capture: a source, an encoder and the timers that keep pictures coming while the screen is still.
/// Sendable by construction: its picture state is only touched on the video queue, audio state on the audio queue.
final class CaptureSession: @unchecked Sendable {
    private(set) var request: CaptureRequest
    let display: DisplayInfo
    private(set) var width: Int
    private(set) var height: Int
    /// What the source gives: the same, unless it can't be changed any more (ScreenCapturer.changesHang). Then the encoder
    /// scales its pictures, and those over request.fps are left out (video queue).
    private var sourceWidth: Int
    private var sourceHeight: Int
    private var sourceFPS: Int
    /// The size it gave before a change still on its way: the encoder scales those pictures too until the first of the new size
    /// (video queue). Skipped, the picture stood still for as long as the change took: 1.5 s where macOS never answers one.
    private var sourceWas: (width: Int, height: Int)?
    private var nextDue: UInt64 = 0
    /// The part of the display being shown (its own points, top-left origin) when following one window; nil for all.
    /// Read from other threads too (input maps onto it), so it sits behind its own lock.
    var region: CGRect? { whereLock.withLock { shownRegion } }
    var windowID: UInt32? { whereLock.withLock { shownWindow } }
    private let whereLock = NSLock()
    private var shownRegion: CGRect?
    private var shownWindow: UInt32?
    let synthetic: Bool
    let gate = KeyframeGate()
    var onVideo: ((EncodedFrame) -> Void)?
    var onAudio: ((UInt64, Data) -> Void)?
    var onFailure: ((Error) -> Void)?
    var canSend: () -> Bool = { true }
    var log: (String) -> Void = { _ in }
    /// Windows left out of the picture (the privacy curtain). Set before start(); change later with setExcluded.
    var excluded: [CGWindowID] = []

    /// False when the running stream didn't take it.
    func setExcluded(_ ids: [CGWindowID]) async -> Bool {
        excluded = ids
        do { try await capturer?.setExcluded(ids); return true }
        catch { log("could not update the capture filter: \(error.localizedDescription)"); return false }
    }

    /// Tests: changes to the made-up capture go unanswered, as ScreenCaptureKit's sometimes do (Answered.swift).
    static var pretendChangesHang = false
    /// Tests: the made-up screen stands still after its first picture.
    static var pretendStill = false

    private let videoQueue: DispatchQueue
    private let audioQueue: DispatchQueue
    private var encoder: H264Encoder
    private var capturer: ScreenCapturer?
    private var audio: AudioPipeline?
    /// The sound levels, and whether the sound comes from CaptureController's tap (SoundTapper) instead of
    /// ScreenCaptureKit. Audio queue only.
    private var levels = AudioLevels.normal
    private var tapFed = false
    private var videoTimers: [DispatchSourceTimer] = []
    private var toneTimer: DispatchSourceTimer?
    private var lastPixelBuffer: CVPixelBuffer?
    private var lastEncode: UInt64 = 0
    private var lastNewPicture: UInt64 = 0
    private let videoClock = MonotonicClock()
    /// Set (on VideoToolbox's thread) when rate control threw away the newest picture, cleared when one gets through.
    private let dropLock = NSLock()
    private var newestWasDropped = false
    /// Forced keyframes rate control has thrown away in a row (dropLock).
    private var keyframeDrops = 0
    /// New pictures, and those rate control threw away, since `countedFrom` (dropLock): see noteCounts.
    private var newPictures = 0, thrownAway = 0, countedFrom: UInt64 = 0
    /// Video queue.
    private var gaps = PictureGaps()
    /// The detail cap is lifted for now, so a keyframe can get through (video queue).
    private var qpRelaxed = false
    /// A new page on a slow link goes out coarser first (video queue): NewPage.swift.
    private var newPage = NewPage()
    private var coarseFirst = false
    /// The bitrate now (video queue; request.kbps is what the capture was asked for with).
    private var linkKbps: Int
    /// With a detail cap (request.maxQP) rate control can throw away the keyframe a viewer is waiting for, again and
    /// again on a slow link. After this many in a row the cap is lifted until a keyframe gets through, then put back.
    static let keyframeDropsBeforeRelax = 2

    /// With nothing new on screen, send the last picture again this often so the viewer's stream stays alive.
    static let repeatAfterMicros: UInt64 = 1_000_000
    /// A keyframe that rate control dropped is retried this soon, even on a still screen.
    static let keyframeRetryMicros: UInt64 = 100_000
    /// The newest picture was dropped by rate control: the viewer is looking at an older one, so try again this soon.
    static let dropRetryMicros: UInt64 = 40_000
    /// Just after movement stops the last picture is rough (it was encoded in a hurry). For this long, send it again
    /// several times a second: each repeat costs little and lets the encoder sharpen what the viewer is reading.
    static let sharpenForMicros: UInt64 = 1_500_000
    static let sharpenEveryMicros: UInt64 = 120_000

    /// "hevc", "high" or "baseline": what the encoder actually makes (it may not have accepted High). Kept apart from the
    /// encoder, so reporting it never waits for the video queue.
    var profileName: String { whereLock.withLock { shownProfile } }
    private var shownProfile = "baseline"
    private static func name(_ e: H264Encoder) -> String { e.hevc ? "hevc" : e.profile?.contains("High") == true ? "high" : "baseline" }

    /// The encoded size for the whole display, or for the part of it in `region`.
    static func outputSize(display: DisplayInfo, region: CGRect?, maxEdge: Int) -> (width: Int, height: Int) {
        var pw = display.pixelWidth, ph = display.pixelHeight
        if let r = region, display.bounds.width > 0 {
            let scale = Double(display.pixelWidth) / Double(display.bounds.width)
            pw = Int((Double(r.width) * scale).rounded())
            ph = Int((Double(r.height) * scale).rounded())
        }
        return CaptureSizing.outputSize(pixelWidth: pw, pixelHeight: ph, maxEdge: maxEdge)
    }

    init(request: CaptureRequest, display: DisplayInfo, region: CGRect? = nil, windowID: UInt32? = nil, synthetic: Bool,
         videoQueue: DispatchQueue, audioQueue: DispatchQueue) throws {
        self.request = request
        linkKbps = request.kbps
        self.display = display
        shownRegion = region
        shownWindow = region == nil ? nil : windowID
        self.synthetic = synthetic
        self.videoQueue = videoQueue
        self.audioQueue = audioQueue
        let size = Self.outputSize(display: display, region: region, maxEdge: request.maxEdge)
        width = size.width
        height = size.height
        sourceWidth = size.width
        sourceHeight = size.height
        sourceFPS = ScreenCapturer.changesHang ? max(ScreenCapturer.fullRate, request.fps) : request.fps
        encoder = try H264Encoder(width: width, height: height, fps: request.fps, bitsPerSecond: request.kbps * 1000, high: request.high, hevc: request.hevc,
                                  maxQP: request.maxQP)
        shownProfile = Self.name(encoder)
        // The encoder's slow first frame (~220 ms) is paid on the video queue while ScreenCaptureKit starts, not
        // before it: the first real picture arrives on that same queue, so it is encoded right after, by a warm
        // encoder, and starting a session no longer costs the two one after the other.
        let e = encoder
        videoQueue.async { [self] in
            let t0 = hostMicros()
            e.warmUp(ptsMicros: t0)
            first.warmed = hostMicros() &- t0
        }
        wire(encoder)
    }

    /// Where a session's first picture spent its time, for the log (video queue, but for `out`): the capture's own steps
    /// say when macOS had started it, not when a picture came, nor how long the encoder kept that waiting.
    private struct FirstPicture { var asked: UInt64 = 0, warmed: UInt64 = 0, came: UInt64 = 0, said = false }
    private var first = FirstPicture()
    private func firstPictureOut(at now: UInt64) {
        guard !first.said, first.asked > 0, first.came > 0 else { return }
        first.said = true
        log("first picture: \((first.came &- first.asked) / 1000) ms after the screen was asked for, out of the encoder "
            + "\((now &- first.came) / 1000) ms later (its warm-up took \(first.warmed / 1000))")
    }

    private func wire(_ e: H264Encoder) {
        e.onFrame = { [weak self, weak e] frame in
            guard let self else { return }
            let gotKeyframe = self.dropLock.withLock { () -> Bool in
                self.newestWasDropped = false
                if frame.isKeyframe { self.keyframeDrops = 0 }
                return frame.isKeyframe
            }
            if gotKeyframe, let e {
                let now = hostMicros()
                self.videoQueue.async { self.restoreQP(e); self.firstPictureOut(at: now) }
            }
            guard self.gate.admit(frame, canSend: self.canSend()) else { return }
            self.onVideo?(frame)
        }
        e.onDrop = { [weak self, weak e] _, wasForcedKeyframe in
            guard let self else { return }
            let relax = self.dropLock.withLock { () -> Bool in
                self.newestWasDropped = true
                self.thrownAway += 1
                guard wasForcedKeyframe else { return false }
                self.keyframeDrops += 1
                return self.keyframeDrops >= Self.keyframeDropsBeforeRelax
            }
            if relax, let e { self.videoQueue.async { self.relaxQP(e) } }
        }
    }

    /// Video queue: lift the detail cap so the keyframe being retried can get through.
    private func relaxQP(_ e: H264Encoder) {
        guard e === encoder, request.maxQP != nil, !qpRelaxed else { return }
        qpRelaxed = true
        e.setMaxQP(nil)
        log("detail cap lifted until a keyframe gets through (rate control dropped \(Self.keyframeDropsBeforeRelax) in a row)")
    }

    /// Video queue: a keyframe got through, so put the detail cap back.
    private func restoreQP(_ e: H264Encoder) {
        guard e === encoder, qpRelaxed else { return }
        qpRelaxed = false
        e.setMaxQP(request.maxQP)
    }

    /// A new detail cap (nil: none) on the running encoder. No new encoder is needed, so no keyframe either.
    /// (Not waited for: this runs on the thread that brings the input as well, and a picture may be in the encoder.)
    /// `changed`: called if it is another one than now.
    func setMaxQP(_ qp: Int?, changed: @escaping () -> Void = {}) {
        videoQueue.async { [self] in
            guard request.maxQP != qp else { return }
            request.maxQP = qp
            qpRelaxed = false
            encoder.setMaxQP(qp)
            changed()
        }
    }

    /// More or fewer pictures a second: the same encoder and no keyframe. False (and nothing changed) if the stream won't.
    func setFPS(_ rate: Int) async -> Bool {
        let fixed = ScreenCapturer.changesHang
        let (w, h, was, asked) = videoQueue.sync { (sourceWidth, sourceHeight, sourceFPS, request.fps) }
        if fixed && rate > was { return false } // (fewer: the ones between are left out, see frameArrived)
        videoQueue.sync {
            request.fps = rate
            encoder.setFPS(rate)
            nextDue = 0
            if fixed { return }
            sourceFPS = rate
            if synthetic && !Self.pretendChangesHang {
                videoTimers.forEach { $0.cancel() }
                videoTimers = []
                startPattern()
                startRepeats()
            }
        }
        if fixed || synthetic { return true }
        do { try await capturer?.update(width: w, height: h, sourceRect: region, fps: rate); return true }
        catch {
            log("\(error.localizedDescription): the capture stays at \(was) fps")
            let enough = rate <= was
            videoQueue.sync {
                sourceFPS = was
                if !enough { request.fps = asked; encoder.setFPS(asked) }
            }
            return enough
        }
    }

    /// Changes the picture size while capture keeps running: a new encoder, the stream told its new size, and a
    /// keyframe to start from. Much lighter than stopping and starting (no gap in the sound, no display lookup).
    func resize(width w: Int, height h: Int, kbps: Int, region r: CGRect? = nil, windowID wid: UInt32? = nil, fps: Int? = nil,
                maxQP: Int?) async throws {
        let rate = fps ?? request.fps
        // Whether what the source gives now will do: no bigger, no more often, the same part of the screen.
        let (was, adapts) = videoQueue.sync { () -> ((Int, Int, Int), Bool) in
            ((sourceWidth, sourceHeight, sourceFPS), r == region && w <= sourceWidth && h <= sourceHeight && rate <= sourceFPS)
        }
        let fixed = ScreenCapturer.changesHang
        if fixed && !adapts { throw NoAnswer(what: "a change it can't make: it lost track of the capture", seconds: 0) }
        let fresh = try H264Encoder(width: w, height: h, fps: rate, bitsPerSecond: kbps * 1000, high: request.high, hevc: request.hevc, maxQP: maxQP)
        fresh.warmUp(ptsMicros: hostMicros())
        wire(fresh)
        var kept: CVPixelBuffer?
        videoQueue.sync {
            let old = encoder
            old.onFrame = nil
            old.onDrop = nil
            encoder = fresh
            width = w
            height = h
            if !fixed {
                sourceWas = r == region ? (sourceWidth, sourceHeight) : nil // (another part of the screen: not the same picture)
                sourceWidth = w; sourceHeight = h; sourceFPS = rate
            }
            nextDue = 0
            request.kbps = kbps
            linkKbps = kbps
            request.fps = rate
            request.maxQP = maxQP
            qpRelaxed = false
            coarseFirst = false
            dropLock.withLock { keyframeDrops = 0 }
            whereLock.withLock { shownRegion = r; shownWindow = r == nil ? nil : wid; shownProfile = Self.name(fresh) }
            gate.request()
            old.invalidate()
            if fixed {
                if let pb = lastPixelBuffer { encode(pb, pts: hostMicros()) } // the same pictures as before, encoded anew
                return
            }
            kept = lastPixelBuffer
            lastPixelBuffer = nil // the old size; a picture of the new size arrives in a moment
            if synthetic && !Self.pretendChangesHang {
                videoTimers.forEach { $0.cancel() }
                videoTimers = []
                startPattern()
                startRepeats()
            }
        }
        if fixed { return }
        do {
            if !synthetic { try await capturer?.update(width: w, height: h, sourceRect: r, fps: rate) }
            else if Self.pretendChangesHang { try await ScreenCapturer.change("a test") { try await Task.sleep(nanoseconds: 60_000_000_000) } }
        } catch {
            guard adapts, error is NoAnswer else { throw error }
            log("\(error.localizedDescription): going on with the capture there is")
            videoQueue.sync {
                (sourceWidth, sourceHeight, sourceFPS) = was
                sourceWas = nil
                // (A still screen sends no other: nothing to make a picture of until something on it changed.)
                if lastPixelBuffer == nil, let kept { lastPixelBuffer = kept; encode(kept, pts: hostMicros()) }
            }
        }
    }

    /// The window being followed moved without changing size: show the same-sized part of the display, elsewhere.
    /// False when the running stream didn't take it.
    func move(to r: CGRect) async -> Bool {
        let was = whereLock.withLock { () -> CGRect? in defer { shownRegion = r }; return shownRegion }
        if synthetic { return true }
        do { try await capturer?.update(width: width, height: height, sourceRect: r); return true }
        catch {
            log("could not follow the window: \(error.localizedDescription)")
            whereLock.withLock { shownRegion = was }
            return false
        }
    }

    /// How long the parts of start() took, for the log.
    private(set) var startSteps = ""

    func start() async throws {
        let t0 = Date()
        if request.audio {
            let pipeline = try AudioPipeline()
            pipeline.fit(video: request.kbps)
            pipeline.onPacket = { [weak self] pts, packet in self?.onAudio?(pts, packet) }
            audio = pipeline
        }
        if synthetic {
            videoQueue.sync { first.asked = hostMicros(); startPattern() }
            if request.audio { audioQueue.sync { startTone() } }
        } else {
            let cap = ScreenCapturer(videoQueue: videoQueue, audioQueue: audioQueue)
            cap.onVideo = { [weak self] pb, t in self?.frameArrived(pb, pts: micros(t) ?? hostMicros()) }
            cap.onAudio = { [weak self] sb in self?.audioArrived(sb) }
            cap.onStop = { [weak self] error in self?.onFailure?(error) }
            cap.log = log
            let t1 = Date(), asked = hostMicros()
            videoQueue.async { [self] in first.asked = asked }
            try await cap.start(displayID: display.id, width: width, height: height, fps: sourceFPS, audio: request.audio,
                                excluding: excluded, sourceRect: region, pointer: request.pointer)
            capturer = cap
            startSteps = "sound \(Int(t1.timeIntervalSince(t0) * 1000)), \(cap.startSteps)"
        }
        videoQueue.sync { startRepeats() }
    }

    func stop() async {
        gate.close()
        videoQueue.sync {
            videoTimers.forEach { $0.cancel() }
            videoTimers = []
            lastPixelBuffer = nil
        }
        audioQueue.sync { toneTimer?.cancel(); toneTimer = nil }
        await capturer?.stop()
        capturer = nil
        videoQueue.sync { encoder.invalidate() }
    }

    /// Ask for a keyframe now. A still screen sends no new pictures, so re-encode the last one rather than wait.
    func keyframe() {
        videoQueue.async { [self] in
            gate.request()
            if let pb = lastPixelBuffer { encode(pb, pts: hostMicros()) }
        }
    }

    func setBitrate(kbps: Int) {
        videoQueue.async { [self] in
            linkKbps = CaptureSizing.clampKbps(kbps)
            encoder.setBitRate(linkKbps * 1000)
        }
        audioQueue.async { [self] in audio?.fit(video: kbps) }
    }

    // MARK: video queue

    private func frameArrived(_ pb: CVPixelBuffer, pts: UInt64) {
        // Right after a size change a few pictures of the old size are still on their way: see sourceWas.
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        if w == sourceWidth && h == sourceHeight { sourceWas = nil }
        else { guard let was = sourceWas, w == was.width, h == was.height else { return } }
        let before = lastPixelBuffer
        lastPixelBuffer = pb
        lastNewPicture = hostMicros()
        let floor = before.flatMap { old in
            newPage.floor(at: lastNewPicture, pixels: width * height, kbps: linkKbps) { NewPage.changed(old, pb) }
        }
        if first.came == 0 { first.came = lastNewPicture }
        if let line = gaps.note(pts, asked: request.fps) { log(line) }
        // More pictures than asked for, from a source that can't be told: the ones between are left out (4 ms early is on time).
        // The last of a movement still goes, by startRepeats.
        if sourceFPS > request.fps {
            guard pts + 4_000 >= nextDue else { return }
            nextDue = max(nextDue, pts) + 1_000_000 / UInt64(request.fps)
        }
        noteCounts(lastNewPicture)
        encode(pb, pts: pts, floor: floor)
    }

    /// Video queue: every 20 s of a moving screen, one line when rate control threw away more than one picture in
    /// twenty. Without it host.log couldn't tell a screen that changed 20 times a second from one sent at 20.
    private func noteCounts(_ now: UInt64) {
        let line = dropLock.withLock { () -> String? in
            defer { newPictures += 1 }
            guard now &- countedFrom >= 20_000_000 else { return nil }
            defer { newPictures = 0; thrownAway = 0; countedFrom = now }
            guard countedFrom > 0, newPictures >= 100, thrownAway * 20 > newPictures else { return nil }
            return "the encoder threw away \(thrownAway) pictures while the screen gave \(newPictures) (\((now &- countedFrom) / 1_000_000) s)"
        }
        if let line { log(line) }
    }

    /// `floor`: the finest quantiser for this picture alone (NewPage), below the detail cap if there is one.
    private func encode(_ pb: CVPixelBuffer, pts: UInt64, floor: Int? = nil) {
        lastEncode = hostMicros()
        let key = gate.isAwaiting
        // (A whole picture is as rough as a new one, also of a screen that stood still for long: asked for by a phone back from
        // another app, or after a loss, the page being read stayed at 30 dB for 8 s and more. Sharpened too, 41 dB after 0.8 s.)
        if key { lastNewPicture = lastEncode }
        let floor = key ? NewPage.keyframeFloor(pixels: width * height, kbps: linkKbps) : floor
        if let floor, floor <= request.maxQP ?? H264Encoder.noQPCap {
            coarseFirst = encoder.setMinQP(floor) == noErr
        } else if coarseFirst, !dropLock.withLock({ newestWasDropped }) { // (dropped: its next try is as coarse)
            coarseFirst = false
            encoder.setMinQP(nil)
        }
        encoder.encode(pb, ptsMicros: videoClock.next(pts), forceKeyframe: key)
    }

    private func startRepeats() {
        let t = DispatchSource.makeTimerSource(queue: videoQueue)
        t.schedule(deadline: .now() + .milliseconds(40), repeating: .milliseconds(40), leeway: .milliseconds(5))
        t.setEventHandler { [weak self] in
            guard let self, let pb = self.lastPixelBuffer else { return }
            let now = hostMicros()
            let idle = now &- self.lastEncode
            let dropped = self.dropLock.withLock { self.newestWasDropped }
            // (At a picture a second, for nobody looking, nothing is sharpened either.)
            let sharpening = self.request.fps > 5 && now &- self.lastNewPicture < Self.sharpenForMicros
            if idle >= Self.repeatAfterMicros
                || (self.gate.isAwaiting && idle >= Self.keyframeRetryMicros)
                || (dropped && idle >= Self.dropRetryMicros)
                || (sharpening && idle >= Self.sharpenEveryMicros) {
                self.encode(pb, pts: now)
            }
        }
        t.resume()
        videoTimers.append(t)
    }

    private func startPattern() {
        let pattern = SyntheticVideoSource(width: sourceWidth, height: sourceHeight)
        let fps = sourceFPS
        let start = hostMicros()
        var lastIndex = -1
        let t = DispatchSource.makeTimerSource(queue: videoQueue)
        let interval = 1_000_000 / fps
        t.schedule(deadline: .now(), repeating: .microseconds(interval), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let now = hostMicros()
            // One frame a tick. Working the frame out from the clock alone lost one in eight: a tick a little early
            // lands on the last frame's number and the next one skips a number (52 fps of 60 in tests/e2e/
            // latency.bench.mjs, December 2026). After a stall (the Mac slept), jump ahead instead.
            let due = Int((now &- start) * UInt64(fps) / 1_000_000)
            let index = due - lastIndex > 2 ? due : lastIndex + 1
            if Self.pretendStill, lastIndex >= 0 { return }
            guard let pb = pattern.makeFrame(index: index) else { return }
            lastIndex = index
            self.frameArrived(pb, pts: now)
        }
        t.resume()
        videoTimers.append(t)
    }

    // MARK: audio queue

    /// New sound levels (any thread): what is sent. (The speakers are SoundTapper's.)
    func setLevels(_ new: AudioLevels) {
        audioQueue.async { [self] in
            levels = new
            audio?.gain.target = Float(new.stream)
        }
    }

    /// Whether the sound comes from the tap now (any thread).
    func setTapFed(_ on: Bool) { audioQueue.async { [self] in tapFed = on } }

    /// Sound from the tap: 48 kHz interleaved stereo. Audio queue.
    func fromTap(_ pcm: [Float], pts: UInt64) {
        guard tapFed else { return }
        audio?.feed(pcm, pts: pts)
    }

    private func audioArrived(_ sb: CMSampleBuffer) {
        // While the tap runs it is the sound (ScreenCaptureKit's copy would play twice).
        if tapFed { return }
        guard let pcm = ScreenCapturer.interleavedFloat32(from: sb) else { return }
        audio?.feed(pcm, pts: micros(CMSampleBufferGetPresentationTimeStamp(sb)) ?? hostMicros())
    }

    private func startTone() {
        let tone = ToneGenerator()
        let start = hostMicros()
        let rate = Double(OpusEncoder.sampleRate), per = OpusEncoder.framesPerPacket
        var produced = 0
        let t = DispatchSource.makeTimerSource(queue: audioQueue)
        t.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let due = Int(Double(hostMicros() &- start) * rate / 1_000_000)
            // After a long stall (the Mac slept), skip ahead instead of bursting seconds of tone at once.
            if due - produced > Int(rate) { produced = due - per }
            while produced + per <= due {
                self.audio?.feed(tone.next(frames: per), pts: start + UInt64(Double(produced) * 1_000_000 / rate))
                produced += per
            }
        }
        t.resume()
        toneTimer = t
    }
}

/// Sendable by construction: shared state sits behind `lock`, and `chain` is only used on the main thread.
public final class CaptureController: @unchecked Sendable {
    public let synthetic: Bool
    /// Encoded video ready to send (already gated: the first frame is always a keyframe). VideoToolbox's thread.
    public var onVideo: ((EncodedFrame) -> Void)?
    /// One 20 ms Opus packet and its timestamp. The audio queue.
    public var onAudio: ((UInt64, Data) -> Void)?
    /// A protocol event for the host (capture-started, capture-stopped, capture-error). Any thread.
    public var onEvent: (([String: Any]) -> Void)?
    /// Asked before each video frame goes out: false (the pipe to the host is backed up) drops it.
    public var canSendVideo: () -> Bool = { true }
    public var log: (String) -> Void = { _ in }

    private let videoQueue = DispatchQueue(label: "perch.video", qos: .userInteractive)
    private let audioQueue = DispatchQueue(label: "perch.audio", qos: .userInteractive)
    private let lock = NSLock()
    private var generation = 0
    private var current: CaptureSession?
    private var pendingKbps: Int?
    /// The sound levels the host last asked for (lock); every session gets them.
    private var levels = AudioLevels.normal
    public var audioLevels: AudioLevels { lock.withLock { levels } }

    /// The Mac's sound kept off its speakers (below 100%), for as long as capture is wanted (lock). Outlives the
    /// capture sessions inside one viewer session, so the speakers never play between one capture and the next.
    private var tapper: SoundTapper?

    /// New sound levels: "Mac speakers" and "sent to this device". Any thread.
    public func setAudioLevels(_ new: AudioLevels) {
        let (cur, wanted) = lock.withLock { () -> (CaptureSession?, Bool) in levels = new; return (current, lastRequest?.audio == true) }
        cur?.setLevels(new)
        lock.withLock { tapper }?.setSpeakers(new.speakers)
        if wanted { ensureTap() }
    }

    /// Starts the tap if the speakers are to be quieter than usual and there is no tap yet. Any thread.
    private func ensureTap() {
        guard !synthetic, SoundTap.available else { return }
        let start = lock.withLock { () -> AudioLevels? in
            guard tapper == nil, levels.quietSpeakers else { return nil }
            return levels
        }
        guard let levels = start else { return }
        let t = SoundTapper()
        t.log = { [weak self] in self?.log($0) }
        t.onPCM = { [weak self] pcm, pts in
            guard let self else { return }
            self.audioQueue.async { self.lock.withLock { self.current }?.fromTap(pcm, pts: pts) }
        }
        guard t.start(speakers: levels.speakers, stream: levels.stream) else { return }
        let cur = lock.withLock { () -> CaptureSession? in tapper = t; return current }
        cur?.setTapFed(true)
    }

    private func stopTap() {
        let t = lock.withLock { () -> SoundTapper? in defer { tapper = nil }; return tapper }
        t?.stop()
    }
    /// What the host last asked for, so capture can be restarted by itself when the system stops it.
    private var excludedWindows: [CGWindowID] = []
    private var lastRequest: CaptureRequest?
    private var startedAt = Date.distantPast
    private var restartsInARow = 0
    static let maxRestarts = 3
    /// Commands run one at a time, in order. Main thread only.
    private var chain: Task<Void, Never>?

    public init(synthetic: Bool) { self.synthetic = synthetic }

    /// Tests only: changes to a running made-up capture are never answered (and a hang seen before is forgotten).
    public static func pretendCaptureChangesHang(_ on: Bool) {
        CaptureSession.pretendChangesHang = on
        ScreenCapturer.changesHang = false
    }

    /// Tests only: the made-up screen stands still.
    public static func pretendStillScreen(_ on: Bool) { CaptureSession.pretendStill = on }

    /// The display being captured, if any (input coordinates map onto it).
    public var displayID: UInt32? { lock.withLock { current?.display.id } }
    /// When one window is being shown: the part of the screen in the picture, in global points. Input maps onto it.
    public var inputBounds: CGRect? {
        guard let s = lock.withLock({ current }), let r = s.region else { return nil }
        return r.offsetBy(dx: s.display.bounds.minX, dy: s.display.bounds.minY)
    }
    /// The window being shown, if any.
    public var windowID: UInt32? { lock.withLock { current }?.windowID }
    public var isCapturing: Bool { lock.withLock { current != nil } }

    /// Starts capture, or changes what is being captured. Main thread.
    public func capture(_ request: CaptureRequest) {
        let gen = nextGeneration()
        lock.withLock { pendingKbps = nil; lastRequest = request; restartsInARow = 0; pendingSize = nil }
        if request.window != nil { startFollowing() }
        enqueue { [self] in await start(request, generation: gen) }
    }

    // MARK: following one window

    private var followTimer: DispatchSourceTimer?
    /// A new size is only taken once it has been seen twice in a row, so dragging a window's edge doesn't rebuild
    /// the encoder several times a second.
    private var pendingSize: CGSize?

    /// A few times a second, see where the window being shown is now. Main thread.
    private func startFollowing() {
        guard followTimer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + .milliseconds(300), repeating: .milliseconds(300), leeway: .milliseconds(50))
        t.setEventHandler { [weak self] in self?.follow() }
        t.resume()
        followTimer = t
    }

    private func follow() {
        if lock.withLock({ lastRequest?.window }) == nil { // (three wake-ups a second for good, after the first window shown)
            followTimer?.cancel()
            followTimer = nil
            return
        }
        let state = lock.withLock { () -> (CaptureRequest, CaptureSession, Int)? in
            guard let r = lastRequest, let c = current, let wid = r.window, c.windowID == wid else { return nil }
            return (r, c, generation)
        }
        guard let (request, cur, gen) = state, let wid = request.window, let shown = cur.region else { return }
        // Closed, minimised, dragged to another display or almost off this one: start() sorts out what to show now.
        let again = { [self] in enqueue { [self] in await start(request, generation: gen) } }
        guard let w = Windows.find(wid, synthetic: synthetic),
              cur.display.bounds.contains(CGPoint(x: w.bounds.midX, y: w.bounds.midY)),
              let target = Windows.region(of: w.bounds, on: cur.display.bounds) else { return again() }
        if target == shown { pendingSize = nil; return }
        if target.size == shown.size {
            pendingSize = nil
            enqueue { [self] in
                guard isLatest(gen) else { return }
                if await !cur.move(to: target) { await start(request, generation: gen) }
            }
        } else if pendingSize == target.size {
            pendingSize = nil
            again()
        } else {
            pendingSize = target.size
        }
    }

    /// Stops capture. `notify` false is for when there is no host left to tell. Main thread.
    public func stop(reason: String, notify: Bool = true) {
        let gen = nextGeneration()
        lock.withLock { lastRequest = nil }
        enqueue { [self] in
            guard isLatest(gen) else { return }
            await teardown()
            stopTap() // the session is over: the Mac's speakers play as before
            if notify { onEvent?(["e": "capture-stopped", "reason": reason]) }
        }
    }

    public func keyframe() { lock.withLock { current }?.keyframe() }

    /// Leaves these windows out of the picture from now on (also for captures started later). `done` is called once
    /// the running capture, if any, has taken the change. Main thread.
    public func setExcludedWindows(_ ids: [CGWindowID], done: @escaping () -> Void = {}) {
        lock.withLock { excludedWindows = ids }
        enqueue { [self] in
            if let cur = lock.withLock({ current }), await !cur.setExcluded(ids) {
                // A new stream leaves them out from its start.
                let (request, gen) = lock.withLock { (lastRequest, generation) }
                if let request { await start(request, generation: gen, afresh: true) }
            }
            done()
        }
    }

    public func setBitrate(kbps: Int) {
        let s = lock.withLock { () -> CaptureSession? in pendingKbps = kbps; return current }
        s?.setBitrate(kbps: kbps)
    }

    /// A new detail cap on the running capture (51: none), with no new encoder and no keyframe.
    public func setMaxQP(_ qp: Int) {
        let cap: Int? = qp >= H264Encoder.noQPCap ? nil : qp
        lock.withLock { lastRequest?.maxQP = cap } // (a capture started again keeps it)
        guard let s = lock.withLock({ current }) else { return }
        s.setMaxQP(cap) { [log] in log("detail cap now \(cap.map { "QP \($0)" } ?? "off") (the link)") }
    }

    /// More or fewer pictures a second from the running capture, with no new encoder and no keyframe. Main thread.
    public func setFPS(_ fps: Int) {
        let rate = CaptureSizing.clampFps(fps)
        lock.withLock { lastRequest?.fps = rate }
        enqueue { [self] in
            guard let cur = lock.withLock({ current }), cur.request.fps != rate else { return }
            if await cur.setFPS(rate) {
                log("\(rate) fps from now")
                emitStarted(cur)
            } else {
                let (request, gen) = lock.withLock { (lastRequest, generation) }
                if let request { await start(request, generation: gen) }
            }
        }
    }

    /// Calls `done` (on any thread) once every command queued so far has finished. Main thread.
    public func whenSettled(_ done: @escaping () -> Void) {
        let pending = chain
        Task { await pending?.value; done() }
    }

    // MARK: internals

    private func enqueue(_ op: @escaping () async -> Void) {
        let previous = chain
        chain = Task { await previous?.value; await op() }
    }

    private var toldForgotten = false

    private func nextGeneration() -> Int { lock.withLock { generation += 1; return generation } }
    /// A command already followed by a newer one is skipped: only the newest capture setting matters.
    private func isLatest(_ gen: Int) -> Bool { lock.withLock { gen == generation } }

    /// `afresh`: a new stream even where the running one could be kept.
    private func start(_ asked: CaptureRequest, generation gen: Int, afresh: Bool = false) async {
        guard isLatest(gen) else { return }
        // What the link has called for since it was asked. (A window reshaped in mid-session went back to the first bitrate.)
        var request = asked
        lock.withLock {
            if let pendingKbps { request.kbps = pendingKbps }
            if let lastRequest { request.maxQP = lastRequest.maxQP }
        }
        guard var display = Displays.find(request.displayID, synthetic: synthetic) else {
            if !synthetic && Displays.lidClosed {
                onEvent?(["e": "capture-error", "code": "lid-closed",
                          "message": "The Mac's lid is closed and no other display is connected, so its screen is off."])
            } else {
                onEvent?(["e": "capture-error", "code": "capture-failed", "message": "This Mac has no display to capture."])
            }
            return
        }
        if let wanted = request.displayID, wanted != display.id {
            if request.only && request.window == nil {
                log("display \(wanted) is not connected; only guests are watching, who see no other")
                await teardown()
                onEvent?(["e": "display-gone", "display": Int(wanted)])
                return
            }
            log("display \(wanted) is not connected; capturing display \(display.id) instead")
        }
        // One window: the part of its display it covers right now. A window that is gone (closed, minimised, on
        // another desktop) means the whole display again, and the host is told.
        var region: CGRect?
        if let wid = request.window {
            if let w = Windows.find(wid, synthetic: synthetic) {
                let middle = CGPoint(x: w.bounds.midX, y: w.bounds.midY)
                if !display.bounds.contains(middle),
                   let other = Displays.list(synthetic: synthetic).first(where: { $0.bounds.contains(middle) }) { display = other }
                region = Windows.region(of: w.bounds, on: display.bounds)
            }
            if region == nil && request.only {
                log("window \(wid) is no longer on screen; a guest link is out, so nothing else is shown")
                await teardown()
                onEvent?(["e": "window-gone", "window": Int(wid)])
                return
            }
            if region == nil {
                lock.withLock { if lastRequest?.window == wid { lastRequest?.window = nil } }
                log("window \(wid) is no longer on screen; showing the whole display")
                onEvent?(["e": "window-gone", "window": Int(wid)])
            }
        }
        let size = CaptureSession.outputSize(display: display, region: region, maxEdge: request.maxEdge)
        // (Another resolution or scaling, or a display moved in the arrangement: a new stream, as if it were another display.)
        let same = lock.withLock { current }.map { $0.display.id == display.id && $0.display.bounds == display.bounds && $0.display.pixelWidth == display.pixelWidth } ?? false
        if !afresh, same, let cur = lock.withLock({ current }), cur.width == size.width, cur.height == size.height,
           cur.region == region, cur.request.fps == request.fps, cur.request.audio == request.audio, cur.request.high == request.high, cur.request.hevc == request.hevc,
           cur.request.pointer == request.pointer {
            // Same picture: keep the stream running, take the new bitrate (and detail cap), and send a keyframe so
            // whoever asked can start at once.
            cur.setBitrate(kbps: request.kbps)
            let cap = request.maxQP
            cur.setMaxQP(cap) { [log] in log("detail cap now \(cap.map { "QP \($0)" } ?? "off")") }
            cur.keyframe()
            emitStarted(cur)
            return
        }
        if !afresh, same, let cur = lock.withLock({ current }),
           cur.request.audio == request.audio, cur.request.high == request.high, cur.request.hevc == request.hevc,
           cur.request.pointer == request.pointer {
            // Same display, new size or frame rate (the viewer's window changed, or the link got faster or slower):
            // a new encoder on the running stream, so the sound carries on.
            do {
                try await cur.resize(width: size.width, height: size.height, kbps: request.kbps, region: region, windowID: request.window,
                                     fps: request.fps, maxQP: request.maxQP)
                catchUp(cur, request)
                log("capture changed to \(size.width)x\(size.height) at \(request.fps) fps, \(request.kbps) kbit/s\(Self.capNote(request))\(region == nil ? "" : ", one window")")
                emitStarted(cur)
                return
            } catch {
                log("could not resize capture (\(error.localizedDescription)); restarting it")
            }
        }
        if !synthetic && !CGPreflightScreenCaptureAccess() {
            await teardown()
            onEvent?(["e": "capture-error", "code": "no-screen-permission",
                      "message": "Perch needs Screen Recording permission to show this Mac's screen."])
            return
        }
        // How long each step of starting takes, for the log (a sign-in's first picture waits for all of them).
        var took: [String] = []
        var mark = Date()
        func step(_ name: String) { let now = Date(); took.append("\(name) \(Int(now.timeIntervalSince(mark) * 1000))"); mark = now }
        let began = mark
        await teardown()
        step("stop")
        // Speakers to be kept quiet: the tap first, so not a moment of the Mac's sound reaches them.
        if request.audio { ensureTap(); step("tap") }
        var session: CaptureSession?
        do {
            let s = try CaptureSession(request: request, display: display, region: region, windowID: request.window,
                                       synthetic: synthetic, videoQueue: videoQueue, audioQueue: audioQueue)
            session = s
            s.excluded = lock.withLock { excludedWindows }
            s.canSend = { [weak self] in self?.canSendVideo() ?? false }
            s.log = { [weak self] in self?.log($0) }
            s.onVideo = { [weak self] frame in self?.onVideo?(frame) }
            s.onAudio = { [weak self] pts, packet in self?.onAudio?(pts, packet) }
            s.onFailure = { [weak self, weak s] error in
                DispatchQueue.main.async { if let self, let s { self.failed(s, error) } }
            }
            step("encoder")
            try await s.start()
            step("stream")
            if !s.startSteps.isEmpty { took.append("(\(s.startSteps))") }
            let (kbps, sound, tapped) = lock.withLock { () -> (Int?, AudioLevels, Bool) in
                current = s; startedAt = Date(); return (pendingKbps, levels, tapper != nil)
            }
            s.setLevels(sound)
            s.setTapFed(tapped)
            if let kbps { s.setBitrate(kbps: kbps) }
            catchUp(s, request)
            log("capture started: display \(display.id) at \(s.width)x\(s.height), \(request.fps) fps, \(request.kbps) kbit/s\(Self.capNote(request)), audio \(request.audio) "
                + "(\(Int(Date().timeIntervalSince(began) * 1000)) ms: \(took.joined(separator: ", ")))")
            emitStarted(s)
        } catch {
            await session?.stop()
            log("capture failed to start: \(error)")
            onEvent?(["e": "capture-error", "code": Self.errorCode(error), "message": Self.message(error)])
        }
    }

    /// What the link called for while a change was on its way went to the encoder it replaced.
    private func catchUp(_ s: CaptureSession, _ request: CaptureRequest) {
        let (kbps, last) = lock.withLock { (pendingKbps, lastRequest) }
        if let kbps, kbps != request.kbps { s.setBitrate(kbps: kbps) }
        if let last, last.maxQP != request.maxQP { s.setMaxQP(last.maxQP) }
    }

    private func teardown() async {
        guard let s = lock.withLock({ () -> CaptureSession? in defer { current = nil }; return current }) else { return }
        await s.stop()
        // macOS lost track of Perch's captures (ScreenCapturer.changesHang): the host opens Perch again once nobody is connected.
        let tell = lock.withLock { () -> Bool in
            guard !synthetic, !toldForgotten, ScreenCapturer.changesHang else { return false }
            toldForgotten = true
            return true
        }
        if tell { onEvent?(["e": "capture-forgotten"]) }
    }

    /// ScreenCaptureKit ended the stream on its own (permission taken away, display unplugged...).
    private func failed(_ session: CaptureSession, _ error: Error) {
        enqueue { [self] in
            guard lock.withLock({ current === session }) else { return }
            log("capture stopped by the system: \(error)")
            await teardown()
            // Most often the display went to sleep (a locked Mac switches it off after a few seconds). The viewer
            // is still there, so wake it and carry on rather than leave them with an error; give up only if that
            // keeps failing, or the permission was taken away.
            let retry = lock.withLock { () -> (CaptureRequest, Int)? in
                guard let r = lastRequest, Self.errorCode(error) != "no-screen-permission" else { return nil }
                if Date().timeIntervalSince(startedAt) > 10 { restartsInARow = 0 }
                guard restartsInARow < Self.maxRestarts else { return nil }
                restartsInARow += 1
                return (r, generation)
            }
            if let (request, gen) = retry {
                log("restarting capture (attempt \(lock.withLock { restartsInARow }) of \(Self.maxRestarts))")
                try? await Task.sleep(nanoseconds: 300_000_000)
                await start(request, generation: gen)
                return
            }
            stopTap()
            onEvent?(["e": "capture-error", "code": Self.errorCode(error), "message": Self.message(error)])
            onEvent?(["e": "capture-stopped", "reason": "error"])
        }
    }

    private func emitStarted(_ s: CaptureSession) {
        var e: [String: Any] = ["e": "capture-started", "display": Int(s.display.id), "width": s.width, "height": s.height,
                                "fps": s.request.fps]
        if let w = s.windowID { e["window"] = Int(w) }
        if !s.request.pointer { e["pointer"] = false }
        e["profile"] = s.profileName
        onEvent?(e)
    }

    /// ", detail cap QP 30" for the log, or nothing without a cap.
    static func capNote(_ r: CaptureRequest) -> String { r.maxQP.map { ", detail cap QP \($0)" } ?? "" }

    static func errorCode(_ error: Error) -> String {
        let ns = error as NSError
        if ns.domain == SCStreamErrorDomain && ns.code == SCStreamError.Code.userDeclined.rawValue { return "no-screen-permission" }
        return "capture-failed"
    }

    static func message(_ error: Error) -> String {
        errorCode(error) == "no-screen-permission"
            ? "Perch needs Screen Recording permission to show this Mac's screen."
            : "Couldn't capture the screen: \((error as NSError).localizedDescription)"
    }
}
