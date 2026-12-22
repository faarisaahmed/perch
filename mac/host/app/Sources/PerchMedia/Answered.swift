// macOS's capture service (replayd) sometimes never answers a request. On 21 December 2026 (host.log and the system
// log): Perch asked for 60 frames a second a second and a half into a session, replayd took the request and neither
// applied it nor answered. Perch's capture commands run one after another, so everything behind it waited too: the
// picture stood at 30 frames a second and its first size for the whole session, the stop at the session's end was
// never sent (macOS went on capturing the screen until Perch was quit, two hours later), and another viewer would have
// got no picture at all. So nothing waits for replayd without a limit.
import Foundation

public struct NoAnswer: LocalizedError {
    public let what: String
    public let seconds: TimeInterval
    public var errorDescription: String? { "macOS didn't answer in \(seconds.formatted()) s (\(what))" }
}

private final class Once<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: CheckedContinuation<T, Error>?
    init(_ c: CheckedContinuation<T, Error>) { waiting = c }
    /// False when the answer came too late to be used.
    @discardableResult func finish(_ r: Result<T, Error>) -> Bool {
        let c = lock.withLock { () -> CheckedContinuation<T, Error>? in defer { waiting = nil }; return waiting }
        c?.resume(with: r)
        return c != nil
    }
}

/// What `ask` gives, or NoAnswer after `seconds`. The request itself can't be called off, so it is left to itself;
/// `late` is told if it works after all.
public func answered<T>(_ what: String, within seconds: TimeInterval, late: @escaping () async -> Void = {},
                        _ ask: @escaping () async throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { c in
        let once = Once(c)
        Task.detached {
            do { if !once.finish(.success(try await ask())) { await late() } } catch { once.finish(.failure(error)) }
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + seconds) {
            once.finish(.failure(NoAnswer(what: what, seconds: seconds)))
        }
    }
}
