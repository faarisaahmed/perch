// What size to capture and encode at, and the sane ranges for the host's capture settings.
import Foundation

public struct CaptureRequest: Equatable {
    public var displayID: UInt32?
    public var maxEdge: Int
    public var fps: Int
    public var kbps: Int
    public var audio: Bool
    /// Show only this window (the picture follows it) instead of the whole display.
    public var window: UInt32?
    /// Nothing at all once that window or display is gone, rather than another: only guests are watching.
    public var only: Bool = false
    /// H.264 Constrained High (every viewer's browser agreed to it) rather than Constrained Baseline.
    public var high: Bool = false
    /// HEVC (every viewer decodes it in hardware, over the relay); High where this Mac can't make it.
    public var hevc: Bool = false
    /// The coarsest quantiser the encoder may use (detail first: it drops frames instead), or nil for no limit.
    public var maxQP: Int?
    /// The mouse pointer in the picture. Left out for a viewer that draws it itself (PointerWatch).
    public var pointer: Bool = true

    public init(displayID: UInt32? = nil, maxEdge: Int = 1920, fps: Int = 30, kbps: Int = 5000, audio: Bool = true,
                window: UInt32? = nil) {
        self.displayID = displayID; self.maxEdge = maxEdge; self.fps = fps; self.kbps = kbps; self.audio = audio
        self.window = window
    }

    /// Reads a `capture` command, clamping each value into a range the encoder handles well.
    public init(command c: [String: Any]) {
        displayID = JSONValue.number(c["display"]).flatMap { $0 >= 0 && $0 <= Double(UInt32.max) ? UInt32($0) : nil }
        maxEdge = CaptureSizing.clampEdge(JSONValue.int(c["maxEdge"]) ?? 1920)
        fps = CaptureSizing.clampFps(JSONValue.int(c["fps"]) ?? 30)
        kbps = CaptureSizing.clampKbps(JSONValue.int(c["kbps"]) ?? 5000)
        audio = JSONValue.bool(c["audio"]) ?? true
        window = JSONValue.number(c["window"]).flatMap { $0 >= 1 && $0 <= Double(UInt32.max) ? UInt32($0) : nil }
        only = JSONValue.bool(c["only"]) ?? false
        high = JSONValue.string(c["profile"]) == "high"
        hevc = JSONValue.string(c["profile"]) == "hevc"
        maxQP = JSONValue.int(c["maxQp"]).map(CaptureSizing.clampQP)
        pointer = JSONValue.bool(c["pointer"]) ?? true
    }
}

public enum CaptureSizing {
    /// H.264 level 5.2 tops out around 4096 pixels wide; nothing Perch sends needs more.
    public static func clampEdge(_ v: Int) -> Int { min(max(v, 160), 4096) }
    public static func clampFps(_ v: Int) -> Int { min(max(v, 1), 60) }
    /// The least time between two pictures to ask ScreenCaptureKit for, in microseconds. A little less than 1/fps: asked
    /// for exactly 1/60 s on a 60 Hz screen, it skips every refresh that comes a hair early (56 pictures a second instead
    /// of 60, and 29 instead of 30). On a 120 Hz screen the refresh in between is still far too early to count.
    public static func leastGapMicros(fps: Int) -> Int { 1_000_000 / clampFps(fps) - 2_500 }
    /// VideoToolbox misbehaves with an AverageBitRate of 0, and below ~100 kbit/s nothing is readable anyway.
    public static func clampKbps(_ v: Int) -> Int { min(max(v, 100), 50_000) }
    /// What the sound may take, in kbit/s: 64, or 24 (still clear) while the picture has so little that the sound would
    /// be a large part of the link. Between the two it stays as it was.
    public static func audioKbps(video: Int, was: Int) -> Int { video < 350 ? 24 : video >= 500 ? 64 : was }
    /// H.264 quantisers run 0–51; below 18 the encoder would spend bits on detail nobody can see.
    public static func clampQP(_ v: Int) -> Int { min(max(v, 18), 51) }

    /// The encoded size for a display of pixelWidth × pixelHeight: the longest edge at most maxEdge, the display's
    /// shape kept, both sides even (4:2:0 video needs that), and never bigger than the display itself.
    public static func outputSize(pixelWidth: Int, pixelHeight: Int, maxEdge: Int) -> (width: Int, height: Int) {
        let pw = max(pixelWidth, 2), ph = max(pixelHeight, 2)
        // Whole-number arithmetic, so 2940 px scaled to 1920 really is 1920 (floating point gives 1919.99...).
        let longest = max(pw, ph), edge = min(max(maxEdge, 2), longest)
        let w = (pw * edge / longest) & ~1
        let h = (ph * edge / longest) & ~1
        return (max(w, 2), max(h, 2))
    }
}
