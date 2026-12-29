// ScreenCaptureKit: one display's picture and the Mac's sound in a single stream.
//
// Spike findings this relies on (macOS 27):
//  * SCK only sends a pixel buffer when something on screen changed; a still screen can go seconds with nothing.
//    The capture session keeps the last buffer and re-encodes it itself (see CaptureController).
//  * Audio arrives as Float32, non-interleaved, 48 kHz stereo, 960 frames (20 ms) per buffer, silence included.
//  * Screen Recording permission belongs to the "responsible" process: Perch.app when launched normally, the
//    terminal when the binary is run from one.
//  * A display that has gone to sleep (often behind the lock screen) is missing from SCShareableContent's list until
//    it wakes, and waking takes a second or two. That is exactly the Mac someone connects to, so start() wakes the
//    display and waits for it instead of failing (seen on macOS 27: "display 1 is not available" every time the
//    locked Mac's display was off when capture began).
import Foundation
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import CoreGraphics
import AudioToolbox
import IOKit.pwr_mgt
import PerchCore

public final class ScreenCapturer: NSObject, SCStreamOutput, SCStreamDelegate {
    /// A new picture (complete frames only) and its capture time, on the video queue.
    public var onVideo: ((CVPixelBuffer, CMTime) -> Void)?
    /// A buffer of system audio, on the audio queue.
    public var onAudio: ((CMSampleBuffer) -> Void)?
    /// The stream ended by itself (permission revoked, display gone...).
    public var onStop: ((Error) -> Void)?
    public var log: (String) -> Void = { _ in }
    /// How long the parts of the last start() took, for the log.
    public private(set) var startSteps = ""

    private var stream: SCStream?
    private var config: SCStreamConfiguration?
    private var displayPointSize = CGSize.zero
    private var displayID: UInt32 = 0
    private let videoQueue: DispatchQueue
    private let audioQueue: DispatchQueue

    /// How long start() waits for a sleeping display to wake up and become capturable.
    public static let displayWakeTimeout: TimeInterval = 10

    /// How long macOS gets to answer (Answered.swift). A change takes 5 to 40 ms, a start 60 to 90, a stop less.
    static let changeLimit: TimeInterval = 1.5, startLimit: TimeInterval = 8, stopLimit: TimeInterval = 2
    /// macOS's capture service (replayd) has lost track of this process's streams, for as long as the process lives. When the
    /// disk is nearly full macOS asks its services to make room, and replayd then stops every stream ("stopped without
    /// giving a reason") and forgets whose they are (system log, 22 December 2026: every later request from Perch finds
    /// "stream=0x0"). A stream started after that gives pictures, but no change to it is ever answered, and a stop says there
    /// is no such stream (-3808) while macOS goes on capturing for nobody until it is restarted itself. Starting afresh for
    /// every change left 19 of those behind in one morning, a whole processor core's work. So once this is known: as few new streams
    /// as can be (CaptureSession.resize adapts the pictures of the one there is), and Perch opens again when nobody
    /// is connected (the host, on capture-forgotten), which macOS takes for a new program.
    private static let hungLock = NSLock()
    private static var hung = false
    static var changesHang: Bool {
        get { hungLock.withLock { hung } }
        set { hungLock.withLock { hung = newValue } }
    }
    /// Pictures a second asked of a stream that can't be changed later.
    static let fullRate = 60
    /// This stream ended by itself (videoQueue or the framework's own thread; hungLock).
    private var ended = false
    static func change(_ what: String, _ ask: @escaping () async throws -> Void) async throws {
        if changesHang { throw NoAnswer(what: "\(what), not asked: it hung before", seconds: 0) }
        do { try await answered(what, within: changeLimit, ask) } catch let e as NoAnswer { changesHang = true; throw e }
    }

    public init(videoQueue: DispatchQueue, audioQueue: DispatchQueue) {
        self.videoQueue = videoQueue
        self.audioQueue = audioQueue
        super.init()
        _ = Self.installStopHandler
    }

