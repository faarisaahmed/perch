// A moving test pattern and a test tone, for --synthetic: tests and CI machines get real H.264 and Opus without
// Screen Recording permission (or a screen at all).
//
// The picture (video-range 420v, like real captures):
//   * a diagonal gradient that scrolls 4 px a frame, so every frame has motion (realistic P-frames);
//   * a bouncing white square, easy to follow by eye;
//   * the frame number as 32 black/white blocks across the top 16 rows (bit 0 on the left), so a receiver can read
//     back which frame it got, for loss and latency tests;
//   * when the picture was made, as the wall clock's milliseconds (low 32 bits), in the same blocks on the next 16
//     rows: a browser on the same Mac reads it back and knows how long that picture took to reach its screen;
//   * with PERCH_SYNTHETIC_BUSY=1 in the environment, noise that changes every frame across the lower half: as hard
//     to compress as scrolling text or a video, so every frame is as big as the bitrate allows (for the latency
//     bench, where the plain pattern's small frames say nothing about pacing);
//   * with PERCH_SYNTHETIC_STILL=1, the same noise on every frame and no scrolling: a desktop nobody touches, one big
//     first picture and next to nothing after it;
//   * with PERCH_SYNTHETIC_PAGES=1, a still page of finer noise that is another one every 90 pictures: somebody
//     changing pages or windows, one big picture each time;
//   * with PERCH_SYNTHETIC_TEXT=1, a still page as dense as small print: a first picture so big that rate control throws it
//     away at low rates, which none of the others is;
//   * with PERCH_SYNTHETIC_READING=1, eight seconds of STILL and three of BUSY, over and over: somebody who reads and scrolls.
import Foundation
import CoreVideo

public final class SyntheticVideoSource {
    public let width: Int
    public let height: Int
    private var pool: CVPixelBufferPool?

