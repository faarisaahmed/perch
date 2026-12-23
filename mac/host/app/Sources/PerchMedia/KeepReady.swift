// Keeps what a viewer's first picture needs from being pushed out of memory while nobody is connected.
//
// On a Mac short of memory (16 GB, 13 GB of idle programs held compressed and 3 more on disk, December 2026) the video and
// sound encoders' memory goes within minutes of the last use. After ten quiet minutes, waking them took 736-983 ms, longer
// than the sign-in it is meant to hide behind, and the session's own encoder 43-252 more; touched every two minutes,
// 26-521 and 22-156 (three of each, taken in turns). Some of those touches found the memory gone already, hence more often
// than that in the app (not measured on that Mac: it was replaced first). A touch is one tiny black picture and 20 ms of
// silence: 5 ms of this process's time on an M5.
//
// Not while a picture is going (that keeps them in use), nor on battery. ScreenCaptureKit's list of displays isn't asked for
// here: newer versions of macOS may count each time as the screen being looked at, and remind the owner of it.
import Foundation
import IOKit.ps

public final class KeepReady {
    private let every: TimeInterval
    private let wanted: () -> Bool
    private let touch: () -> Void
    private let queue = DispatchQueue(label: "perch.keep-ready", qos: .utility)
    private var timer: DispatchSourceTimer?

    /// `wanted` is asked each time, on this object's own queue.
    public init(every: TimeInterval, wanted: @escaping () -> Bool, touch: @escaping () -> Void = KeepReady.touchEncoders) {
        self.every = every
        self.wanted = wanted
        self.touch = touch
    }

    public func start() {
        queue.sync {
            guard timer == nil else { return }
            let t = DispatchSource.makeTimerSource(queue: queue)
            // (Plenty of leeway, so macOS can do it along with something else.)
            t.schedule(deadline: .now() + every, repeating: every, leeway: .milliseconds(Int(every * 200)))
            t.setEventHandler { [weak self] in
                guard let self, self.wanted() else { return }
                self.touch()
            }
            t.resume()
            timer = t
        }
    }

    public func stop() { queue.sync { timer?.cancel(); timer = nil } }

    public static func touchEncoders() {
        H264Encoder.prepareHardware()
        OpusEncoder.prepare()
    }

    /// Plugged in, or a Mac without a battery.
    public static var onMains: Bool {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let source = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() else { return true }
        return source as String != kIOPSBatteryPowerValue
    }
}
