// A Mac that has just been locked drops keys typed before its password field is there (macOS 15: five of eight typed as
// it locks, none from 0.3 s on), and a password with its start missing fails without saying why. So keys that come
// in that moment wait for it, in order. The pointer doesn't wait.
import Foundation

public struct KeyHold<Message> {
    /// Three times what the lock screen took, for a busy Mac.
    public static var time: TimeInterval { 1 }
    private var until: TimeInterval = 0
    private var held: [Message] = []

    public init() {}

    /// The Mac was locked at `now`: how long keys wait from here.
    public mutating func locked(at now: TimeInterval) -> TimeInterval { until = now + Self.time; return Self.time }

    /// Whether to act on this message now; otherwise it is kept for `release`.
    public mutating func pass(_ message: Message, type: String, at now: TimeInterval) -> Bool {
        // (Once one waits, those after it do too, even if the time is just up: they come in order.)
        guard ["k", "txt", "sys"].contains(type), now < until || !held.isEmpty else { return true }
        held.append(message)
        return false
    }

    /// The time is up, or the Mac is unlocked: what waited, in order.
    public mutating func release() -> [Message] {
        until = 0
        defer { held = [] }
        return held
    }

    /// The viewer is gone: nothing is typed after that.
    public mutating func drop() { until = 0; held = [] }
}