    private let alwaysBusy = ProcessInfo.processInfo.environment["PERCH_SYNTHETIC_BUSY"] == "1"
    private let alwaysStill = ProcessInfo.processInfo.environment["PERCH_SYNTHETIC_STILL"] == "1"
    private let reading = ProcessInfo.processInfo.environment["PERCH_SYNTHETIC_READING"] == "1"
    private var readingSince: Date?
    private let pages = ProcessInfo.processInfo.environment["PERCH_SYNTHETIC_PAGES"] == "1"
    private let text = ProcessInfo.processInfo.environment["PERCH_SYNTHETIC_TEXT"] == "1"
    private var noise: UInt32 = 0x1234_5678

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
        let attrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey: width,
            kCVPixelBufferHeightKey: height,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary, // IOSurface-backed: no copy into VideoToolbox
        ]
        CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &pool)
    }

    /// Width of one frame-counter block.
    public static func counterBlock(width: Int) -> Int { max(width / 32, 1) }

    public func makeFrame(index: Int) -> CVPixelBuffer? {
        guard let pool else { return nil }
        var out: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &out) == kCVReturnSuccess, let pb = out else { return nil }
        CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, .shouldPropagate)
        CVPixelBufferLockBaseAddress(pb, [])
        defer { CVPixelBufferUnlockBaseAddress(pb, []) }

        var scrolls = false
        if reading {
            let since = readingSince ?? Date()
            readingSince = since
            scrolls = Date().timeIntervalSince(since).truncatingRemainder(dividingBy: 11) >= 8
        }
        let busy = alwaysBusy || scrolls, still = alwaysStill || (reading && !scrolls)
        let shift = still || pages || text ? 0 : index * 4
        if still || text { noise = 0x1234_5678 }
        if pages { noise = 0x1234_5678 &+ UInt32(truncatingIfNeeded: index / 90) &* 7919 }
        let grain = pages ? 8 : 16
        let box = max(min(width, height) / 8, 16)
        let bx = bounce(still || text ? 0 : index * 7, range: width - box)
        let by = bounce(still || text ? 0 : index * 5, range: height - box)
        let block = Self.counterBlock(width: width)
        let counter = UInt32(truncatingIfNeeded: index)
        let madeAt = UInt32(truncatingIfNeeded: Int64(Date().timeIntervalSince1970 * 1000))

        // Luma: video range is 16 (black) to 235 (white).
        let yBase = CVPixelBufferGetBaseAddressOfPlane(pb, 0)!.assumingMemoryBound(to: UInt8.self)
        let yStride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
        for y in 0..<height {
            let row = yBase + y * yStride
            if y < 32 {
                let bits = y < 16 ? counter : madeAt
                for x in 0..<width { row[x] = (bits >> UInt32(min(x / block, 31))) & 1 == 1 ? 235 : 16 }
                continue
            }
            if text {
                // Strokes two pixels wide on every second line, half of its width.
                if y % 32 >= 12 { memset(row, 40, width); continue }
                if y % 2 == 1 { memcpy(row, row - yStride, width); continue }
                for x in stride(from: 0, to: width - 1, by: 2) {
                    noise ^= noise << 13; noise ^= noise >> 17; noise ^= noise << 5
                    let v: UInt8 = x < width / 2 && x % 8 < 6 && noise >> 30 == 0 ? 210 : 40
                    row[x] = v; row[x + 1] = v
                }
                continue
            }
            let inBoxRow = y >= by && y < by + box
            if (busy || still || pages) && y >= height / 2 {
                // 16-pixel blocks of a new grey each frame: nothing to predict from the last frame, but each block
                // is flat, so it compresses about as well as real busy content instead of not at all.
                if y % grain == 0 || y == height / 2 {
                    for bxi in 0..<((width + grain - 1) / grain) {
                        noise ^= noise << 13; noise ^= noise >> 17; noise ^= noise << 5
                        let v = UInt8(16 + noise % 220)
                        for x in (bxi * grain)..<min(width, (bxi + 1) * grain) { row[x] = v }
                    }
                } else {
                    let above = row - yStride
                    for x in 0..<width { row[x] = above[x] }
                }
                continue
            }
            for x in 0..<width {
                row[x] = inBoxRow && x >= bx && x < bx + box ? 235 : UInt8(16 + (x + y + shift) % 220)
            }
        }
        // Chroma: interleaved Cb/Cr at half resolution, 16–240 with 128 as grey.
        let cBase = CVPixelBufferGetBaseAddressOfPlane(pb, 1)!.assumingMemoryBound(to: UInt8.self)
        let cStride = CVPixelBufferGetBytesPerRowOfPlane(pb, 1)
        for y in 0..<(height / 2) {
            let row = cBase + y * cStride
            let grey = y * 2 < 32 || (y * 2 >= by && y * 2 < by + box)
            for x in 0..<(width / 2) {
                if grey && (y * 2 < 32 || (x * 2 >= bx && x * 2 < bx + box)) {
                    row[x * 2] = 128; row[x * 2 + 1] = 128
                } else {
                    row[x * 2] = UInt8(16 + (x + shift / 2) % 224)
                    row[x * 2 + 1] = UInt8(240 - (y + shift / 2) % 224)
                }
            }
        }
        return pb
    }

    private func bounce(_ t: Int, range: Int) -> Int {
        guard range > 0 else { return 0 }
        let m = t % (2 * range)
        return m < range ? m : 2 * range - m
    }
}

/// A 440 Hz sine, the same in both channels, as 48 kHz interleaved Float32 stereo.
public final class ToneGenerator {
    public let frequency: Double
    public let amplitude: Float
    private var phase = 0.0

    public init(frequency: Double = 440, amplitude: Float = 0.2) {
        self.frequency = frequency
        self.amplitude = amplitude
    }

    public func next(frames: Int) -> [Float] {
        var out = [Float](repeating: 0, count: frames * 2)
        let step = 2 * Double.pi * frequency / Double(OpusEncoder.sampleRate)
        for i in 0..<frames {
            let v = amplitude * Float(sin(phase))
            out[2 * i] = v
            out[2 * i + 1] = v
            phase += step
            if phase > 2 * Double.pi { phase -= 2 * Double.pi }
        }
        return out
    }
}
