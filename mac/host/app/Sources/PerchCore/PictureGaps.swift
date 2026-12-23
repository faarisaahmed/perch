// How far apart the screen's pictures come, for host.log. 36 a second can be a 30 fps video with something else moving,
// or macOS giving no more than that: on 22 December 2026, with 23 captures left behind in its recording service, a whole
// session never passed 40 with 60 asked for, and the log couldn't say why. A screen that changes at will has gaps of
// one display refresh (17 ms at 60 Hz) among longer ones; a service that can't keep up has almost none.
import Foundation

public struct PictureGaps {
    static let stretch: UInt64 = 20_000_000, every: UInt64 = 300_000_000
    private var from: UInt64 = 0, last: UInt64 = 0, saidAt: UInt64?
    private var gaps = 0, short = 0, middle = 0

    public init() {}

    /// A picture shown at `pts` (µs), with `asked` a second asked for. Every 20 s of one that comes at 20 a second or
    /// more, but clearly fewer than asked for: a line, at most one in five minutes.
    public mutating func note(_ pts: UInt64, asked: Int) -> String? {
        guard asked >= 50 else { from = 0; return nil }
        defer { last = pts }
        guard from > 0, pts >= last else { from = pts; gaps = 0; short = 0; middle = 0; return nil }
        let gap = pts - last
        gaps += 1
        if gap < 20_000 { short += 1 } else if gap < 30_000 { middle += 1 }
        guard pts - from >= Self.stretch else { return nil }
        let rate = Double(gaps) * 1_000_000 / Double(pts - from), n = gaps, s = short, m = middle
        from = pts; gaps = 0; short = 0; middle = 0
        guard rate >= 20, rate < Double(asked) * 0.8, saidAt.map({ pts - $0 >= Self.every }) ?? true else { return nil }
        saidAt = pts
        return String(format: "the screen gave %.1f pictures a second of %d asked for: %d%% within 20 ms of the one before, %d%% within 30, %d%% later",
                      rate, asked, s * 100 / n, m * 100 / n, 100 - s * 100 / n - m * 100 / n)
    }
}
