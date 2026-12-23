// Which of the host's commands needn't wait for the app's main thread. All of them ran there, and once (23 December 2026,
// 7:31 AM) something held it for five seconds in the middle of a session: the encoder went on at 28 pictures a second, but
// the full picture the host had asked for, without which it sends none, came only after, and the screen stood still.
import Foundation

public struct CommandOrder {
    private var waiting = 0

    public init() {}

    /// A command came in: whether to act on it now, on whatever thread it came. A bitrate only with no capture command
    /// (or earlier bitrate) still waiting for the main thread: that one would undo it.
    public mutating func arrived(_ c: String) -> Bool {
        switch c {
        case "keyframe": return true
        case "bitrate" where waiting == 0: return true
        case "capture", "bitrate": waiting += 1; return false
        default: return false
        }
    }

    /// The main thread took a command that `arrived` left to it.
    public mutating func handled(_ c: String) { if c == "capture" || c == "bitrate" { waiting = max(0, waiting - 1) } }
}

/// What the main thread was last asked to do, so that host.log can name what held it up.
public final class MainWork: @unchecked Sendable {
    public static let shared = MainWork()
    static let slow: TimeInterval = 0.5
    public var log: (String) -> Void = { _ in }
    private let lock = NSLock()
    private var told: Date?

    public init() {}

    /// Runs `work`; if it takes over half a second, says so. (At most one line in ten seconds.)
    public func step<T>(_ name: String, _ work: () -> T) -> T {
        let t0 = Date()
        defer { took(Date().timeIntervalSince(t0), "\(name) took") }
        return work()
    }

    /// A command waited this long for the main thread.
    public func waited(_ s: TimeInterval, _ name: String) { took(s, "the command \(name) waited for the main thread for") }

    private func took(_ s: TimeInterval, _ what: String) {
        guard s >= Self.slow else { return }
        let say = lock.withLock { () -> Bool in
            let now = Date()
            if let t = told, now.timeIntervalSince(t) < 10, !what.hasSuffix(" took") { return false }
            told = now
            return true
        }
        if say { log(String(format: "%@ %.1f s", what, s)) }
    }
}
