// The Mac's mouse pointer, for a viewer that draws it itself. In the picture it follows a phone's finger a whole round trip
// late (55 to 129 ms on a phone network); drawn by the viewer it moves with the finger, and the picture doesn't change for it.
// While a capture leaves the pointer out ("pointer": false), this tells the host what it looks like and where it is:
//   {"e":"pointer-shape","n":3,"w","h","hx","hy" (points),"sw","sh" (the shown part of the screen, points),"png":base64}
//   {"e":"pointer-shape","n":0}                      hidden
//   {"e":"pointer-at","x":0…1,"y":0…1}               where it is in the shown part
// `png` comes only the first time a shape is seen; after that `n` names it. Main thread.
import AppKit
import PerchCore

final class PointerWatch {
    var onEvent: (([String: Any]) -> Void)?
    /// The part of the screen in the picture (global points, top-left origin): what the viewer's positions map onto.
    var bounds: () -> CGRect = { .zero }

    private static let every = 33                    // ms
    private static let mostShapes = 64, mostBytes = 48_000
    private let synthetic: Bool
    private var timer: DispatchSourceTimer?
    private var seen: [Data: Int] = [:]
    private var next = 1
    private var seed: Int32?
    private var shape: [String: Any]?                // the last sent, without its png
    private var at: CGPoint?

    /// Counts up with every change of the pointer's shape: asked 30 times a second it costs nothing, the image 0.2 ms.
    private typealias Seed = @convention(c) () -> Int32
    private typealias Visible = @convention(c) () -> Int32
    private static func symbol<T>(_ name: String, as: T.Type) -> T? {
        dlsym(UnsafeMutableRawPointer(bitPattern: -2), name).map { unsafeBitCast($0, to: T.self) }
    }
    private let currentSeed = symbol("CGSCurrentCursorSeed", as: Seed.self)
    private let isVisible = symbol("CGCursorIsVisible", as: Visible.self)

    /// How much larger the pointer is on screen than its image says (System Settings > Accessibility > Display > Pointer size):
    /// NSCursor.currentSystem gives the plain size whatever is set there (macOS 15, December 2026).
    var scale: () -> Double = {
        let set = CFPreferencesCopyAppValue("mouseDriverCursorSize" as CFString, "com.apple.universalaccess" as CFString) as? Double
        return min(max(set ?? 1, 1), 4)
    }

    init(synthetic: Bool) { self.synthetic = synthetic }

    var isRunning: Bool { timer != nil }

    /// Starts afresh: the viewer may be a new one, and knows no shape yet.
    func start() {
        stop()
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now(), repeating: .milliseconds(Self.every), leeway: .milliseconds(5))
        t.setEventHandler { [weak self] in self?.look() }
        t.resume()
        timer = t
    }

    func stop() {
        timer?.cancel()
        timer = nil
        seen = [:]; next = 1; seed = nil; shape = nil; at = nil
    }

    func look() {
        let b = bounds()
        guard b.width > 0, b.height > 0 else { return }
        lookAtShape(b)
        let p = synthetic ? CGPoint(x: b.midX, y: b.midY) : CGEvent(source: nil)?.location
        guard let p, p != at else { return }
        at = p
        onEvent?(["e": "pointer-at", "x": Self.round4((p.x - b.minX) / b.width), "y": Self.round4((p.y - b.minY) / b.height)])
    }

    private func lookAtShape(_ b: CGRect) {
        if !synthetic, let isVisible, isVisible() == 0 { return tell(["e": "pointer-shape", "n": 0]) }
        let now = synthetic ? 1 : currentSeed?()
        if let now, now == seed, let s = shape, s["n"] as? Int != 0, s["sw"] as? Double == b.width, s["sh"] as? Double == b.height { return }
        let k = scale()
        guard let c = synthetic ? NSCursor.arrow : NSCursor.currentSystem, let rep = Self.sharp(c.image, times: k), let raw = rep.tiffRepresentation else { return }
        seed = now
        var png: Data?
        let n: Int
        if let known = seen[raw] { n = known } else {
            guard let made = rep.representation(using: .png, properties: [:]), made.count <= Self.mostBytes else { return }
            if seen.count >= Self.mostShapes { seen = [:] } // (an animated one: numbers go on, so none is mistaken for another)
            n = next
            next += 1
            seen[raw] = n
            png = made
        }
        tell(["e": "pointer-shape", "n": n, "w": Double(c.image.size.width) * k, "h": Double(c.image.size.height) * k,
              "hx": Double(c.hotSpot.x) * k, "hy": Double(c.hotSpot.y) * k, "sw": Double(b.width), "sh": Double(b.height)], png: png)
    }

    /// Twice the size in points is sharp on any phone. macOS's own come up to ten times (the arrow: 13 KB, for 2).
    static func sharp(_ image: NSImage, times k: Double = 1) -> NSBitmapImageRep? {
        let reps = image.representations.compactMap { $0 as? NSBitmapImageRep }.sorted { $0.pixelsWide < $1.pixelsWide }
        return reps.first { Double($0.pixelsWide) >= 2 * k * Double(image.size.width) } ?? reps.last
            ?? image.tiffRepresentation.flatMap { NSBitmapImageRep(data: $0) }
    }

    private func tell(_ e: [String: Any], png: Data? = nil) {
        if let shape, NSDictionary(dictionary: shape).isEqual(to: e) { return }
        shape = e
        var e = e
        if let png { e["png"] = png.base64EncodedString() }
        onEvent?(e)
    }

    static func round4(_ v: Double) -> Double { (v * 10_000).rounded() / 10_000 }
}
