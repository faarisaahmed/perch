// The menu bar icon, drawn in code from the same shapes as site/img/icon.svg: the singing finch (its tail a little
// shorter, to fit the menu bar). It is a template image, so macOS tints it to match a light or dark menu bar. While a
// viewer is connected the bird sings: its beak opens and its three notes show, so a glance at the menu bar says someone
// is watching. Quiet, it is just the bird.
import AppKit

enum MenuIcon {
    enum Style { case idle, connected }

    /// The quiet bird is narrower; the singing one is wider by its notes. Each is the drawing's width and half a point
    /// (draw() starts the tail half a point in): the shut beak reaches x 101 (20.3 pt), the outer note's round end
    /// x 124.5 (26.0 pt). At 20 and 25 the beak's tip and the outer note were cut off on the right.
    static func size(_ style: Style) -> NSSize { NSSize(width: style == .connected ? 27 : 21, height: 18) }

    static func image(_ style: Style) -> NSImage {
        let img = NSImage(size: size(style), flipped: true) { rect in
            draw(style, in: rect)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = style == .connected ? "Perch, viewer connected" : "Perch"
        return img
    }

    /// Draws in the SVG drawing's units (y down). The bird spans x 20–102, y 13–57 there, its notes out to x 124.5.
    private static func draw(_ style: Style, in rect: NSRect) {
        let scale: CGFloat = 0.244
        let t = NSAffineTransform()
        t.translateX(by: rect.minX + 0.5 - 20 * scale, yBy: rect.midY - 35 * scale)
        t.scale(by: scale)
        t.concat()
        NSColor.black.set()
        let p = { (x: CGFloat, y: CGFloat) in NSPoint(x: x, y: y) }

        // Tail.
        let tail = NSBezierPath()
        tail.move(to: p(52, 40)); tail.line(to: p(22, 47)); tail.line(to: p(24.5, 50.5)); tail.line(to: p(21, 53)); tail.line(to: p(50, 48))
        tail.close(); tail.fill()
        // Body and head.
        let body = NSBezierPath()
        body.move(to: p(92, 24))
        body.curve(to: p(77, 14), controlPoint1: p(90, 17), controlPoint2: p(83, 13))
        body.curve(to: p(62, 26), controlPoint1: p(70, 15), controlPoint2: p(66, 20))
        body.curve(to: p(44, 41.6), controlPoint1: p(56, 33), controlPoint2: p(50, 37))
        body.curve(to: p(64, 56.6), controlPoint1: p(47, 49.6), controlPoint2: p(56, 56.6))
        body.curve(to: p(90, 37.6), controlPoint1: p(76, 55.6), controlPoint2: p(86, 47.6))
        body.curve(to: p(92, 29.6), controlPoint1: p(91, 34.6), controlPoint2: p(92, 31.6))
        body.close(); body.fill()
        // Beak: shut, or open in song.
        let beak = NSBezierPath()
        if style == .connected {
            beak.move(to: p(91, 21.5)); beak.line(to: p(101.5, 19)); beak.line(to: p(92, 26)); beak.close()
            beak.move(to: p(92, 27)); beak.line(to: p(100.5, 31.5)); beak.line(to: p(91, 30.5)); beak.close()
        } else {
            beak.move(to: p(91, 22)); beak.line(to: p(101, 26.5)); beak.line(to: p(91, 31)); beak.close()
        }
        beak.fill()
        // The notes.
        if style == .connected {
            for r: CGFloat in [9, 16, 23] {
                let note = NSBezierPath()
                note.appendArc(withCenter: p(99, 26), radius: r, startAngle: -40, endAngle: 40, clockwise: false)
                note.lineWidth = 5
                note.lineCapStyle = .round
                note.stroke()
            }
        }
        // The eye is a hole.
        NSGraphicsContext.current?.compositingOperation = .destinationOut
        NSBezierPath(ovalIn: NSRect(x: 83 - 3.4, y: 22 - 3.4, width: 6.8, height: 6.8)).fill()
        NSGraphicsContext.current?.compositingOperation = .sourceOver
    }

    /// Writes each style at 1x, 2x and 4x, dark on light and light on dark the way macOS tints it, for review.
    static func render(to dir: String) throws {
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        for (style, name) in [(Style.idle, "idle"), (.connected, "connected")] {
            for scale in [1, 2, 4] {
                for (bg, fg, tone) in [(NSColor.white, NSColor.black, "light"), (NSColor(white: 0.15, alpha: 1), NSColor.white, "dark")] {
                    let sz = size(style)
                    let px = Int(sz.width) * scale
                    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px + 8 * scale, pixelsHigh: Int(sz.height) * scale + 4 * scale,
                                                     bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                     colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { continue }
                    rep.size = NSSize(width: sz.width + 8, height: sz.height + 4)
                    NSGraphicsContext.saveGraphicsState()
                    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                    bg.setFill()
                    NSRect(origin: .zero, size: rep.size).fill()
                    // Tint the template the way the menu bar does: fill with the colour, masked by the icon.
                    let tinted = NSImage(size: sz, flipped: false) { r in
                        image(style).draw(in: r)
                        fg.set()
                        r.fill(using: .sourceAtop)
                        return true
                    }
                    tinted.draw(in: NSRect(x: 4, y: 2, width: sz.width, height: sz.height))
                    NSGraphicsContext.restoreGraphicsState()
                    let path = (dir as NSString).appendingPathComponent("menu-\(name)-\(tone)@\(scale)x.png")
                    try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
                }
            }
        }
    }
}