    /// ScreenCaptureKit's list of displays costs about 40 ms the first time in a process and 3 to 6 ms after that, even
    /// minutes later. Asked once at launch, the first viewer doesn't wait for it. Only with Screen Recording already
    /// allowed: asking without it would show macOS's permission prompt. Nil when not allowed or it failed.
    public static func prepare() async -> Int? {
        guard CGPreflightScreenCaptureAccess() else { return nil }
        let t0 = Date()
        guard (try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)) != nil else { return nil }
        return Int(Date().timeIntervalSince(t0) * 1000)
    }

    /// The whole display, minus any of the given windows (the privacy curtain) that exist.
    private static func filter(displayID: UInt32, excluding ids: [CGWindowID]) async throws -> SCContentFilter? {
        let content = try await answered("list of windows", within: startLimit) {
            try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        }
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else { return nil }
        let windows = content.windows.filter { ids.contains($0.windowID) }
        return windows.isEmpty ? SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
            : SCContentFilter(display: display, excludingWindows: windows)
    }

    /// Changes which windows are left out, on the running stream.
    public func setExcluded(_ ids: [CGWindowID]) async throws {
        guard let s = stream, let f = try await Self.filter(displayID: displayID, excluding: ids) else { return }
        try await Self.change("which windows are left out") { try await s.updateContentFilter(f) }
    }

    /// `sourceRect` (the display's own points, top-left origin) shows just that part of the display.
    public func start(displayID: UInt32, width: Int, height: Int, fps: Int, audio: Bool, excluding: [CGWindowID] = [],
                      sourceRect: CGRect? = nil, pointer: Bool = true) async throws {
        let t0 = Date()
        let display = try await capturableDisplay(displayID)
        self.displayID = displayID
        let plain = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let filter = excluding.isEmpty ? plain : (try await Self.filter(displayID: displayID, excluding: excluding)) ?? plain
        let t1 = Date()
        let c = SCStreamConfiguration()
        c.width = width
        c.height = height
        c.minimumFrameInterval = Self.leastGap(fps)
        // Video-range NV12 with BT.709, which is what the encoder signals and what browsers expect.
        c.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        c.colorMatrix = kCVImageBufferYCbCrMatrix_ITU_R_709_2
        c.colorSpaceName = CGColorSpace.sRGB
        c.showsCursor = pointer // (chosen here and not changed later: changing a running stream can hang, changesHang)
        c.queueDepth = 5
        // Capture at full Retina detail only when the output is bigger than the display's size in points.
        if let r = sourceRect { c.sourceRect = r }
        Self.setDetail(c, retina: CGFloat(width) > (sourceRect?.width ?? CGFloat(display.width)))
        c.capturesAudio = audio
        c.sampleRate = OpusEncoder.sampleRate
        c.channelCount = 2
        c.excludesCurrentProcessAudio = true

        let s = SCStream(filter: filter, configuration: c, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
        if audio { try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue) }
        // Started after all once given up on: nobody would ever stop it.
        do { try await answered("start", within: Self.startLimit, late: { try? await s.stopCapture() }) { try await s.startCapture() } }
        catch { if error is NoAnswer { Task.detached { try? await s.stopCapture() } }; throw error }
        stream = s
        config = c
        startSteps = "display \(Int(t1.timeIntervalSince(t0) * 1000))\(excluding.isEmpty ? "" : " less \(excluding.count) windows"), startCapture \(Int(Date().timeIntervalSince(t1) * 1000))"
        displayPointSize = CGSize(width: display.width, height: display.height)
    }

    /// Changes the picture size of the running stream (no restart: sound carries on, and the change takes a few
    /// frames). Buffers of the old size may still arrive for a moment; the caller skips those.
    public func update(width: Int, height: Int, sourceRect: CGRect? = nil, fps: Int? = nil) async throws {
        guard let s = stream, let c = config else { return }
        c.width = width
        c.height = height
        if let fps { c.minimumFrameInterval = Self.leastGap(fps) }
        let whole = CGRect(origin: .zero, size: displayPointSize)
        c.sourceRect = sourceRect ?? whole
        Self.setDetail(c, retina: CGFloat(width) > (sourceRect ?? whole).width)
        try await Self.change("new size or frame rate") { try await s.updateConfiguration(c) }
    }

    private static func leastGap(_ fps: Int) -> CMTime {
        CMTime(value: CMTimeValue(CaptureSizing.leastGapMicros(fps: fps)), timescale: 1_000_000)
    }

    /// Full Retina detail or the display's size in points. `captureResolution` is macOS 14+; on macOS 13 there is no
    /// such setting, so ScreenCaptureKit's own default applies and the picture is still scaled to width × height.
    private static func setDetail(_ c: SCStreamConfiguration, retina: Bool) {
        if #available(macOS 14.0, *) { c.captureResolution = retina ? .best : .nominal }
    }

    public func stop() async {
        guard let s = stream else { return }
        stream = nil
        do { try await answered("stop", within: Self.stopLimit) { try await s.stopCapture() } }
        catch {
            if error is NoAnswer { log("stopping the capture: \(error.localizedDescription)") }
            else if !Self.hungLock.withLock({ ended }), Self.isUnknownStream(error) {
                log("macOS doesn't know the capture it was asked to stop")
                Self.changesHang = true
            }
        }
    }

    /// The display as ScreenCaptureKit knows it. If it isn't listed (asleep), wake it the way a key press would and
    /// look again every quarter second, for up to `displayWakeTimeout`. Capture only ever starts for a signed-in
    /// viewer, who should see the screen (or the lock screen) rather than an error. The wake request is let go once
    /// the display is back; while a viewer is connected the session keeps the display on (see Power in the app).
    private func capturableDisplay(_ id: UInt32) async throws -> SCDisplay {
        let deadline = Date().addingTimeInterval(Self.displayWakeTimeout)
        var wake: IOPMAssertionID = 0
        var asked = false
        var tries = 0
        defer { if wake != 0 { IOPMAssertionRelease(wake) } }
        let started = Date()
        while true {
            let content = try await answered("list of displays", within: Self.startLimit) {
                try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            }
            if let d = content.displays.first(where: { $0.displayID == id }) {
                if asked { log("display \(id) became capturable after \(Int(Date().timeIntervalSince(started) * 1000)) ms") }
                return d
            }
            if Date() >= deadline {
                throw NSError(domain: "Perch", code: 1, userInfo: [NSLocalizedDescriptionKey:
                    "display \(id) is not available to capture (still asleep or gone after \(Int(Self.displayWakeTimeout)) s)"])
            }
            if !asked {
                asked = true
                log("display \(id) isn't capturable yet (asleep: \(CGDisplayIsAsleep(id) != 0)); waking it")
            }
            // Ask again about once a second, with a fresh request each time: one that lands while the display is
            // still on its way to sleep is swallowed (seen on a locked Mac: the display never woke in 6 s).
            tries += 1
            if tries % 4 == 1 {
                if wake != 0 { IOPMAssertionRelease(wake); wake = 0 }
                let r = IOPMAssertionDeclareUserActivity("Perch is showing this Mac's screen to a viewer" as CFString,
                                                         kIOPMUserActiveLocal, &wake)
                if r != kIOReturnSuccess { log("could not wake the display (IOReturn \(r))"); wake = 0 }
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    public func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sb.isValid else { return }
        switch type {
        case .screen:
            // Idle/blank/suspended buffers carry no new picture.
            guard Self.frameStatus(of: sb) ?? .complete == .complete, let pb = CMSampleBufferGetImageBuffer(sb) else { return }
            onVideo?(pb, CMSampleBufferGetPresentationTimeStamp(sb))
        case .audio:
            onAudio?(sb)
        default:
            break
        }
    }

    /// ScreenCaptureKit sometimes ends a stream without giving any error (nil), although its header promises one.
    /// Received as Swift's `Error`, that nil crashed Perch the moment the error was used (logged). Swift won't allow
    /// a second method with the same Objective-C name as the delegate requirement, so this one, which takes the
    /// error as optional, is installed under that name at runtime (`installStopHandler`), and ScreenCaptureKit calls
    /// it instead.
    @objc(perchStream:stoppedWithError:)
    func streamDidStop(_ stream: SCStream?, error: NSError?) {
        Self.hungLock.withLock { ended = true }
        if error == nil { Self.changesHang = true }
        onStop?(error ?? Self.stoppedWithoutReason)
    }

    /// "Attempted to stop a stream that is not running", which this one was.
    static func isUnknownStream(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain == SCStreamErrorDomain && e.code == -3808
    }

    private static let installStopHandler: Void = {
        let sel = NSSelectorFromString("stream:didStopWithError:")
        guard let m = class_getInstanceMethod(ScreenCapturer.self, #selector(streamDidStop(_:error:))) else { return }
        class_addMethod(ScreenCapturer.self, sel, method_getImplementation(m), method_getTypeEncoding(m))
    }()

    /// What a stream that stopped without saying why is reported as.
    public static let stoppedWithoutReason = NSError(domain: SCStreamErrorDomain, code: -1, userInfo: [
        NSLocalizedDescriptionKey: "The screen capture stopped without giving a reason."])

    static func frameStatus(of sb: CMSampleBuffer) -> SCFrameStatus? {
        guard let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = arr.first?[.status] as? Int else { return nil }
        return SCFrameStatus(rawValue: raw)
    }

    /// Copies an SCK audio buffer into interleaved Float32 (what the Opus encoder takes), with its frame count.
    public static func interleavedFloat32(from sb: CMSampleBuffer) -> [Float]? {
        guard let fd = CMSampleBufferGetFormatDescription(sb),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0, asbd.mBitsPerChannel == 32 else { return nil }
        let frames = CMSampleBufferGetNumSamples(sb)
        let ch = Int(asbd.mChannelsPerFrame)
        guard frames > 0, ch > 0 else { return nil }
        var needed = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: &needed, bufferListOut: nil,
                                                                bufferListSize: 0, blockBufferAllocator: nil,
                                                                blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: nil)
        guard needed > 0 else { return nil }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: needed, alignment: 16)
        defer { raw.deallocate() }
        let abl = raw.bindMemory(to: AudioBufferList.self, capacity: 1)
        var block: CMBlockBuffer?
        guard CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: nil, bufferListOut: abl,
                                                                      bufferListSize: needed, blockBufferAllocator: nil,
                                                                      blockBufferMemoryAllocator: nil,
                                                                      flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
                                                                      blockBufferOut: &block) == noErr else { return nil }
        let list = UnsafeMutableAudioBufferListPointer(abl)
        // Always produce stereo: mono is copied to both sides, extra channels are dropped.
        var out = [Float](repeating: 0, count: frames * 2)
        if asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0 {
            for c in 0..<2 {
                let src = min(c, list.count - 1)
                guard src >= 0, let p = list[src].mData?.assumingMemoryBound(to: Float.self) else { continue }
                let n = min(frames, Int(list[src].mDataByteSize) / 4)
                for i in 0..<n { out[i * 2 + c] = p[i] }
            }
        } else if let p = list[0].mData?.assumingMemoryBound(to: Float.self) {
            let n = min(frames, Int(list[0].mDataByteSize) / 4 / ch)
            for i in 0..<n {
                out[i * 2] = p[i * ch]
                out[i * 2 + 1] = p[i * ch + min(1, ch - 1)]
            }
        }
        return out
    }
}
