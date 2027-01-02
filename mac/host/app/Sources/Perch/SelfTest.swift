// `Perch --selftest`: in-process checks of the pieces that don't need a host, a screen or permissions. Prints one
// PASS/FAIL line per check and exits non-zero if any failed. (Command Line Tools have no XCTest, so this is the
// unit-test suite.) Nothing here posts input, prompts for anything or touches the network.
import Foundation
import CoreMedia
import CoreGraphics
import CoreVideo
import AppKit
import VideoToolbox
import PerchCore
import PerchMedia

enum SelfTest {
    private static var passed = 0
    private static var failed = 0

    private static func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
        if ok { passed += 1; print("PASS \(name)") } else { failed += 1; print("FAIL \(name)\(detail().isEmpty ? "" : ": " + detail())") }
    }

    static func run() -> Int32 {
        setvbuf(stdout, nil, _IOLBF, 0)
        flags()
        keymap()
        ipcFraming()
        annexBConversion()
        h264Encode()
        newPages()
        hevcEncode()
        keepReady()
        opus()
        micPlayer()
        inputPlanning()
        cgEvents()
        sizing()
        syntheticPattern()
        menuModel()
        captureStopWithoutError()
        captureUnanswered()
        print("selftest: \(passed) passed, \(failed) failed")
        return failed == 0 ? 0 : 1
    }

    // MARK: command-line flags

    private static func flags() {
        let v = Options.parse(["--version"]), stray = Options.parse(["-NSDocumentRevisionsDebugMode", "YES"])
        check("--version is known, and what isn't is ignored",
              v.showVersion && v.ignored.isEmpty && !stray.showVersion && stray.ignored.count == 2)
    }

    // MARK: a capture service that doesn't answer

    /// Runs `op` to its end from this (main) thread, which the capture controller's callbacks may need.
    private static func finish(_ seconds: TimeInterval, _ op: @escaping () async -> Void) -> Bool {
        let done = DispatchSemaphore(value: 0)
        Task.detached { await op(); done.signal() }
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if done.wait(timeout: .now()) == .success { return true }
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        return false
    }

    private static func captureUnanswered() {
        var value = 0, gaveUp = false, passedOn = false, late = false
        var waited: TimeInterval = 0
        let ended = finish(5) {
            value = (try? await answered("quick", within: 1) { 7 }) ?? 0
            do { try await answered("failing", within: 1) { throw CocoaError(.fileNoSuchFile) } } catch { passedOn = error is CocoaError }
            let t0 = Date()
            do { try await answered("slow", within: 0.2, late: { late = true }) { try await Task.sleep(nanoseconds: 500_000_000) } }
            catch { gaveUp = error is NoAnswer }
            waited = Date().timeIntervalSince(t0)
            try? await Task.sleep(nanoseconds: 600_000_000)
        }
        check("a request is waited for, but not for ever", ended && value == 7 && passedOn && gaveUp && waited < 0.45 && late,
              "value \(value), error passed on \(passedOn), gave up \(gaveUp) after \(waited) s, late answer told \(late)")

        // The whole way: a change that is never answered, then the stop at the end of the session, and the next session.
        CaptureController.pretendCaptureChangesHang(false) // (the test of a stop without a reason says macOS lost track)
        let c = CaptureController(synthetic: true)
        let lock = NSLock()
        var events: [String] = [], lines: [String] = []
        c.onEvent = { e in lock.withLock { events.append("\(e["e"] ?? "")\(e["fps"].map { " \($0)" } ?? "")") } }
        c.log = { l in lock.withLock { lines.append(l) } }
        func settled(_ s: TimeInterval) -> Bool {
            var ok = false
            c.whenSettled { lock.withLock { ok = true } }
            let end = Date().addingTimeInterval(s)
            while Date() < end, !lock.withLock({ ok }) { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
            return lock.withLock { ok }
        }
        var frames: [EncodedFrame] = []
        c.onVideo = { f in lock.withLock { frames.append(f) } }
        // How many new captures were started, and what the pictures of the last `secs` were.
        func started() -> Int { lock.withLock { lines.filter { $0.hasPrefix("capture started") }.count } }
        func pictures(_ secs: TimeInterval) -> (rate: Double, width: Int) {
            lock.withLock { frames = [] }
            c.keyframe()
            RunLoop.main.run(until: Date().addingTimeInterval(secs))
            let got = lock.withLock { frames }
            return (Double(got.count) / secs, got.first(where: \.isKeyframe).map(pictureWidth) ?? 0)
        }
        var r = CaptureRequest(maxEdge: 640, fps: 30, kbps: 1000, audio: false)
        c.capture(r)
        let first = settled(10)
        // Only another rate: the encoder goes on, and no keyframe is sent for it.
        RunLoop.main.run(until: Date().addingTimeInterval(0.3)) // (the capture's own first one)
        var keys: [Int] = [], went: [Double] = []
        for fps in [60, 15, 30] {
            lock.withLock { frames = [] }
            c.setFPS(fps)
            _ = settled(10)
            RunLoop.main.run(until: Date().addingTimeInterval(0.6))
            keys.append(lock.withLock { frames.filter(\.isKeyframe).count })
            lock.withLock { frames = [] }
            RunLoop.main.run(until: Date().addingTimeInterval(1))
            went.append(Double(lock.withLock { frames.count }))
        }
        check("another frame rate goes on with the same encoder, without a keyframe",
              keys == [0, 0, 0] && (went[0] > went[1] || went[0] < 22) && went[0] > 3 && went[1] > 3 && went[1] < 22 && went[2] > 3 && went[2] < 38 // (a build machine makes 26 of 60, or 16 of any)
                && lock.withLock { events.last } == "capture-started 30", "\(keys) keyframes, \(went) pictures a second, \(lock.withLock { events })")
        lock.withLock { events.removeLast(3) } // (what follows counts its own)
        // A screen that has stood still: one picture a second. Asked for a whole one, it is sharpened as after a change.
        CaptureController.pretendStillScreen(true)
        RunLoop.main.run(until: Date().addingTimeInterval(2))
        lock.withLock { frames = [] }
        RunLoop.main.run(until: Date().addingTimeInterval(1.5))
        let resting = lock.withLock { frames.count }, asked = pictures(1.5), keysThen = lock.withLock { frames.filter(\.isKeyframe).count }
        CaptureController.pretendStillScreen(false)
        check("a whole picture of a still screen is sharpened like a new one",
              resting <= 2 && asked.rate * 1.5 >= 6 && keysThen == 1, "\(resting) pictures in 1.5 s, \(asked.rate * 1.5) after it was asked for, \(keysThen) of them whole")
        CaptureController.pretendCaptureChangesHang(true)
        // The first change of all, a smaller picture: the wait for an answer (1.5 s) isn't a frozen screen.
        r.maxEdge = 320
        lock.withLock { frames = [] }
        c.capture(r)
        RunLoop.main.run(until: Date().addingTimeInterval(1.2))
        let meanwhile = lock.withLock { frames }
        check("the picture goes on, at its new size, while macOS leaves a change unanswered",
              meanwhile.count >= 12 && meanwhile.last(where: \.isKeyframe).map(pictureWidth) == 320,
              "\(meanwhile.count) pictures in 1.2 s, \(meanwhile.last(where: \.isKeyframe).map(pictureWidth) ?? 0) wide")
        _ = settled(10)
        r.maxEdge = 640
        // Fewer pictures than the capture gives: it goes on, and some are left out.
        r.fps = 10
        c.capture(r)
        let fewer = settled(10), at10 = pictures(1), afterFewer = started()
        // More than it gives: one new capture, at full rate, which every later change makes do with.
        r.fps = 60
        c.capture(r)
        let more = settled(10), at60 = pictures(1), afterMore = started()
        let t0 = Date()
        r.fps = 30
        r.maxEdge = 320
        c.capture(r)
        let small = settled(10), secondWait = Date().timeIntervalSince(t0), at30 = pictures(1)
        r.fps = 1
        c.capture(r)
        let rest = settled(10), at1 = pictures(2)
        r.fps = 60
        r.maxEdge = 640
        c.capture(r)
        let back = settled(10), atEnd = pictures(1), afterAll = started()
        c.stop(reason: "test")
        let stopped = settled(10) && !c.isCapturing
        CaptureController.pretendCaptureChangesHang(false)
        let got = lock.withLock { events }
        check("changes that are never answered: a fresh capture only for more than there is, and the stop still comes",
              first && fewer && more && small && rest && back && stopped && secondWait < 1.4
              && afterFewer == 1 && afterMore == 2 && afterAll == 2
              && got == ["capture-started 30", "capture-started 30", "capture-started 10", "capture-started 60", "capture-started 30", "capture-started 1", "capture-started 60", "capture-stopped"],
              "captures \(afterFewer), \(afterMore), \(afterAll); \(got), second change \(secondWait) s, \(lock.withLock { lines })")
        // (Loosely: a busy Mac gives fewer. The better of the two at 60: one of GitHub's gave 19 for both 60 and 30, then 33.)
        // (One that can't make 30 of the small picture, 21 on one of GitHub's, says nothing by its 60 being fewer, 17 and 18:
        // there it only has to be past what 10 allows.)
        let most = max(at60.rate, atEnd.rate)
        check("a capture that can't be changed gives the size and rate asked for all the same",
              at10.rate <= 14 && at30.rate <= 36 && (most > at30.rate || (at30.rate < 25 && most > 14)) && at1.rate <= 4
              && at10.width == 640 && at60.width == 640 && at30.width == 320 && at1.width == 320 && atEnd.width == 640,
              "10: \(at10), 60: \(at60), 30 small: \(at30), 1: \(at1), 60 again: \(atEnd)")
        // One window, reshaped after the link got slower: the bitrate is the link's, not the first one. Then only guests are
        // left and it is gone: nothing at all, not the whole screen.
        var one = CaptureRequest(maxEdge: 640, fps: 30, kbps: 6000, audio: false, window: 7)
        c.capture(one)
        _ = settled(10)
        c.setBitrate(kbps: 2000)
        if let w = Windows.find(7, synthetic: true) { _ = Windows.fit(w, aspect: 2.2, in: Windows.usableArea(displayID: 1, synthetic: true), synthetic: true) }
        RunLoop.main.run(until: Date().addingTimeInterval(1.2))
        _ = settled(10)
        let reshaped = lock.withLock { lines.last { $0.hasPrefix("capture changed") } } ?? "no change"
        check("one window reshaped keeps the link's bitrate", reshaped.contains("2000 kbit/s"), reshaped)
        one.window = 99
        one.only = true
        c.capture(one)
        _ = settled(10)
        lock.withLock { frames = [] }
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        check("guests left with one window see nothing once it is gone",
              !c.isCapturing && lock.withLock { events.last == "window-gone" && frames.isEmpty }, "\(lock.withLock { events.suffix(3) })")
        one.window = nil
        one.displayID = 77
        c.capture(one)
        _ = settled(10)
        check("... nor another display than theirs", !c.isCapturing && lock.withLock { events.last } == "display-gone", "\(lock.withLock { events.suffix(3) })")
        c.stop(reason: "test")
        _ = settled(10)
    }

    /// The width a decoder reads from a keyframe's parameter sets.
    private static func pictureWidth(_ f: EncodedFrame) -> Int {
        var sets: [[UInt8]] = [], unit: [UInt8] = []
        let bytes = [UInt8](f.annexB)
        var i = 0
        func end() { if let t = unit.first, t & 0x1f == 7 || t & 0x1f == 8 { sets.append(unit) }; unit = [] }
        while i < bytes.count {
            if i + 3 < bytes.count, bytes[i] == 0, bytes[i + 1] == 0, bytes[i + 2] == 0, bytes[i + 3] == 1 { end(); i += 4 } else { unit.append(bytes[i]); i += 1 }
        }
        end()
        guard sets.count >= 2 else { return 0 }
        var fd: CMFormatDescription?
        sets[0].withUnsafeBufferPointer { a in sets[1].withUnsafeBufferPointer { b in
            _ = CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: 2,
                parameterSetPointers: [a.baseAddress!, b.baseAddress!], parameterSetSizes: [a.count, b.count], nalUnitHeaderLength: 4, formatDescriptionOut: &fd)
        } }
        return fd.map { Int(CMVideoFormatDescriptionGetDimensions($0).width) } ?? 0
    }

    // MARK: key map

    private static func keymap() {
        let missing = KeyMap.required.filter { KeyMap.keyCode(for: $0) == nil }
        check("keymap covers all \(KeyMap.required.count) required codes", missing.isEmpty, "missing \(missing)")
        let spots: [String: UInt16] = [
            "KeyA": 0, "KeyS": 1, "KeyZ": 6, "KeyQ": 12, "KeyM": 46, "Digit1": 18, "Digit0": 29, "Minus": 27, "Equal": 24,
            "BracketLeft": 33, "Backslash": 42, "Semicolon": 41, "Quote": 39, "Backquote": 50, "Comma": 43, "Slash": 44,
            "Enter": 36, "NumpadEnter": 76, "Tab": 48, "Space": 49, "Backspace": 51, "Delete": 117, "Escape": 53,
            "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126, "Home": 115, "End": 119,
            "PageUp": 116, "PageDown": 121, "F1": 122, "F5": 96, "F12": 111, "F13": 105, "F19": 80, "F20": 90,
            "Numpad0": 82, "Numpad9": 92, "NumpadAdd": 69, "NumpadDecimal": 65, "ShiftLeft": 56, "ShiftRight": 60,
            "ControlLeft": 59, "ControlRight": 62, "AltLeft": 58, "AltRight": 61, "MetaLeft": 55, "MetaRight": 54,
            "CapsLock": 57,
        ]
        let wrong = spots.filter { KeyMap.keyCode(for: $0.key) != $0.value }.map { "\($0.key)=\(KeyMap.keyCode(for: $0.key).map(String.init) ?? "nil") want \($0.value)" }
        check("keymap spot values (\(spots.count))", wrong.isEmpty, wrong.joined(separator: ", "))
        // Distinct keys must not share a key code (a few names are deliberate aliases).
        let aliases: Set<String> = ["Help", "OSLeft", "OSRight", "PrintScreen", "ScrollLock", "Pause"]
        var seen: [UInt16: String] = [:]
        var clashes: [String] = []
        for (name, code) in KeyMap.codes.sorted(by: { $0.key < $1.key }) where !aliases.contains(name) {
            if let other = seen[code] { clashes.append("\(other)/\(name)=\(code)") } else { seen[code] = name }
        }
        check("keymap has no accidental duplicates", clashes.isEmpty, clashes.joined(separator: ", "))
        check("keymap modifier kinds", KeyMap.modifier(for: 56) == .shift && KeyMap.modifier(for: 54) == .command
              && KeyMap.modifier(for: 61) == .option && KeyMap.modifier(for: 62) == .control && KeyMap.modifier(for: 0) == nil)
    }

    // MARK: capture

    /// ScreenCaptureKit can end a stream with a nil error. That used to crash Perch (0.4.2, logging the error); now
    /// it must arrive as a stand-in error, through the same Objective-C message ScreenCaptureKit sends.
    private static func captureStopWithoutError() {
        let cap = ScreenCapturer(videoQueue: DispatchQueue(label: "selftest.v"), audioQueue: DispatchQueue(label: "selftest.a"))
        var got: Error?
        var text = ""
        // Logged straight away, as CaptureController.failed does: with 0.4.2's handler this line crashed.
        cap.onStop = { got = $0; text = "capture stopped by the system: \($0)" }
        let sel = NSSelectorFromString("stream:didStopWithError:")
        check("capture: answers the stream-stopped message", cap.responds(to: sel))
        _ = cap.perform(sel, with: nil, with: nil)
        check("capture: a stop with no error arrives as a stand-in and can be logged",
              (got as NSError?)?.code == -1 && text.contains("without giving a reason"), text)
        let real = NSError(domain: "test", code: 7)
        _ = cap.perform(sel, with: nil, with: real)
        check("capture: a stop with an error passes it on", (got as NSError?)?.code == 7)
    }

    // MARK: IPC

    private static func ipcFraming() {
        var rng = SystemRandomNumberGenerator()
        let types: [FrameType] = [.hello, .video, .audio, .event, .command, .input, .mic]
        var sent: [(UInt8, Data)] = []
        var stream = Data()
        for i in 0..<200 {
            let t = types[i % types.count]
            let n = i == 7 ? 0 : Int.random(in: 0..<3000, using: &rng)
            let payload = Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &rng) })
            sent.append((t.rawValue, payload))
            stream.append(IPC.frame(t, payload))
        }
        var parser = FrameParser()
        var got: [(UInt8, Data)] = []
        var off = 0
        do {
            while off < stream.count {
                let n = min(Int.random(in: 1...700, using: &rng), stream.count - off)
                got += try parser.push(stream.subdata(in: off..<(off + n))).map { ($0.type, $0.payload) }
                off += n
            }
        } catch {
            check("ipc framing round trip", false, "\(error)")
            return
        }
        let same = got.count == sent.count && zip(got, sent).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        check("ipc framing round trip (200 frames, random chunks)", same && parser.buffered == 0, "got \(got.count) frames")

        let f = IPC.frame(.event, Data("{}".utf8))
        check("ipc frame header is u32 BE length of type+payload", [UInt8](f.prefix(5)) == [0, 0, 0, 3, 0x04])
        var tooBig = FrameParser(maxFrame: 100)
        var threw = false
        do { _ = try tooBig.push(Data([0, 0, 0, 200, 0x10])) } catch { threw = true }
        check("ipc parser rejects oversized frames", threw)
        var zero = FrameParser()
        threw = false
        do { _ = try zero.push(Data([0, 0, 0, 0])) } catch { threw = true }
        check("ipc parser rejects a zero-length frame", threw)
        var partial = FrameParser()
        let half = (try? partial.push(f.prefix(4))) ?? []
        let rest = (try? partial.push(f.dropFirst(4))) ?? []
        check("ipc parser waits for the rest of a frame", half.isEmpty && rest.count == 1)

        let v = IPC.videoPayload(keyframe: true, ptsMicros: 0x0102_0304_0506_0708, annexB: Data([0, 0, 0, 1, 0x65]))
        check("video payload: flags, u64 BE pts, Annex-B", [UInt8](v) == [1, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 1, 0x65])
        let a = IPC.audioPayload(ptsMicros: 20_000, packet: Data([0xfc, 1]))
        check("audio payload: u64 BE pts, packet", [UInt8](a) == [0, 0, 0, 0, 0, 0, 0x4e, 0x20, 0xfc, 1])
        let obj = IPC.parseObject(IPC.json(["e": "x", "n": 3, "url": "http://a/b"]))
        check("ipc json round trip (slashes unescaped)", JSONValue.string(obj?["e"]) == "x" && JSONValue.int(obj?["n"]) == 3
              && String(decoding: IPC.json(["u": "a/b"]), as: UTF8.self) == "{\"u\":\"a/b\"}")
        check("json booleans are not numbers", JSONValue.number(true as NSNumber) == nil && JSONValue.bool(true as NSNumber) == true
              && JSONValue.bool(1 as NSNumber) == nil)
    }

    // MARK: Annex-B

    private static func annexBConversion() {
        let sps = Data([0x67, 0x42, 0xc0, 0x1f, 0xaa]), pps = Data([0x68, 0xce, 0x3c, 0x80])
        // AVCC with 4-byte lengths: an AUD (dropped), an in-band SPS (dropped on keyframes), an IDR slice.
        var avcc = Data()
        for nal in [Data([0x09, 0xf0]), sps, Data([0x65, 1, 2, 3])] { avcc.appendBigEndian(UInt32(nal.count)); avcc.append(nal) }
        let key = AnnexB.fromAVCC(avcc, parameterSets: [sps, pps], nalLengthSize: 4, isKeyframe: true, ptsMicros: 1)
        check("annexb keyframe = SPS, PPS, IDR with start codes", key.nalTypes == [7, 8, 5]
              && key.annexB == Data([0, 0, 0, 1]) + sps + Data([0, 0, 0, 1]) + pps + Data([0, 0, 0, 1, 0x65, 1, 2, 3]))
        var avcc2 = Data()
        for nal in [Data([0x41, 9, 9]), Data([0x06, 5])] { avcc2.appendBigEndian(UInt16(nal.count)); avcc2.append(nal) }
        let p = AnnexB.fromAVCC(avcc2, parameterSets: [], nalLengthSize: 2, isKeyframe: false, ptsMicros: 2)
        check("annexb delta frame, 2-byte lengths", p.nalTypes == [1, 6] && AnnexB.split(p.annexB) == [Data([0x41, 9, 9]), Data([0x06, 5])])
        let truncated = AnnexB.fromAVCC(Data([0, 0, 0, 9, 0x65]), parameterSets: [], nalLengthSize: 4, isKeyframe: false, ptsMicros: 3)
        check("annexb stops at a truncated NAL unit", truncated.annexB.isEmpty)
    }

    /// HEVC over the relay: VPS, SPS, PPS and IDR in Annex B, or High where this Mac has no low-latency HEVC encoder (CI's).
    private static func hevcEncode() {
        let vps = Data([0x40, 1, 7]), sps = Data([0x42, 1, 8]), pps = Data([0x44, 1, 9])
        var avcc = Data()
        for nal in [Data([0x46, 1, 0x10]), sps, Data([0x26, 1, 5])] { avcc.appendBigEndian(UInt32(nal.count)); avcc.append(nal) }
        let made = AnnexB.fromAVCC(avcc, parameterSets: [vps, sps, pps], nalLengthSize: 4, isKeyframe: true, ptsMicros: 1, hevc: true)
        check("hevc annexb keyframe = VPS, SPS, PPS, IDR", made.nalTypes == [32, 33, 34, 19]
              && AnnexB.split(made.annexB) == [vps, sps, pps, Data([0x26, 1, 5])])
        guard let enc = try? H264Encoder(width: 640, height: 360, fps: 30, bitsPerSecond: 1_000_000, hevc: true) else { check("hevc or a stand-in", false); return }
        guard enc.hevc else {
            check("no low-latency HEVC here: High instead", enc.profile?.contains("High") == true, enc.profile ?? "none")
            return
        }
        let lock = NSLock()
        var out: [EncodedFrame] = []
        enc.onFrame = { f in lock.withLock { out.append(f) } }
        enc.warmUp(ptsMicros: 1)
        let src = SyntheticVideoSource(width: 640, height: 360)
        for i in 0..<8 { if let pb = src.makeFrame(index: i) { enc.encode(pb, ptsMicros: UInt64(100_000 + i * 33_333), forceKeyframe: i == 0 || i == 5) }; usleep(5000) }
        enc.flush()
        enc.invalidate()
        let keys = out.filter(\.isKeyframe)
        check("hevc keyframes carry VPS, SPS, PPS; the others none", keys.count == 2 && keys.allSatisfy { Array($0.nalTypes.prefix(3)) == [32, 33, 34] && $0.nalTypes.contains { $0 == 19 || $0 == 20 } }
              && out.filter { !$0.isKeyframe }.allSatisfy { f in !f.nalTypes.contains { (32...34).contains($0) } }, "\(out.map(\.nalTypes))")
    }

    private static func h264Encode() {
        let w = 640, h = 360
        let enc: H264Encoder
        do { enc = try H264Encoder(width: w, height: h, fps: 30, bitsPerSecond: 2_000_000) } catch {
            check("h264 encoder created", false, "\(error)")
            return
        }
        check("h264 encoder uses Constrained Baseline", enc.profile == (kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel as String), enc.profile ?? "none")
        let high = try? H264Encoder(width: w, height: h, fps: 30, bitsPerSecond: 2_000_000, high: true)
        check("h264 encoder makes Constrained High when asked", high?.profile == (kVTProfileLevel_H264_ConstrainedHigh_AutoLevel as String),
              high?.profile ?? "none")
        high?.invalidate()
        // What the app does a second after launch. (How long it takes says little here: CI's virtual Macs have no
        // hardware encoder, and their software one took 772 ms.)
        let prep = H264Encoder.prepareHardware()
        check("h264 encoder can be prepared at launch", prep != nil, prep.map { "\($0) ms" } ?? "no encoder")
        let lock = NSLock()
        var frames: [EncodedFrame] = []
        enc.onFrame = { f in lock.withLock { frames.append(f) } }
        let t0 = Date()
        enc.warmUp(ptsMicros: 1)
        let warmMs = Date().timeIntervalSince(t0) * 1000
        check("h264 warm-up output is discarded", lock.withLock { frames.isEmpty })
        let src = SyntheticVideoSource(width: w, height: h)
        for i in 0..<12 {
            guard let pb = src.makeFrame(index: i) else { check("synthetic frame", false); return }
            enc.encode(pb, ptsMicros: UInt64(100_000 + i * 33_333), forceKeyframe: i == 0 || i == 6)
            usleep(5000)
        }
        enc.flush()
        let out = lock.withLock { frames }
        enc.invalidate()
        guard let first = out.first else { check("h264 produced frames", false); return }
        print("     (warm-up \(Int(warmMs)) ms, \(out.count) frames, first \(first.annexB.count) bytes)")
        check("h264 first frame is a keyframe: SPS, PPS, then IDR", first.isKeyframe && Array(first.nalTypes.prefix(3)) == [7, 8, 5], "\(first.nalTypes)")
        let units = AnnexB.split(first.annexB)
        let spsOK = units.first.map { $0.count >= 4 && $0[$0.startIndex + 1] == 66 && ($0[$0.startIndex + 2] & 0x40) != 0 } ?? false
        check("h264 SPS says Constrained Baseline (profile_idc 66, constraint_set1)", spsOK,
              units.first.map { [UInt8]($0.prefix(4)).map { String(format: "%02x", $0) }.joined() } ?? "no SPS")
        check("h264 Annex-B splits back into the reported NAL units", units.map { $0.first! & 0x1f } == first.nalTypes)
        let keyIdx = out.enumerated().filter { $0.element.isKeyframe }.map(\.offset)
        let forced = out.first { $0.ptsMicros == UInt64(100_000 + 6 * 33_333) }
        check("h264 forced keyframe honoured", forced?.isKeyframe == true && forced.map { Array($0.nalTypes.prefix(2)) == [7, 8] } == true, "keyframes at \(keyIdx)")
        let deltas = out.filter { !$0.isKeyframe }
        check("h264 delta frames carry no SPS/PPS", !deltas.isEmpty && deltas.allSatisfy { !$0.nalTypes.contains(7) && !$0.nalTypes.contains(8) && $0.nalTypes.contains(1) })
        check("h264 pts preserved and increasing", zip(out, out.dropFirst()).allSatisfy { $0.ptsMicros < $1.ptsMicros })
    }

    /// A page that is wholly new on a slow link: coarser first (NewPage.swift), and the encoder's own choice again after it.
    private static func newPages() {
        let px = 1920 * 1080
        var p = NewPage(), asked = 0
        let ask = { (at: UInt64, kbps: Int, share: Double) -> Int? in p.floor(at: at * 1000, pixels: px, kbps: kbps) { asked += 1; return share } }
        check("new page: left alone on a fast link, without looking at it", ask(1000, 40_000, 1) == nil && asked == 0)
        check("new page: a small change is left alone", ask(1100, 3000, 0.1) == nil && asked == 1)
        check("new page: coarser on a slow link, less so on a better one", ask(2000, 3000, 0.65) == 36 && ask(3000, 6000, 0.65) == 32)
        check("new page: also when it came blank first", ask(3100, 6000, 0.65) == 32)
        let on = (1...10).map { ask(4000 + UInt64($0) * 33, 3000, 0.9) }
        check("new page: something that goes on moving is left to the encoder", on.prefix(3).allSatisfy { $0 != nil } && on.dropFirst(3).allSatisfy { $0 == nil }, "\(on)")

        check("keyframe: coarser first unless the link is fast", NewPage.keyframeFloor(pixels: 1280 * 720, kbps: 6000) == 36
              && NewPage.keyframeFloor(pixels: 1280 * 720, kbps: 40_000) == nil)

        // Its warm-up left on a poor link's budget, the encoder threw the next 31 pictures away: a first picture after 4 s.
        if let poor = try? H264Encoder(width: 1280, height: 720, fps: 60, bitsPerSecond: 255_000), let pb = SyntheticVideoSource(width: 1280, height: 720).makeFrame(index: 0) {
            let lock = NSLock()
            var out: [Bool] = []
            poor.onFrame = { f in lock.withLock { out.append(f.isKeyframe) } }
            poor.onDrop = { _, _ in lock.withLock { out.append(false) } }
            poor.warmUp(ptsMicros: 1)
            poor.encode(pb, ptsMicros: 100_000, forceKeyframe: true)
            poor.flush()
            poor.invalidate()
            check("a poor link's first picture isn't thrown away", out == [true] || !poor.lowLatency, "\(out)")
        }

        let w = 1280, h = 720
        guard let enc = try? H264Encoder(width: w, height: h, fps: 30, bitsPerSecond: 3_000_000, high: true) else { check("new page: encoder", false); return }
        defer { enc.invalidate() }
        // Fine stripes and grain, another set for each page: big when left to the encoder.
        func page(_ n: UInt32) -> CVPixelBuffer? {
            guard let pb = SyntheticVideoSource(width: w, height: h).makeFrame(index: 0), CVPixelBufferLockBaseAddress(pb, []) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(pb, []) }
            let y = CVPixelBufferGetBaseAddressOfPlane(pb, 0)!.assumingMemoryBound(to: UInt8.self), row = CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
            var r: UInt32 = 0x9e37_79b9 &* n | 1
            for j in 0..<h { for i in 0..<w { if i % 3 == 0 { r ^= r << 13; r ^= r >> 17; r ^= r << 5 }; y[j * row + i] = UInt8(120 + (r >> 24) / 4) } }
            return pb
        }
        guard let a = page(1), let b = page(2), let c = page(3) else { check("new page: pictures", false); return }
        check("new page: the same picture isn't new, another one is", NewPage.changed(a, a) == 0 && NewPage.changed(a, b) > 0.9)
        let lock = NSLock()
        var sizes: [Int] = []
        enc.onFrame = { f in lock.withLock { sizes.append(f.annexB.count) } }
        var at: UInt64 = 1_000_000
        func size(_ pb: CVPixelBuffer) -> Int { // what this page's picture came to; then two seconds of the same, so nothing is owed
            let had = lock.withLock { sizes.count }
            enc.encode(pb, ptsMicros: at, forceKeyframe: at == 1_000_000)
            enc.flush()
            let n = lock.withLock { sizes.count > had ? sizes[had] : 0 }
            enc.setMinQP(nil)
            for _ in 0..<16 { at += 120_000; enc.encode(pb, ptsMicros: at, forceKeyframe: false); enc.flush() }
            at += 120_000
            return n
        }
        _ = size(a)
        let free = size(b)
        let took = enc.setMinQP(36)
        let coarse = size(c)
        // (CI's Macs have no hardware encoder; what theirs does with the limit isn't what is tested here.)
        if enc.lowLatency && took == noErr { check("new page: the limit makes its picture smaller", coarse > 0 && coarse * 10 < free * 7, "\(free) -> \(coarse) bytes") }
        else { print("     (no quantiser limit here: status \(took))") }
    }

    // MARK: Opus

    private static func keepReady() {
        let lock = NSLock()
        var touches = 0, idle = true
        let k = KeepReady(every: 0.05, wanted: { lock.withLock { idle } }, touch: { lock.withLock { touches += 1 } })
        k.start()
        Thread.sleep(forTimeInterval: 0.6)
        let quiet = lock.withLock { () -> Int in idle = false; return touches }
        Thread.sleep(forTimeInterval: 0.3)
        let busy = lock.withLock { () -> Int in idle = true; return touches - quiet }
        k.stop()
        let atStop = lock.withLock { touches }
        Thread.sleep(forTimeInterval: 0.2)
        let after = lock.withLock { touches } - atStop
        check("the encoders are kept ready while nobody is connected, and left alone otherwise",
              quiet >= 2 && busy <= 1 && after == 0, "\(quiet) idle, \(busy) in use, \(after) once stopped")
    }

    /// The viewer's microphone: packets in order are decoded and counted, late and repeated ones are dropped, and a
    /// dry run (every test) never opens a sound output.
    private static func micPlayer() {
        guard let enc = try? OpusEncoder() else { check("mic: encoder for the test", false); return }
        let tone = ToneGenerator(frequency: 440, amplitude: 0.2)
        var packets: [Data] = []
        for _ in 0..<50 { packets += enc.encode(tone.next(frames: 960)) }
        func frame(_ seq: UInt16, _ packet: Data) -> Data { Data([UInt8(seq >> 8), UInt8(seq & 0xff)]) + packet }
        let player = MicPlayer(dryRun: true)
        player.push(frame(1, packets[0]))
        check("mic: nothing is taken before it is switched on", player.current.packets == 0)
        do { try player.start(deviceUID: "no-such-output") } catch { check("mic: a dry run starts without any output", false, "\(error)"); return }
        // Sequence numbers that wrap round, as they do on a long call.
        let first: UInt16 = 65_500
        for (i, p) in packets.enumerated() { player.push(frame(first &+ UInt16(i), p)) }
        player.push(frame(first &+ 10, packets[10]))   // a repeat
        player.push(frame(first &+ 48, packets[48]))   // late
        player.push(Data([0, 1]))                      // no packet at all
        let s = player.current
        check("mic: 50 packets in order are decoded, wrap-around included", s.packets == 50 && s.frames >= 49 * 960 && s.frames <= 50 * 960, "\(s)")
        check("mic: repeated and late packets are dropped", s.late == 2, "\(s.late)")
        check("mic: what was decoded is the tone", abs(s.rms - 0.1414) < 0.04, String(format: "rms %.3f", s.rms))
        player.stop()
        player.push(frame(first &+ 60, packets[1]))
        check("mic: off means off", !player.isOn && player.current.packets == 50)
        let outs = AudioOutputs.list()
        check("sound outputs: each has an id and a name, at most one is the Mac's own choice",
              outs.allSatisfy { !$0.uid.isEmpty && !$0.name.isEmpty } && outs.filter(\.isDefault).count <= 1, "\(outs.map(\.name))")
    }

    private static func opus() {
        let firstMs = OpusEncoder.prepare(), nextMs = OpusEncoder.prepare()
        check("opus: the encoder is made ready ahead of time", firstMs != nil && nextMs != nil, "\(String(describing: firstMs)), \(String(describing: nextMs))")
        print("     (the first \(firstMs ?? -1) ms, again \(nextMs ?? -1) ms)")
        let enc: OpusEncoder, dec: OpusDecoder
        do { enc = try OpusEncoder(); dec = try OpusDecoder() } catch { check("opus codec created", false, "\(error)"); return }
        let tone = ToneGenerator(frequency: 440, amplitude: 0.2)
        var packets: [Data] = []
        for _ in 0..<100 { packets += enc.encode(tone.next(frames: 480)) } // 10 ms pieces, like an uneven source
        check("opus: 1 s of audio gives 50 packets", packets.count == 50 && enc.lastStatus == 0, "\(packets.count) packets, status \(enc.lastStatus)")
        let tocs = packets.compactMap(OpusTOC.init)
        check("opus TOC: 20 ms, stereo, one frame per packet", tocs.count == packets.count && tocs.allSatisfy { $0.packetDurationTenthsMs == 200 && $0.stereo && $0.frameCountCode == 0 },
              tocs.prefix(3).map { "config \($0.config) \($0.mode) stereo \($0.stereo) code \($0.frameCountCode)" }.joined(separator: "; "))
        let sizes = packets.map(\.count)
        let bps = Double(sizes.dropFirst().reduce(0, +)) * 8 / (Double(sizes.count - 1) * 0.02)
        check("opus packet sizes and bitrate sane", sizes.allSatisfy { $0 > 10 && $0 < 1500 } && bps > 32_000 && bps < 96_000,
              "sizes \(sizes.min() ?? 0)-\(sizes.max() ?? 0), \(Int(bps)) bit/s")
        var pcm: [Float] = []
        for p in packets { pcm += dec.decode(p) }
        let left = stride(from: 9600, to: pcm.count, by: 2).map { pcm[$0] } // skip the first 100 ms (encoder delay)
        var crossings = 0
        for i in 1..<max(left.count, 1) where (left[i - 1] < 0) != (left[i] < 0) { crossings += 1 }
        let hz = Double(crossings) / 2 / (Double(left.count) / 48_000)
        let rms = (left.reduce(0) { $0 + Double($1 * $1) } / Double(max(left.count, 1))).squareRoot()
        // AudioToolbox's decoder trims a little of its own start-up delay, so allow up to one packet less.
        let frames = pcm.count / 2
        check("opus decodes back to the 440 Hz tone", frames <= 50 * 960 && frames >= 49 * 960 && abs(hz - 440) < 5 && abs(rms - 0.1414) < 0.035,
              "\(pcm.count / 2) frames, \(String(format: "%.1f", hz)) Hz, rms \(String(format: "%.3f", rms))")
        // A starved link: smaller packets from the next one on, from the same encoder, and back.
        func rate() -> Int {
            var bytes = 0
            for _ in 0..<100 { for p in enc.encode(tone.next(frames: 960)) { bytes += p.count } }
            return bytes * 8 / 2000
        }
        let full = rate()
        enc.setBitRate(24_000)
        let small = rate()
        enc.setBitRate(64_000)
        let again = rate()
        check("opus: the bitrate changes while running", small <= 28 && full > small && again > small && enc.lastStatus == 0,
              "\(full), \(small), \(again) kbit/s, status \(enc.lastStatus)")
        check("sound shrinks only while the picture has next to nothing",
              CaptureSizing.audioKbps(video: 200, was: 64) == 24 && CaptureSizing.audioKbps(video: 400, was: 24) == 24
                && CaptureSizing.audioKbps(video: 400, was: 64) == 64 && CaptureSizing.audioKbps(video: 500, was: 24) == 64)
    }

    // MARK: input

    private static func inputPlanning() {
        let p = InputPlanner(bounds: CGRect(x: 100, y: 50, width: 1920, height: 1080))
        var e = p.plan(["t": "m", "x": 0.5, "y": 0.5])
        check("input: move maps normalized to global points", e == [PlannedEvent(.move(drag: nil), point: CGPoint(x: 1060, y: 590))], "\(e)")
        e = p.plan(["t": "m", "x": 1.0, "y": -0.2])
        check("input: coordinates clamp inside the display", e.first?.point == CGPoint(x: 2019, y: 50), "\(e)")
        e = p.plan(["t": "b", "b": 0, "d": true, "x": 0.25, "y": 0.25, "n": 1])
        check("input: button down at its own position moves there first", e.map(\.kind) == [.move(drag: nil), .down(.left)] && e.last?.point == CGPoint(x: 580, y: 320), "\(e)")
        e = p.plan(["t": "m", "x": 0.3, "y": 0.3])
        check("input: move with the left button held is a drag", e.first?.kind == .move(drag: .left))
        e = p.plan(["t": "b", "b": 0, "d": false, "x": 0.3, "y": 0.3, "n": 1])
        check("input: button up, no extra move", e.map(\.kind) == [.up(.left)])
        e = p.plan(["t": "b", "b": 2, "d": true, "x": 0.3, "y": 0.3, "n": 2])
        check("input: right button and click count", e.map(\.kind) == [.down(.right)] && e.first?.clickState == 2)
        _ = p.plan(["t": "b", "b": 2, "d": false, "x": 0.3, "y": 0.3, "n": 2])
        e = p.plan(["t": "b", "b": 1, "d": true, "x": 0.3, "y": 0.3, "n": 9999])
        check("input: middle button, click count capped", e.map(\.kind) == [.down(.middle)] && e.first?.clickState == InputPlanner.maxClicks)
        _ = p.plan(["t": "b", "b": 1, "d": false, "x": 0.3, "y": 0.3])

        e = p.plan(["t": "w", "dx": 0, "dy": 120, "x": 0.3, "y": 0.3])
        check("input: DOM dy +120 scrolls content like a browser (wheel1 -120)", e.map(\.kind) == [.scroll(wheel1: -120, wheel2: 0)], "\(e)")
        e = p.plan(["t": "w", "dx": -30, "dy": -10, "x": 0.3, "y": 0.3])
        check("input: negative deltas, horizontal on wheel2", e.map(\.kind) == [.scroll(wheel1: 10, wheel2: 30)], "\(e)")
        var fractional: [PlannedEvent] = []
        for _ in 0..<3 { fractional += p.plan(["t": "w", "dx": 0, "dy": 0.4, "x": 0.3, "y": 0.3]) }
        check("input: fractional scrolls add up", fractional.map(\.kind) == [.scroll(wheel1: -1, wheel2: 0)], "\(fractional)")

        e = p.plan(["t": "z", "dz": 0.1, "x": 0.3, "y": 0.3]) + p.plan(["t": "z", "dz": 0.05, "x": 0.3, "y": 0.3])
            + p.plan(["t": "z", "dz": 0, "end": true, "x": 0.3, "y": 0.3])
        check("input: a pinch begins, changes and ends", e.map(\.kind) == [.magnify(0, .began), .magnify(0.1, .changed), .magnify(0.05, .changed), .magnify(0, .ended)], "\(e)")
        check("input: nothing to end without a pinch", p.plan(["t": "z", "dz": 0, "end": true, "x": 0.3, "y": 0.3]).isEmpty)
        _ = p.plan(["t": "z", "dz": 0.1, "x": 0.3, "y": 0.3])
        let quitKeys = InputPlanner(bounds: CGRect(x: 0, y: 0, width: 100, height: 100))
        func asksToQuit(_ code: String, _ m: Int, down: Bool = true) -> Bool {
            quitKeys.plan(["t": "k", "c": code, "k": code, "d": down, "m": m]).contains(where: \.isForceQuit)
        }
        let quits = [asksToQuit("MetaLeft", 8), asksToQuit("AltLeft", 12), asksToQuit("Escape", 12), asksToQuit("Escape", 12), asksToQuit("Escape", 12, down: false)]
        check("input: ⌘⌥Esc asks for the Force Quit window once, however long it is held", quits == [false, false, true, false, false], "\(quits)")
        check("input: Esc, ⌘Esc and ⌘⌥⇧Esc don't", ![0, 8, 13].contains { m in
            let q = InputPlanner(bounds: .zero)
            return q.plan(["t": "k", "c": "Escape", "k": "Escape", "d": true, "m": m]).contains(where: \.isForceQuit)
        })
        check("input: rel ends a pinch", p.releaseAll().map(\.kind) == [.magnify(0, .ended)] && !p.isHoldingAnything)
        let magnify = InputPoster().events(for: PlannedEvent(.magnify(0.125, .changed), point: CGPoint(x: 580, y: 320))).first.flatMap { NSEvent(cgEvent: $0) }
        check("input: macOS takes it for a trackpad's pinch", magnify?.type == .magnify && magnify?.phase == .changed && abs((magnify?.magnification ?? 0) - 0.125) < 0.001, "\(String(describing: magnify))")

        e = p.plan(["t": "k", "c": "KeyA", "k": "A", "d": true, "m": 9])
        check("input: key with Shift+Command bitmask", e == [PlannedEvent(.keyDown(0, autorepeat: false), flags: EventFlags.shift | EventFlags.command)], "\(e)")
        e = p.plan(["t": "k", "c": "KeyA", "k": "A", "d": true, "m": 9])
        check("input: repeated keydown is an autorepeat", e.first?.kind == .keyDown(0, autorepeat: true))
        _ = p.plan(["t": "k", "c": "KeyA", "k": "A", "d": false, "m": 0])
        e = p.plan(["t": "k", "c": "ShiftLeft", "k": "Shift", "d": true, "m": 1])
        check("input: modifier key is flagsChanged with its device bit", e == [PlannedEvent(.flagsChanged(56, down: true), flags: EventFlags.shift | 0x2)], "\(e)")
        e = p.plan(["t": "k", "c": "ArrowLeft", "k": "ArrowLeft", "d": true, "m": 1])
        check("input: arrow keys carry numeric-pad and fn flags like real keys",
              e.first?.flags == EventFlags.shift | 0x2 | EventFlags.numericPad | EventFlags.secondaryFn, "\(e)")
        e = p.plan(["t": "b", "b": 0, "d": true, "x": 0.5, "y": 0.5, "n": 1])
        check("input: shift-click carries the held modifier", e.last?.flags == EventFlags.shift | 0x2)
        let rel = p.plan(["t": "rel"])
        check("input: rel releases button, keys, then modifiers", rel.map(\.kind) == [.up(.left), .keyUp(123), .flagsChanged(56, down: false)]
              && rel.last?.flags == 0 && !p.isHoldingAnything, "\(rel)")
        check("input: nothing held after rel", p.plan(["t": "rel"]).isEmpty)
        e = p.plan(["t": "k", "c": "", "k": "é", "d": true, "m": 0])
        check("input: unknown code types its character", e.map(\.kind) == [.text("é")])
        check("input: unknown code with a named key does nothing", p.plan(["t": "k", "c": "Weird", "k": "Unidentified", "d": true, "m": 0]).isEmpty)
        e = p.plan(["t": "k", "c": "CapsLock", "k": "CapsLock", "d": true, "m": 0])
        let caps = p.plan(["t": "k", "c": "KeyA", "k": "A", "d": true, "m": 0]) + p.plan(["t": "k", "c": "KeyA", "k": "A", "d": false, "m": 0])
        check("input: a capital without Shift carries Caps Lock", caps.map(\.kind) == [.keyDown(0, autorepeat: false), .keyUp(0)] && caps.allSatisfy { $0.flags == EventFlags.capsLock }, "\(caps)")
        let plain = p.plan(["t": "k", "c": "KeyA", "k": "a", "d": true, "m": 0]) + p.plan(["t": "k", "c": "Digit1", "k": "1", "d": true, "m": 0]) + p.plan(["t": "k", "c": "Enter", "k": "Enter", "d": true, "m": 0])
        let places = ["French": ["a": 12, "q": 0, "w": 6, "z": 13, "c": 8], "German": ["z": 16, "y": 6, "a": 0], "Dvorak": ["c": 34, "v": 47], "DVORAK-QWERTYCMD": ["c": 8, "v": 9], "US": ["a": 0, "q": 12, "z": 6]] as [String: [String: UInt16]]
        for (name, want) in places.sorted(by: { $0.key < $1.key }) {
            let have = KeyLayout.named("com.apple.keylayout.\(name)").map(KeyLayout.letters(in:)) ?? [:]
            check("layout \(name): each letter where it is", have.count == 26 && want.allSatisfy { have[$0.key] == $0.value }, "\(have.count) \(want.keys.map { "\($0)=\(have[$0] ?? 999)" })")
        }
        _ = p.plan(["t": "rel"]) // (the keys above are still down)
        p.letterKeys = KeyLayout.named("com.apple.keylayout.French").map(KeyLayout.letters(in:)) ?? [:]
        let french = p.plan(["t": "k", "c": "KeyA", "k": "a", "d": true, "m": 8, "l": 1]) + p.plan(["t": "k", "c": "KeyA", "k": "a", "d": false, "m": 8, "l": 1])
        check("input: a shortcut that means the letter goes to its key", french.map(\.kind) == [.keyDown(12, autorepeat: false), .keyUp(12)] && !p.isHoldingAnything, "\(french)")
        let gone = p.plan(["t": "k", "c": "KeyA", "k": "a", "d": true, "m": 8, "l": 1]); p.letterKeys = ["a": 0]
        check("input: let go where it was pressed, whatever the layout is by then",
              gone.map(\.kind) == [.keyDown(12, autorepeat: false)] && p.plan(["t": "k", "c": "KeyA", "k": "a", "d": false, "m": 8, "l": 1]).map(\.kind) == [.keyUp(12)] && !p.isHoldingAnything)
        check("input: a real keyboard's key stays where it is", p.plan(["t": "k", "c": "KeyA", "k": "a", "d": true, "m": 8]).map(\.kind) == [.keyDown(0, autorepeat: false)])
        _ = p.plan(["t": "rel"]); p.letterKeys = [:]
        check("input: a layout without letters keeps the US places", p.plan(["t": "k", "c": "KeyC", "k": "c", "d": true, "m": 8, "l": 1]).map(\.kind) == [.keyDown(8, autorepeat: false)])
        _ = p.plan(["t": "rel"])
        let omega = p.plan(["t": "k", "c": "KeyZ", "k": "Ω", "d": true, "m": 4])
        check("input: Option's own capitals don't", omega.allSatisfy { $0.flags & EventFlags.capsLock == 0 && $0.flags & EventFlags.option != 0 }, "\(omega)")
        check("input: nothing else does", plain.allSatisfy { $0.flags & EventFlags.capsLock == 0 }, "\(plain)")
        _ = p.plan(["t": "rel"])
        check("input: Caps Lock is not tracked as held", e.map(\.kind) == [.flagsChanged(57, down: true)] && !p.isHoldingAnything)

        var hold = KeyHold<Int>()
        check("keys pass on a Mac that isn't being locked", hold.pass(0, type: "k", at: 10))
        let wait = hold.locked(at: 10)
        check("just locked: keys wait, the pointer doesn't", !hold.pass(1, type: "k", at: 10.3) && !hold.pass(2, type: "txt", at: 10.4) && hold.pass(9, type: "m", at: 10.4))
        check("a key after the time still waits for those before it", !hold.pass(3, type: "k", at: 10 + wait + 0.01))
        check("then all are typed, in order, once", hold.release() == [1, 2, 3] && hold.release().isEmpty && hold.pass(4, type: "k", at: 12))
        _ = hold.locked(at: 20); _ = hold.pass(5, type: "k", at: 20.1); hold.drop()
        check("nothing is typed once the viewer is gone", hold.release().isEmpty)
        var order = CommandOrder()
        check("commands: a full picture is asked for at once, a bitrate too, unless an earlier capture still waits",
              order.arrived("keyframe") && order.arrived("bitrate") && !order.arrived("capture")
                && order.arrived("keyframe") && !order.arrived("bitrate") && !order.arrived("session"))
        order.handled("capture")
        check("commands: ... or an earlier bitrate", !order.arrived("bitrate"))
        order.handled("bitrate"); order.handled("session"); order.handled("bitrate")
        check("commands: with none waiting, at once again", order.arrived("bitrate"))
        var said: [String] = []
        let work = MainWork()
        work.log = { said.append($0) }
        work.waited(0.2, "capture"); work.waited(5.1, "capture"); work.waited(5, "bitrate")
        check("what held the main thread is named, once", said == ["the command capture waited for the main thread for 5.1 s"], "\(said)")
        // 44 s of pictures these gaps apart (ms), over and over: the lines for host.log.
        func gapLines(_ pattern: [UInt64], asked: Int = 60, seconds: UInt64 = 44) -> [String] {
            var gaps = PictureGaps(), t: UInt64 = 1_000_000, i = 0, lines: [String] = []
            while t < (1 + seconds) * 1_000_000 {
                if let l = gaps.note(t, asked: asked) { lines.append(l) }
                t += pattern[i % pattern.count] * 1000; i += 1
            }
            return lines
        }
        let video = gapLines([33, 17, 16, 33, 34]), slow = gapLines([28])
        check("picture gaps: a busy screen has short ones, a slow service none; said once in five minutes",
              video.count == 1 && video[0].contains("60 asked for: 40% within 20 ms") && slow.count == 1
                && slow[0].contains("35.7 pictures") && slow[0].contains("0% within 20 ms of the one before, 100% within 30"),
              "\(video) \(slow)")
        check("picture gaps: again after five minutes", gapLines([28], seconds: 345).count == 2)
        check("picture gaps: nothing to say at full rate, on a still screen, or when fewer are asked for",
              gapLines([17]).isEmpty && gapLines([200]).isEmpty && gapLines([33], asked: 30).isEmpty)
        let chunks = InputPlanner.textChunks(String(repeating: "a", count: 25))
        check("input: text in chunks of at most 20 UTF-16 units", chunks.map(\.count) == [20, 5])
        let emoji = InputPlanner.textChunks(String(repeating: "😀", count: 15))
        check("input: emoji are never split across events", emoji.map { $0.utf16.count } == [20, 10] && emoji.joined() == String(repeating: "😀", count: 15))
        let family = "👨‍👩‍👧‍👦"
        let mixed = InputPlanner.textChunks("abcdefghijklmnopqr" + family + "xyz")
        check("input: a long emoji sequence moves whole to the next chunk", mixed == ["abcdefghijklmnopqr", family + "xyz"], "\(mixed.map { $0.utf16.count })")
        e = p.plan(["t": "txt", "s": String(repeating: "b", count: 300)])
        check("input: txt is capped at 256 characters", e.reduce(0) { n, ev in if case .text(let s) = ev.kind { return n + s.count }; return n } == 256)
        check("input: malformed messages plan nothing", p.plan(["t": "m", "x": "a", "y": 0.1]).isEmpty && p.plan(["t": "b", "b": 7, "d": true, "x": 0, "y": 0]).isEmpty
              && p.plan(["t": "zzz"]).isEmpty && p.plan([:]).isEmpty)
    }

    /// Builds (never posts) the CGEvents for a few plans and reads their fields back.
    private static func cgEvents() {
        let poster = InputPoster()
        let scroll = poster.events(for: PlannedEvent(.scroll(wheel1: -120, wheel2: 7), point: CGPoint(x: 10, y: 20)))
        check("cgevent scroll: pixel deltas and location", scroll.count == 1 && scroll[0].type == .scrollWheel
              && scroll[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == -120
              && scroll[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 7
              && scroll[0].getIntegerValueField(.scrollWheelEventIsContinuous) == 1 && scroll[0].location == CGPoint(x: 10, y: 20))
        let click = poster.events(for: PlannedEvent(.down(.right), point: CGPoint(x: 5, y: 6), clickState: 2, flags: EventFlags.option))
        check("cgevent click: type, click state, flags", click.first?.type == .rightMouseDown
              && click.first?.getIntegerValueField(.mouseEventClickState) == 2 && click.first?.flags.contains(.maskAlternate) == true)
        let drag = poster.events(for: PlannedEvent(.move(drag: .middle), point: CGPoint(x: 1, y: 2)))
        check("cgevent middle drag", drag.first?.type == .otherMouseDragged && drag.first?.getIntegerValueField(.mouseEventButtonNumber) == 2)
        let key = poster.events(for: PlannedEvent(.keyDown(0, autorepeat: true), flags: EventFlags.command))
        check("cgevent key: code, autorepeat, only our modifiers", key.first?.type == .keyDown
              && key.first?.getIntegerValueField(.keyboardEventKeycode) == 0 && key.first?.getIntegerValueField(.keyboardEventAutorepeat) == 1
              && key.first.map { $0.flags.rawValue & EventFlags.managed } == EventFlags.command)
        let mod = poster.events(for: PlannedEvent(.flagsChanged(55, down: true), flags: EventFlags.command | 0x8))
        check("cgevent modifier is flagsChanged", mod.first?.type == .flagsChanged && mod.first?.getIntegerValueField(.keyboardEventKeycode) == 55)
        let text = poster.events(for: PlannedEvent(.text("hé😀")))
        var buf = [UniChar](repeating: 0, count: 20)
        var len = 0
        text.first?.keyboardGetUnicodeString(maxStringLength: 20, actualStringLength: &len, unicodeString: &buf)
        check("cgevent text: down and up carrying the string, no modifiers", text.count == 2 && String(utf16CodeUnits: buf, count: len) == "hé😀"
              && text[0].flags.rawValue & EventFlags.managed == 0)
    }

    // MARK: sizing and the synthetic source

    private static func sizing() {
        let cases: [((Int, Int, Int), (Int, Int))] = [
            ((2940, 1912, 1920), (1920, 1248)), ((2940, 1912, 4096), (2940, 1912)), ((1366, 768, 1280), (1280, 718)),
            ((3840, 2160, 2880), (2880, 1620)), ((1080, 1920, 1280), (720, 1280)), ((1, 1, 1280), (2, 2)),
        ]
        let wrong = cases.filter { CaptureSizing.outputSize(pixelWidth: $0.0.0, pixelHeight: $0.0.1, maxEdge: $0.0.2) != $0.1 }
        check("capture size: longest edge, aspect, even, never upscaled", wrong.isEmpty, "\(wrong)")
        // Every refresh of a 60 Hz screen counts, though it comes a little early; on 120 Hz every second one, not each.
        let gap60 = CaptureSizing.leastGapMicros(fps: 60), gap30 = CaptureSizing.leastGapMicros(fps: 30)
        check("capture: no refresh skipped for coming early", gap60 < 16_667 - 2_000 && gap60 > 8_333 + 2_000 && gap30 < 33_333 - 2_000 && gap30 > 25_000 + 2_000
              && CaptureSizing.leastGapMicros(fps: 0) > 990_000, "\(gap60) \(gap30)")
        let r = CaptureRequest(command: ["c": "capture", "on": true, "maxEdge": 99999, "fps": 0, "kbps": 0, "audio": false, "display": 7])
        check("capture request is clamped", r.maxEdge == 4096 && r.fps == 1 && r.kbps == 100 && !r.audio && r.displayID == 7)
        // Moves say how far they went, for games: worked out from the last position, or as the viewer measured it.
        let mp = InputPlanner(bounds: CGRect(x: 0, y: 0, width: 1000, height: 800))
        _ = mp.plan(["t": "m", "x": 0.5, "y": 0.5])
        let rel = mp.plan(["t": "m", "x": 0.6, "y": 0.45])
        let pinned = mp.plan(["t": "m", "x": 1.0, "y": 0.45, "dx": 0.05, "dy": 0])
        let ev = InputPoster().events(for: rel[0])
        // The Mac's special keys: a press and a release, as system-defined events (type 14) with the key in data1.
        let vol = mp.plan(["t": "sys", "k": "brightnessUp"])
        let volEvents = vol.flatMap { InputPoster().events(for: $0) }
        check("special keys: brightness up is pressed and let go as system-defined events",
              vol.map(\.json).map { "\($0["key"] ?? "")\($0["down"] as? Bool == true ? "↓" : "↑")" } == ["brightnessUp↓", "brightnessUp↑"]
              && volEvents.count == 2 && volEvents.allSatisfy { $0.type.rawValue == 14 }
              && NSEvent(cgEvent: volEvents[0])?.data1 == (2 << 16) | (0xA << 8)
              && mp.plan(["t": "sys", "k": "selfDestruct"]).isEmpty)
        check("special keys: nothing that makes sound (volume, mute, media)",
              ["volumeUp", "volumeDown", "mute", "playPause", "next", "previous"].allSatisfy { mp.plan(["t": "sys", "k": $0]).isEmpty })
        check("moves carry their distance (games read that, not the position)",
              rel.first?.delta == CGVector(dx: 100, dy: -40) && pinned.first?.delta == CGVector(dx: 50, dy: 0)
              && pinned.first?.explicitDelta == true
              && ev.first?.getIntegerValueField(.mouseEventDeltaX) == 100 && ev.first?.getIntegerValueField(.mouseEventDeltaY) == -40,
              "\(String(describing: rel.first?.delta)) \(String(describing: pinned.first?.delta))")
        check("capture request: a window id, or none", r.window == nil
            && CaptureRequest(command: ["on": true, "window": 4242]).window == 4242
            && CaptureRequest(command: ["on": true, "window": 0]).window == nil
            && CaptureRequest(command: ["on": true, "window": "7"]).window == nil)
        check("capture request: the pointer is in the picture unless told otherwise", r.pointer
            && !CaptureRequest(command: ["on": true, "pointer": false]).pointer && CaptureRequest(command: ["on": true, "pointer": "no"]).pointer)
        // One window shown by itself, dragged: the picture goes after it, the finger's way counts from where the button went down.
        let drag = InputHandler(echo: true, synthetic: true)
        var shownPart = CGRect(x: 100, y: 50, width: 800, height: 500)
        var went: [Double] = []
        drag.region = { shownPart }
        drag.onEcho = { for e in $0["out"] as? [[String: Any]] ?? [] { went.append(e["x"] as? Double ?? -1) } }
        let send = { (s: String) in drag.handle(Data(s.utf8)); drag.settle() }
        send(#"{"t":"b","b":0,"d":true,"x":0.5,"y":0,"n":1}"#)
        shownPart.origin.x = 180
        send(#"{"t":"m","x":0.6,"y":0}"#)
        let whileHeld = drag.bounds().minX
        send(#"{"t":"b","b":0,"d":false,"x":0.6,"y":0,"n":1}"#)
        send(#"{"t":"m","x":0.5,"y":0}"#)
        check("input: dragging the one window shown goes as far as the finger", went == [500, 500, 580, 580, 580] && whileHeld == 100 && drag.bounds().minX == 180, "\(went) \(whileHeld)")
        // The pointer told apart from the picture: its shape once, with its image, and where it is; then nothing until it changes.
        _ = NSApplication.shared // (without one there is no standard arrow)
        let pw = PointerWatch(synthetic: true)
        var told: [[String: Any]] = []
        var part = CGRect(x: 100, y: 50, width: 800, height: 500)
        var size = 1.0
        pw.scale = { size }
        pw.onEvent = { told.append($0) }
        pw.bounds = { part }
        pw.look(); pw.look()
        let png = (told.first?["png"] as? String).flatMap { Data(base64Encoded: $0) }
        check("pointer watch: the shape with its image, and the place, once",
              told.count == 2 && told[0]["n"] as? Int == 1 && (told[0]["w"] as? Double ?? 0) > 4 && told[0]["sw"] as? Double == 800
              && png?.starts(with: [0x89, 0x50, 0x4E, 0x47]) == true && (png?.count ?? 0) < 6000 && told[1]["x"] as? Double == 0.5 && told[1]["y"] as? Double == 0.5, "\(told.map(\.keys))")
        part.size.width = 400
        pw.look()
        check("pointer watch: another part of the screen: the same shape by its number",
              told.count == 4 && told[2]["n"] as? Int == 1 && told[2]["png"] == nil && told[2]["sw"] as? Double == 400, "\(told.count)")
        size = 3
        part.size.width = 800
        pw.look()
        check("pointer watch: a pointer made larger in System Settings is told as large, and sharp",
              told.count == 6 && (told[4]["w"] as? Double ?? 0) == 3 * (told[0]["w"] as? Double ?? 1) && told[4]["png"] != nil, "\(told.count)")
        // Sound levels: clamped, partly given commands keep the rest, junk is ignored.
        let lv = AudioLevels(command: ["speakers": 0, "stream": 9])
        check("sound levels: clamped to 0–1 (speakers) and 0–1.5 (sent)", lv.speakers == 0 && lv.stream == 1.5 && lv.quietSpeakers,
              "\(lv)")
        let kept = AudioLevels(command: ["stream": 0.5], base: AudioLevels(speakers: 0.3, stream: 1))
        check("sound levels: what a command leaves out is kept", kept.speakers == 0.3 && kept.stream == 0.5 && kept.quietSpeakers)
        check("sound levels: junk and full speakers", AudioLevels(command: ["speakers": "loud", "stream": -1]) == AudioLevels(speakers: 1, stream: 0)
              && !AudioLevels.normal.quietSpeakers)
        // The speakers off on an older macOS: always put back, also after a crash, and never over someone's own choice.
        final class Out: MutableOutput {
            let uid: String; var mutes: [UInt32: Bool]; var volumes: [UInt32: Float]
            init(_ uid: String, mutes: [UInt32: Bool] = [:], volumes: [UInt32: Float] = [:]) { self.uid = uid; self.mutes = mutes; self.volumes = volumes }
            func setMute(_ element: UInt32, _ on: Bool) { mutes[element] = on }
            func setVolume(_ element: UInt32, _ level: Float) { volumes[element] = level }
        }
        let built = Out("built-in", mutes: [0: false], volumes: [0: 0.4]), phones = Out("headphones", volumes: [1: 0.5, 2: 0.6])
        var playing: Out? = built, left: OutputMute.Saved?
        func muter() -> OutputMute {
            OutputMute(main: { playing }, find: { u in [built, phones].first { $0.uid == u } }, load: { left }, store: { left = $0 })
        }
        var m = muter()
        m.set(true)
        let muted = built.mutes[0] == true && built.volumes[0] == 0.4 && left != nil
        m.set(false)
        check("speakers off: muted, then as they were", muted && built.mutes[0] == false && left == nil)
        m.set(true); playing = phones; m.outputsChanged()
        let moved = built.mutes[0] == false && phones.volumes == [1: 0, 2: 0]
        m.outputsChanged(); m.set(false)
        check("speakers off: follows the Mac to its headphones", moved && phones.volumes == [1: 0.5, 2: 0.6] && left == nil, "\(phones.volumes)")
        playing = built; m.set(true); m = muter(); m.recover()
        check("speakers off: put back at the next launch after a crash", built.mutes[0] == false && left == nil && !m.isOn)
        built.mutes[0] = true; m.set(true); m.set(false)
        check("speakers off: a Mac that was muted already stays muted", built.mutes[0] == true && left == nil)
        built.mutes[0] = false; m.set(true); built.mutes[0] = false; built.volumes[0] = 0.9; m.set(false)
        check("speakers off: sound turned on again at the Mac stays as it was set there", built.mutes[0] == false && built.volumes[0] == 0.9)
        var stage = GainStage()
        var samples: [Float] = [0.5, -0.5, 0.5, -0.5]
        stage.apply(&samples)
        check("gain: 100% leaves the sound untouched", samples == [0.5, -0.5, 0.5, -0.5])
        stage.target = 0
        samples = [Float](repeating: 0.5, count: 8)
        stage.apply(&samples)
        check("gain: a new level glides in across the buffer, no click",
              samples.first! > 0.4 && samples.last! == 0 && zip(samples, samples.dropFirst()).allSatisfy { $0 >= $1 }, "\(samples)")
        stage.target = 1.5
        samples = [Float](repeating: 0.9, count: 64)
        stage.apply(&samples)
        let loud = samples.last!
        check("gain: louder than 100% bends towards full scale instead of clipping", loud > 0.9 && loud < 1 && GainStage.limit(-5) >= -1 && GainStage.limit(50) <= 1
              && GainStage.limit(0.5) == 0.5, "\(loud)")
        let screen = CGRect(x: 1920, y: 0, width: 1512, height: 982)
        check("window region: the part on the display, in the display's own points",
              Windows.region(of: CGRect(x: 2000, y: 100, width: 800, height: 600), on: screen) == CGRect(x: 80, y: 100, width: 800, height: 600)
              && Windows.region(of: CGRect(x: 3000, y: 800, width: 800, height: 600), on: screen) == CGRect(x: 1080, y: 800, width: 432, height: 182)
              && Windows.region(of: CGRect(x: 0, y: 0, width: 800, height: 600), on: screen) == nil
              && Windows.region(of: CGRect(x: 3420, y: 100, width: 800, height: 600), on: screen) == nil)
        let phone = Windows.fitSize(aspect: 390.0 / 844.0, in: CGSize(width: 1512, height: 949))
        let wide = Windows.fitSize(aspect: 16.0 / 9.0, in: CGSize(width: 1512, height: 949))
        let odd = Windows.fitSize(aspect: 0.01, in: CGSize(width: 1512, height: 949))
        check("window fit: the viewer's shape, as big as the screen allows, never tiny",
              phone == CGSize(width: 438, height: 949) && wide == CGSize(width: 1512, height: 850) && odd == CGSize(width: 320, height: 949),
              "\(phone) \(wide) \(odd)")
    }

    private static func syntheticPattern() {
        let src = SyntheticVideoSource(width: 640, height: 360)
        guard let pb = src.makeFrame(index: 0x00A5_0F3C) else { check("synthetic frame", false); return }
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let y = CVPixelBufferGetBaseAddressOfPlane(pb, 0)!.assumingMemoryBound(to: UInt8.self)
        let block = SyntheticVideoSource.counterBlock(width: 640)
        var value: UInt32 = 0
        for bit in 0..<32 where y[8 * CVPixelBufferGetBytesPerRowOfPlane(pb, 0) + bit * block + block / 2] > 128 { value |= 1 << UInt32(bit) }
        check("synthetic pattern: 420v with a readable frame counter",
              CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange && value == 0x00A5_0F3C,
              String(format: "read 0x%08x", value))
        var stamp: UInt32 = 0
        for bit in 0..<32 where y[24 * CVPixelBufferGetBytesPerRowOfPlane(pb, 0) + bit * block + block / 2] > 128 { stamp |= 1 << UInt32(bit) }
        let now = UInt32(truncatingIfNeeded: Int64(Date().timeIntervalSince1970 * 1000))
        check("synthetic pattern: when it was made, in wall-clock milliseconds", now &- stamp < 1000, "\(now &- stamp) ms ago")
    }

    // MARK: the menu

    private static func menuModel() {
        typealias M = MenuModel
        func items(_ m: M) -> [String: (command: M.Command, enabled: Bool, checked: Bool?)] {
            var out: [String: (M.Command, Bool, Bool?)] = [:]
            for case let .item(title, command, enabled, checked, _, _, _) in m.entries { out[title] = (command, enabled, checked) }
            return out
        }
        let setup = "http://127.0.0.1:52100/?k=abc"
        let ready: [String: Any] = ["state": "ready", "text": "Ready to connect",
                                    "macName": "amber-otter-4821", "setupUrl": setup,
                                    "settings": ["paused": false, "backupOn": false, "keepAwake": false, "loginItem": false]]
        var m = M(status: ready, viewer: nil, problem: nil)
        var i = items(m)
        check("menu: status line, Mac name, then the items in order",
              m.entries.prefix(3) == [.header("Ready to connect"), .detail("This Mac is amber-otter-4821"), .separator]
              && m.entries.compactMap { if case let .item(t, _, _, _, _, _, _) = $0 { return t }; return nil }
                == ["Open Setup…", "Pause Perch", "Start at Login", "Keep Mac Awake", "Backup Sign-in", "Check for Updates…", "Quit Perch"],
              "\(m.entries)")
        check("menu: Open Setup opens the host's Setup link", i["Open Setup…"]?.command == .openSetup(URL(string: setup)!) && i["Open Setup…"]?.enabled == true)
        check("menu: no Disconnect and a plain icon while nobody is connected", !m.connected && !m.dimmed && i.keys.allSatisfy { !$0.hasPrefix("Disconnect") })
        check("menu: checkboxes off send the -on actions", i["Start at Login"]?.command == .event("login-item-on") && i["Start at Login"]?.checked == false
              && i["Keep Mac Awake"]?.command == .event("keep-awake-on") && i["Keep Mac Awake"]?.checked == false)
        check("menu: Backup Sign-in disabled until a backup password is set", i["Backup Sign-in"]?.enabled == false && i["Backup Sign-in"]?.command == .event("backup-on"))
        check("menu: Pause and Check for Updates send their actions", i["Pause Perch"]?.command == .event("pause") && i["Check for Updates…"]?.command == .event("check-updates")
              && i["Quit Perch"]?.command == .quit && i["Quit Perch"]?.enabled == true)

        var s = ready
        s["backupSet"] = true
        s["settings"] = ["paused": false, "backupOn": false, "keepAwake": true, "loginItem": true]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: backupSet enables Backup Sign-in", i["Backup Sign-in"]?.enabled == true && i["Backup Sign-in"]?.checked == false)
        check("menu: checkboxes on show ticks and send the -off actions", i["Start at Login"]?.checked == true && i["Start at Login"]?.command == .event("login-item-off")
              && i["Keep Mac Awake"]?.checked == true && i["Keep Mac Awake"]?.command == .event("keep-awake-off"))
        s = ready
        s["settings"] = ["backupOn": true]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: backup on can always be switched off", i["Backup Sign-in"]?.enabled == true && i["Backup Sign-in"]?.checked == true
              && i["Backup Sign-in"]?.command == .event("backup-off"))

        s = ready
        s["state"] = "connected"; s["text"] = "Safari on iPhone is connected"
        m = M(status: s, viewer: "Safari on iPhone", problem: nil)
        i = items(m)
        check("menu: Disconnect <viewer> and a lit icon while connected", m.connected && i["Disconnect Safari on iPhone"]?.command == .event("disconnect")
              && m.entries.first == .header("Safari on iPhone is connected"))
        m = M(status: ready, viewer: "Chrome on Pixel", problem: nil)
        check("menu: a session command alone also counts as connected", m.connected && items(m)["Disconnect Chrome on Pixel"] != nil)

        s = ready
        s["state"] = "paused"; s["text"] = "Paused: nobody can connect"; s["settings"] = ["paused": true]
        m = M(status: s, viewer: nil, problem: nil)
        check("menu: paused shows Resume and a dimmed icon", m.dimmed && items(m)["Resume Perch"]?.command == .event("resume") && items(m)["Pause Perch"] == nil)

        s = ready
        s["update"] = ["version": "0.2.0", "url": "https://example.invalid"]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: an available update offers Update to x.y.z… in place of Check for Updates…",
              i["Update to 0.2.0…"]?.command == .event("update") && i["Check for Updates…"] == nil)
        check("menu: no update item without an update", items(M(status: ready, viewer: nil, problem: nil)).keys.allSatisfy { !$0.hasPrefix("Update to") })
        var fresh = ready
        fresh["upToDate"] = ["version": "0.1.0"]
        let f = items(M(status: fresh, viewer: nil, problem: nil))
        check("menu: after a check found nothing newer, a grey line says Perch is up to date, above Check for Updates…",
              f["Perch 0.1.0 Is Up to Date"]?.enabled == false && f["Perch 0.1.0 Is Up to Date"]?.command == MenuModel.Command.none
                && f["Check for Updates…"]?.command == .event("check-updates"))
        check("menu: no up-to-date line before a check has said so", items(M(status: ready, viewer: nil, problem: nil)).keys.allSatisfy { !$0.hasSuffix("Up to Date") })
        check("menu: no up-to-date line while an update is offered", i.keys.allSatisfy { !$0.hasSuffix("Up to Date") })
        s["restart"] = ["version": "0.2.0"]
        i = items(M(status: s, viewer: nil, problem: nil))
        check("menu: a newer copy on disk offers Restart to Finish Updating instead of Update",
              i["Restart to Finish Updating to 0.2.0"]?.command == .event("restart") && i.keys.allSatisfy { !$0.hasPrefix("Update to") })
        check("menu: Restart to Finish Updating stands in for Check for Updates…", i["Check for Updates…"] == nil)
        check("menu: no restart item without one waiting", items(M(status: ready, viewer: nil, problem: nil)).keys.allSatisfy { !$0.hasPrefix("Restart") })

        s = ready
        s["setupUrl"] = "file:///etc/hosts"
        check("menu: a Setup link that isn't http(s) is not offered", items(M(status: s, viewer: nil, problem: nil))["Open Setup…"]?.enabled == false)
        check("menu: a ready Mac shows a green dot, options under their own label", M(status: ready, viewer: nil, problem: nil).tone == .good
              && M(status: ready, viewer: nil, problem: nil).entries.contains(.section("Options")))
        s = ready
        s["state"] = "needs-setup"
        m = M(status: s, viewer: nil, problem: nil)
        check("menu: unfinished setup shows an orange dot and Finish Setting Up…", m.tone == .attention
              && items(m)["Finish Setting Up…"]?.command == .openSetup(URL(string: setup)!) && items(m)["Open Setup…"] == nil)
        m = M(status: [:], viewer: nil, problem: nil)
        check("menu: before any status it says Starting… and Setup is disabled", m.entries.first == .header("Starting…") && items(m)["Open Setup…"]?.enabled == false)

        m = M(status: ready, viewer: nil, problem: "Perch's helper stopped. Restarting…")
        let enabled = items(m).filter { $0.value.enabled }.map(\.key)
        check("menu: while the helper is down only Quit works, beside a red dot", m.tone == .problem && m.dimmed && m.entries.first == .header("Perch's helper stopped. Restarting…") && enabled == ["Quit Perch"], "\(enabled)")
    }
}
