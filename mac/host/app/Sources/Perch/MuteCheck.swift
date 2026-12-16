// `Perch --mute-check`: proves on this Mac that a viewer still hears it while its output is muted (OutputMute). Plays one
// of the system's short sounds from another program, with the output muted, and listens the way a capture does. About
// three seconds; the output is put back as it was.
import AppKit
import AVFoundation
import ScreenCaptureKit
import PerchMedia

enum MuteCheck {
    private final class Ear: NSObject, SCStreamOutput, @unchecked Sendable {
        private let lock = NSLock()
        private var loudest: Float = 0
        var peak: Float { lock.withLock { loudest } }
        func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
            guard type == .audio else { return }
            try? sb.withAudioBufferList { list, _ in
                for b in list {
                    guard let p = b.mData?.assumingMemoryBound(to: Float32.self) else { continue }
                    let top = (0..<Int(b.mDataByteSize) / 4).reduce(Float(0)) { max($0, abs(p[$1])) }
                    lock.withLock { loudest = max(loudest, top) }
                }
            }
        }
    }

    private final class Tally: @unchecked Sendable {
        private let lock = NSLock()
        private var code: Int32?
        var result: Int32? { lock.withLock { code } }
        func done(_ c: Int32) { lock.withLock { code = c } }
    }

    static func run() -> Int32 {
        _ = NSApplication.shared
        let tally = Tally()
        let mute = OutputMute.system()
        mute.log = { print($0) }
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first else { print("no display"); tally.done(1); return }
                let cfg = SCStreamConfiguration()
                cfg.capturesAudio = true; cfg.excludesCurrentProcessAudio = true
                cfg.sampleRate = 48_000; cfg.channelCount = 2
                cfg.width = 64; cfg.height = 64
                let ear = Ear()
                let stream = SCStream(filter: SCContentFilter(display: display, excludingApplications: [], exceptingWindows: []), configuration: cfg, delegate: nil)
                try stream.addStreamOutput(ear, type: .audio, sampleHandlerQueue: DispatchQueue(label: "perch.mute-check"))
                await MainActor.run { mute.set(true) }
                try await stream.startCapture()
                let p = Process()
                p.executableURL = URL(fileURLWithPath: "/usr/bin/afplay")
                p.arguments = ["/System/Library/Sounds/Submarine.aiff"]
                try p.run(); p.waitUntilExit()
                try await stream.stopCapture()
                await MainActor.run { mute.set(false) }
                print(ear.peak > 0.01 ? "ok: heard while muted (peak \(ear.peak))" : "FAIL: nothing heard while muted (peak \(ear.peak))")
                tally.done(ear.peak > 0.01 ? 0 : 1)
            } catch {
                await MainActor.run { mute.set(false) }
                print("could not capture: \(error.localizedDescription)"); tally.done(1)
            }
        }
        while tally.result == nil { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        return tally.result!
    }
}
