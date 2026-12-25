// A page that is wholly new (another tab, another app) after a quiet screen: Apple's encoder makes it as fine as it can,
// some 430 KB of text at 1080p, and a 3 Mbit/s link then takes 1.2 s to show any of it. So on a link that would take
// long, that one picture is made coarser, and the repeats that follow (CaptureController.startRepeats) sharpen it.
//
// Measured on real text, 1080p H.264 High on an M5, December 2026, page seen / at 38 dB / at 42 dB after, before -> now:
//   3 Mbit/s 1173/1173/1173 ms -> 386/722/1164; 6: 573/573/573 -> 254/344/432. Blank for 100 ms first, 6 Mbit/s:
//   1072 -> 404/666/806. A scroll's start no longer fills the link either: its pictures 259 -> 120 ms late.
import Foundation
import CoreVideo

public struct NewPage {
    /// Bits Apple's encoder spends on a changed pixel of text when nothing holds it back.
    static let bitsPerPixel = 2.5
    /// A picture through sooner than this is left alone, and one that takes longer than `longMs` is made coarser still.
    static let quickMs = 150.0, longMs = 700.0
    static let coarse = 32, coarser = 36
    /// Something that goes on moving makes the encoder coarse by itself, so only the first few pictures after this long
    /// with little changing count (not just one: a web page often comes blank first, then with its text).
    static let calmMicros: UInt64 = 300_000
    /// Less of the picture than this (a small video beside a page) doesn't count, either way.
    static let little = 0.15, first = 3

    private var lastBusy: UInt64 = 0, run = 0

    public init() {}

    /// The finest quantiser for this picture, or nil to leave it to the encoder. `changed` is asked only if it matters.
    public mutating func floor(at now: UInt64, pixels: Int, kbps: Int, changed: () -> Double) -> Int? {
        let whole = Double(pixels) * Self.bitsPerPixel / Double(max(kbps, 1))
        guard whole > Self.quickMs else { return nil }
        let share = changed()
        guard share > Self.little else { return nil }
        run = now &- lastBusy >= Self.calmMicros ? 1 : run + 1
        lastBusy = now
        guard run <= Self.first else { return nil }
        let ms = whole * share
        return ms <= Self.quickMs ? nil : ms <= Self.longMs ? Self.coarse : Self.coarser
    }

    /// The same for a keyframe, which is all new whatever moved, and a viewer sees nothing until it is through whole.
    /// A session starts at 6 Mbit/s without knowing the link: at 3, the first keyframe lost a third of its packets, and so
    /// did each one asked for after it, as big again. First picture after the code, on a 3 Mbit/s link: 3.3 s -> 0.5;
    /// at 1.5: 4.6 -> 3.4; at 6: 0.52 -> 0.35. (Coarser still for each one asked for soon after, or sharpened in steps
    /// after it: no better in whole sessions.)
    public static func keyframeFloor(pixels: Int, kbps: Int) -> Int? {
        Double(pixels) * bitsPerPixel / Double(max(kbps, 1)) <= quickMs ? nil : coarser
    }

    /// How much of the picture differs from the one before (0...1): every 16th row, 64 pixels at a time. Pictures that
    /// can't be compared count as all new.
    public static func changed(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Double {
        let w = CVPixelBufferGetWidth(a), h = CVPixelBufferGetHeight(a)
        guard w == CVPixelBufferGetWidth(b), h == CVPixelBufferGetHeight(b), w >= 64, h > 8 else { return 1 }
        guard CVPixelBufferLockBaseAddress(a, .readOnly) == kCVReturnSuccess else { return 1 }
        defer { CVPixelBufferUnlockBaseAddress(a, .readOnly) }
        guard CVPixelBufferLockBaseAddress(b, .readOnly) == kCVReturnSuccess else { return 1 }
        defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
        guard let p = CVPixelBufferGetBaseAddressOfPlane(a, 0), let q = CVPixelBufferGetBaseAddressOfPlane(b, 0) else { return 1 }
        let ps = CVPixelBufferGetBytesPerRowOfPlane(a, 0), qs = CVPixelBufferGetBytesPerRowOfPlane(b, 0)
        var all = 0, differ = 0
        for row in stride(from: 8, to: h, by: 16) {
            for x in stride(from: 0, through: w - 64, by: 64) {
                all += 1
                if memcmp(p + row * ps + x, q + row * qs + x, 64) != 0 { differ += 1 }
            }
        }
        return Double(differ) / Double(all)
    }
}
