// Turns the viewer's input messages (docs/PROTOCOL.md, "Input and pointer channels") into the Quartz events to post.
//
// Planning is kept apart from posting so the same plan can be posted for real (InputPoster), reported back in
// --echo-input mode, or checked by the self-test, and so that what the tests verify is exactly what would be posted.
// The planner remembers which keys and buttons are held, so a viewer that disappears mid-drag or mid-shortcut can
// have everything released ("rel", a session ending, the host restarting).
import Foundation
import CoreGraphics
import AppKit // NSEvent: the Mac's special keys (volume, brightness, media) are "system defined" events

public enum MouseButton: Int {
    case left = 0, middle = 1, right = 2
}

/// The parts of a trackpad gesture, as IOKit numbers them in the event (IOHIDEventPhaseBits).
public enum GesturePhase: Int64 { case began = 1, changed = 2, ended = 4 }

/// CGEventFlags bits, as plain numbers so plans stay simple values.
public enum EventFlags {
    public static let capsLock: UInt64 = 0x0001_0000
    public static let shift: UInt64 = 0x0002_0000
    public static let control: UInt64 = 0x0004_0000
    public static let option: UInt64 = 0x0008_0000
    public static let command: UInt64 = 0x0010_0000
    public static let numericPad: UInt64 = 0x0020_0000
    public static let help: UInt64 = 0x0040_0000
    public static let secondaryFn: UInt64 = 0x0080_0000
    /// Every bit the planner decides; anything else CoreGraphics puts in an event's flags is left alone.
    public static let managed: UInt64 = 0x00FF_0000 | 0x2000 | 0x7F

    /// The protocol's modifier bitmask (1 shift, 2 ctrl, 4 alt, 8 meta) as event flags.
    public static func from(bitmask m: Int) -> UInt64 {
        var f: UInt64 = 0
        if m & 1 != 0 { f |= shift }
        if m & 2 != 0 { f |= control }
        if m & 4 != 0 { f |= option }
        if m & 8 != 0 { f |= command }
        return f
    }
}

public struct PlannedEvent: Equatable {
    public enum Kind: Equatable {
        case move(drag: MouseButton?)
        case down(MouseButton)
        case up(MouseButton)
        /// CGEvent wheel deltas in pixels: wheel1 vertical, wheel2 horizontal (positive = content moves down/right).
        case scroll(wheel1: Int32, wheel2: Int32)
        case keyDown(UInt16, autorepeat: Bool)
        case keyUp(UInt16)
        /// A modifier key changing; `down` is whether it is now held.
        case flagsChanged(UInt16, down: Bool)
        /// Text typed as Unicode, at most 20 UTF-16 units (the most one keyboard event can carry).
        case text(String)
        /// A pinch on a trackpad: how much bigger (0.02: 2%) since the last one, and which part of the pinch it is.
        case magnify(Double, GesturePhase)
        /// One of the Mac's special keys (volume, brightness, media), pressed or let go: an NX key type.
        case system(Int32, down: Bool)
    }

    public var kind: Kind
    /// Global display coordinates in points (top-left origin), for mouse and scroll events.
    public var point: CGPoint
    public var clickState: Int
    public var flags: UInt64
    /// How far a move went, in points. Games and 3D apps read this rather than the position (and keep reading it at
    /// the edge of the screen, where the position stops changing).
    public var delta: CGVector = .zero
    /// The viewer sent the movement itself (its mouse is captured), so tests see it.
    public var explicitDelta = false

    public init(_ kind: Kind, point: CGPoint = .zero, clickState: Int = 0, flags: UInt64 = 0) {
        self.kind = kind; self.point = point; self.clickState = clickState; self.flags = flags
    }

    /// The Mac's special keys by name (IOKit's NX_KEYTYPE_* numbers). Only the silent ones: nothing a viewer
    /// presses can change the Mac's volume, unmute it or start something playing.
    public static let systemKeys: [String: Int32] = [
        "brightnessUp": 2, "brightnessDown": 3, "keyboardLightUp": 21, "keyboardLightDown": 22,
    ]
    static func systemKeyName(_ k: Int32) -> String? { systemKeys.first(where: { $0.value == k })?.key }

    /// ⌘⌥Esc going down (not its repeats, nor with ⇧ or ⌃): the Mac's Force Quit window, which the app opens itself.
    public var isForceQuit: Bool {
        guard case .keyDown(0x35, autorepeat: false) = kind else { return false }
        let all = EventFlags.command | EventFlags.option | EventFlags.shift | EventFlags.control
        return flags & all == EventFlags.command | EventFlags.option
    }

    /// How --echo-input reports the event, so tests can check exactly what would have been posted.
    public var json: [String: Any] {
        let x = (Double(point.x) * 100).rounded() / 100, y = (Double(point.y) * 100).rounded() / 100
        switch kind {
        case .move(let drag):
            var j: [String: Any] = ["type": drag.map { "\(Self.name($0))MouseDragged" } ?? "mouseMoved", "x": x, "y": y, "flags": flags]
            if explicitDelta { j["dx"] = (Double(delta.dx) * 100).rounded() / 100; j["dy"] = (Double(delta.dy) * 100).rounded() / 100 }
            return j
        case .down(let b):
            return ["type": "\(Self.name(b))MouseDown", "button": b.rawValue, "x": x, "y": y, "click": clickState, "flags": flags]
        case .up(let b):
            return ["type": "\(Self.name(b))MouseUp", "button": b.rawValue, "x": x, "y": y, "click": clickState, "flags": flags]
        case .scroll(let w1, let w2):
            return ["type": "scrollWheel", "wheel1": Int(w1), "wheel2": Int(w2), "x": x, "y": y, "flags": flags]
        case .magnify(let by, let phase):
            return ["type": "magnify", "by": by, "phase": "\(phase)", "x": x, "y": y, "flags": flags]
        case .keyDown(let k, let rep):
            return ["type": "keyDown", "keyCode": Int(k), "repeat": rep, "flags": flags]
        case .keyUp(let k):
            return ["type": "keyUp", "keyCode": Int(k), "flags": flags]
        case .flagsChanged(let k, let down):
            return ["type": "flagsChanged", "keyCode": Int(k), "down": down, "flags": flags]
        case .text(let s):
            return ["type": "text", "s": s]
        case .system(let k, let down):
            return ["type": "systemKey", "key": PlannedEvent.systemKeyName(k) ?? String(k), "down": down]
        }
    }

    // Quartz names: the middle button is one of the "other" buttons.
    private static func name(_ b: MouseButton) -> String {
        switch b { case .left: return "left"; case .right: return "right"; case .middle: return "other" }
    }
}

public final class InputPlanner {
    /// Global bounds (points) of the display the viewer sees; normalized coordinates map onto it.
    public var bounds: CGRect
    public private(set) var heldButtons: [MouseButton] = []
    public private(set) var heldKeys: Set<UInt16> = []
    /// Shift/Control/Option/Command as the viewer last reported them.
    private var modifierFlags: UInt64 = 0
    private var cursor: CGPoint?
    /// Fractions of a pixel left over from earlier scrolls (phones and trackpads send fractional deltas).
    private var scrollRemainder = (x: 0.0, y: 0.0)

    /// A pinch has begun and not ended.
    private var pinching = false

    public static let maxText = 256
    public static let maxClicks = 10

    /// Where the keyboard layout in use has each letter (KeyLayout), for shortcuts that mean the letter ("l").
    public var letterKeys: [String: UInt16] = [:]
    /// The last one pressed, and its key: it is let go there, even if the layout has changed since.
    private var letterDown: (letter: String, key: UInt16)?

    public init(bounds: CGRect) { self.bounds = bounds }

    public var isHoldingAnything: Bool { !heldButtons.isEmpty || !heldKeys.isEmpty || pinching }

    public func plan(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let t = JSONValue.string(msg["t"]) else { return [] }
        switch t {
        case "m": return planMove(msg)
        case "b": return planButton(msg)
        case "w": return planScroll(msg)
        case "z": return planPinch(msg)
        case "k": return planKey(msg)
        case "txt": return planText(msg)
        case "rel": return releaseAll()
        case "sys": return planSystemKey(msg)
        default: return []
        }
    }

    /// Lets go of every held button and key: buttons first (ending any drag where it is), then ordinary keys,
    /// then modifiers.
    public func releaseAll() -> [PlannedEvent] {
        var out: [PlannedEvent] = []
        let p = cursor ?? CGPoint(x: bounds.midX, y: bounds.midY)
        if pinching { pinching = false; out.append(PlannedEvent(.magnify(0, .ended), point: p, flags: currentFlags)) }
        for b in heldButtons.reversed() {
            out.append(PlannedEvent(.up(b), point: p, clickState: 1, flags: currentFlags))
        }
        heldButtons = []
        for k in heldKeys.sorted() where KeyMap.modifier(for: k) == nil {
            heldKeys.remove(k)
            out.append(PlannedEvent(.keyUp(k), flags: currentFlags | Self.extraFlags(k)))
        }
        for k in heldKeys.sorted() {
            heldKeys.remove(k)
            modifierFlags = flagsFromHeldModifiers()
            out.append(PlannedEvent(.flagsChanged(k, down: false), flags: currentFlags))
        }
        modifierFlags = 0
        return out
    }

    // MARK: pointer

    private func point(_ msg: [String: Any]) -> CGPoint? {
        guard let x = JSONValue.number(msg["x"]), let y = JSONValue.number(msg["y"]),
              bounds.width > 0, bounds.height > 0 else { return nil }
        let nx = min(max(x, 0), 1), ny = min(max(y, 0), 1)
        // Stay one point inside the right/bottom edge: that coordinate already belongs to the next display.
        let px = min(bounds.minX + nx * bounds.width, bounds.maxX - 1)
        let py = min(bounds.minY + ny * bounds.height, bounds.maxY - 1)
        return CGPoint(x: px, y: py)
    }

    /// The button a move counts as dragging with, following Quartz's priority when several are held.
    private var dragButton: MouseButton? {
        if heldButtons.contains(.left) { return .left }
        if heldButtons.contains(.right) { return .right }
        return heldButtons.first
    }

    private func planMove(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let p = point(msg) else { return [] }
        let before = cursor
        cursor = p
        var e = PlannedEvent(.move(drag: dragButton), point: p, flags: currentFlags)
        if let dx = JSONValue.number(msg["dx"]), let dy = JSONValue.number(msg["dy"]) {
            // A captured mouse: the movement as the viewer measured it (fractions of the picture), even where the
            // position is pinned at the screen's edge.
            e.delta = CGVector(dx: min(max(dx, -1), 1) * bounds.width, dy: min(max(dy, -1), 1) * bounds.height)
            e.explicitDelta = true
        } else if let b = before {
            e.delta = CGVector(dx: p.x - b.x, dy: p.y - b.y)
        }
        return [e]
    }

    /// Buttons and scrolls carry their own position; if the pointer isn't there yet (a lost or late move), move it
    /// first so hover state and the click target are right.
    private func moveIfNeeded(to p: CGPoint, into out: inout [PlannedEvent]) {
        if cursor != p {
            cursor = p
            out.append(PlannedEvent(.move(drag: dragButton), point: p, flags: currentFlags))
        }
    }

    private func planButton(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let p = point(msg), let raw = JSONValue.int(msg["b"]), let b = MouseButton(rawValue: raw),
              let down = JSONValue.bool(msg["d"]) else { return [] }
        var out: [PlannedEvent] = []
        moveIfNeeded(to: p, into: &out)
        let clicks = min(max(JSONValue.int(msg["n"]) ?? 1, 1), Self.maxClicks)
        if down {
            if !heldButtons.contains(b) { heldButtons.append(b) }
            out.append(PlannedEvent(.down(b), point: p, clickState: clicks, flags: currentFlags))
        } else {
            heldButtons.removeAll { $0 == b }
            out.append(PlannedEvent(.up(b), point: p, clickState: clicks, flags: currentFlags))
        }
        return out
    }

    private func planScroll(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let p = point(msg) else { return [] }
        let dx = JSONValue.number(msg["dx"]) ?? 0, dy = JSONValue.number(msg["dy"]) ?? 0
        var out: [PlannedEvent] = []
        moveIfNeeded(to: p, into: &out)
        // DOM: positive dy means the page moves up (the user scrolls down). Quartz: positive wheel1 means content
        // moves down. Browsers on a Mac compute deltaY = -wheel delta, so negating gives the same scroll a browser
        // window would have done with these deltas.
        let limit = 10_000.0
        let ty = scrollRemainder.y - min(max(dy, -limit), limit)
        let tx = scrollRemainder.x - min(max(dx, -limit), limit)
        let w1 = ty.rounded(.towardZero), w2 = tx.rounded(.towardZero)
        scrollRemainder = (x: tx - w2, y: ty - w1)
        if w1 != 0 || w2 != 0 {
            out.append(PlannedEvent(.scroll(wheel1: Int32(w1), wheel2: Int32(w2)), point: p, flags: currentFlags))
        }
        return out
    }

    /// A pinch on the viewer's touchpad, passed on as one on a trackpad here: the app under the pointer zooms its page,
    /// picture or map smoothly, around the pointer. It begins with the first message and ends with one that says so.
    private func planPinch(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let p = point(msg) else { return [] }
        let by = min(max(JSONValue.number(msg["dz"]) ?? 0, -0.5), 1), end = JSONValue.bool(msg["end"]) == true
        var out: [PlannedEvent] = []
        if by != 0 {
            moveIfNeeded(to: p, into: &out)
            if !pinching { pinching = true; out.append(PlannedEvent(.magnify(0, .began), point: p, flags: currentFlags)) }
            out.append(PlannedEvent(.magnify(by, .changed), point: p, flags: currentFlags))
        }
        if end && pinching {
            pinching = false
            out.append(PlannedEvent(.magnify(0, .ended), point: cursor ?? p, flags: currentFlags))
        }
        return out
    }

    // MARK: keyboard

    private func planKey(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let code = JSONValue.string(msg["c"]), let down = JSONValue.bool(msg["d"]) else { return [] }
        modifierFlags = EventFlags.from(bitmask: JSONValue.int(msg["m"]) ?? 0)
        var letter: UInt16?
        if JSONValue.int(msg["l"]) == 1, let name = JSONValue.string(msg["k"])?.lowercased() {
            letter = !down && letterDown?.letter == name ? letterDown?.key : letterKeys[name]
            letterDown = down ? letter.map { (name, $0) } : nil
        }
        guard let k = letter ?? KeyMap.keyCode(for: code) else {
            // A key with no US position (some layouts' extra keys, or a code the browser left empty): type the
            // character it produced instead.
            if down, let key = JSONValue.string(msg["k"]), key.count == 1,
               !key.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) {
                return [PlannedEvent(.text(key))]
            }
            return []
        }
        if let mod = KeyMap.modifier(for: k) {
            // Caps Lock toggles rather than being held, so it is never "released" by rel.
            if mod != .capsLock { if down { heldKeys.insert(k) } else { heldKeys.remove(k) } }
            var f = currentFlags
            if mod == .function && down { f |= EventFlags.secondaryFn }
            return [PlannedEvent(.flagsChanged(k, down: down), flags: f)]
        }
        var flags = currentFlags | Self.extraFlags(k)
        // The viewer's Caps Lock: it says "A" with no Shift held, and the Mac, told only of the key, typed "a". (Option makes capitals
        // of its own: ⌥Z is Ω.)
        if flags & (EventFlags.shift | EventFlags.control | EventFlags.command | EventFlags.option) == 0, let key = JSONValue.string(msg["k"]), key.count == 1, key != key.lowercased() {
            flags |= EventFlags.capsLock
        }
        if down {
            let repeated = heldKeys.contains(k)
            heldKeys.insert(k)
            return [PlannedEvent(.keyDown(k, autorepeat: repeated), flags: flags)]
        }
        heldKeys.remove(k)
        return [PlannedEvent(.keyUp(k), flags: flags)]
    }

    /// A special key pressed and let go at once.
    private func planSystemKey(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let name = JSONValue.string(msg["k"]), let k = PlannedEvent.systemKeys[name] else { return [] }
        return [PlannedEvent(.system(k, down: true)), PlannedEvent(.system(k, down: false))]
    }

    private func planText(_ msg: [String: Any]) -> [PlannedEvent] {
        guard let s = JSONValue.string(msg["s"]), !s.isEmpty else { return [] }
        return Self.textChunks(String(s.prefix(Self.maxText))).map { PlannedEvent(.text($0)) }
    }

    /// Splits text into pieces of at most `maxUnits` UTF-16 units without breaking a character (an emoji with skin
    /// tone, a flag) across two events.
    public static func textChunks(_ s: String, maxUnits: Int = 20) -> [String] {
        var chunks: [String] = []
        var current = "", units = 0
        func flush() { if !current.isEmpty { chunks.append(current); current = ""; units = 0 } }
        for ch in s {
            let n = ch.utf16.count
            if n > maxUnits {
                // One enormous character (long emoji sequences): split it between scalars, the best we can do.
                flush()
                for scalar in ch.unicodeScalars {
                    let su = String(scalar).utf16.count
                    if units + su > maxUnits { flush() }
                    current.unicodeScalars.append(scalar); units += su
                }
                flush()
                continue
            }
            if units + n > maxUnits { flush() }
            current.append(ch); units += n
        }
        flush()
        return chunks
    }

    private var currentFlags: UInt64 {
        var f = modifierFlags
        for k in heldKeys { f |= KeyMap.deviceFlag(for: k) }
        return f
    }

    private func flagsFromHeldModifiers() -> UInt64 {
        var f: UInt64 = 0
        for k in heldKeys {
            switch KeyMap.modifier(for: k) {
            case .shift: f |= EventFlags.shift
            case .control: f |= EventFlags.control
            case .option: f |= EventFlags.option
            case .command: f |= EventFlags.command
            default: break
            }
        }
        return f
    }

    private static func extraFlags(_ k: UInt16) -> UInt64 {
        (KeyMap.isKeypad(k) ? EventFlags.numericPad : 0) | (KeyMap.isFunctionLayer(k) ? EventFlags.secondaryFn : 0)
    }
}

/// Builds and posts the Quartz events for a plan. Only created when the app really performs input; --echo-input
/// never makes one, so tests can't post anything to the Mac they run on.
public final class InputPoster {
    private let source: CGEventSource?
    /// Stamped on every event Perch posts ("PERCH"), so the app can tell the viewer's keys from ones pressed at the
    /// Mac itself (the privacy curtain only lifts for the latter).
    public static let sourceMark: Int64 = 0x50_4552_4348

    public init() {
        source = CGEventSource(stateID: .hidSystemState)
        // By default, posting suppresses the Mac's own mouse and keyboard for a quarter second; someone sitting at
        // the Mac should never feel the remote viewer fighting them for the pointer.
        source?.localEventsSuppressionInterval = 0
    }

    public func post(_ plan: [PlannedEvent]) {
        for e in plan {
            for ev in events(for: e) {
                ev.setIntegerValueField(.eventSourceUserData, value: Self.sourceMark)
                ev.post(tap: .cghidEventTap)
            }
        }
    }

    /// The CGEvents for one planned event (two for text: key down and up). Creating them posts nothing.
    public func events(for e: PlannedEvent) -> [CGEvent] {
        func apply(_ ev: CGEvent, _ flags: UInt64) -> CGEvent {
            ev.flags = CGEventFlags(rawValue: (ev.flags.rawValue & ~EventFlags.managed) | flags)
            return ev
        }
        switch e.kind {
        case .move(let drag):
            let type: CGEventType
            switch drag {
            case nil: type = .mouseMoved
            case .left?: type = .leftMouseDragged
            case .right?: type = .rightMouseDragged
            case .middle?: type = .otherMouseDragged
            }
            guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: e.point,
                                   mouseButton: Self.cgButton(drag ?? .left)) else { return [] }
            ev.setIntegerValueField(.mouseEventDeltaX, value: Int64(e.delta.dx.rounded()))
            ev.setIntegerValueField(.mouseEventDeltaY, value: Int64(e.delta.dy.rounded()))
            return [apply(ev, e.flags)]
        case .down(let b), .up(let b):
            let isDown: Bool
            if case .down = e.kind { isDown = true } else { isDown = false }
            let type: CGEventType
            switch b {
            case .left: type = isDown ? .leftMouseDown : .leftMouseUp
            case .right: type = isDown ? .rightMouseDown : .rightMouseUp
            case .middle: type = isDown ? .otherMouseDown : .otherMouseUp
            }
            guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: e.point,
                                   mouseButton: Self.cgButton(b)) else { return [] }
            ev.setIntegerValueField(.mouseEventClickState, value: Int64(e.clickState))
            return [apply(ev, e.flags)]
        case .scroll(let w1, let w2):
            guard let ev = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                   wheel1: w1, wheel2: w2, wheel3: 0) else { return [] }
            ev.location = e.point
            return [apply(ev, e.flags)]
        case .magnify(let by, let phase):
            // What a trackpad's driver sends for a pinch: a gesture event (NSEventTypeGesture, 29) of the zoom kind
            // (kIOHIDEventTypeZoom, 8), with its amount and phase in fields CoreGraphics has no public names for.
            // AppKit gives it to apps as a .magnify event (the self-test checks that it still does).
            guard let ev = CGEvent(source: source), let type = CGEventType(rawValue: 29), let kind = CGEventField(rawValue: 110),
                  let amount = CGEventField(rawValue: 113), let phaseField = CGEventField(rawValue: 132) else { return [] }
            ev.type = type
            ev.setIntegerValueField(kind, value: 8)
            ev.setDoubleValueField(amount, value: by)
            ev.setIntegerValueField(phaseField, value: phase.rawValue)
            ev.location = e.point
            return [apply(ev, e.flags)]
        case .keyDown(let k, let rep):
            guard let ev = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: true) else { return [] }
            if rep { ev.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
            return [apply(ev, e.flags)]
        case .keyUp(let k):
            guard let ev = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: false) else { return [] }
            return [apply(ev, e.flags)]
        case .flagsChanged(let k, let down):
            // CoreGraphics makes a flagsChanged event for a modifier's virtual key code.
            guard let ev = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: down) else { return [] }
            ev.type = .flagsChanged
            return [apply(ev, e.flags)]
        case .system(let k, let down):
            // What a Mac keyboard's special keys send: a system-defined event, subtype 8 (aux control button), with
            // the key type in the high 16 bits of data1 and key down (0xA) or up (0xB) in the next byte.
            let state = down ? 0xA : 0xB
            let ns = NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)),
                                        timestamp: 0, windowNumber: 0, context: nil, subtype: 8,
                                        data1: (Int(k) << 16) | (state << 8), data2: -1)
            return ns?.cgEvent.map { [$0] } ?? []
        case .text(let s):
            // Typed text carries no modifiers: a held Command must not turn pasted words into shortcuts.
            let units = Array(s.utf16)
            var out: [CGEvent] = []
            for down in [true, false] {
                guard let ev = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                out.append(apply(ev, 0))
            }
            return out
        }
    }

    private static func cgButton(_ b: MouseButton) -> CGMouseButton {
        switch b { case .left: return .left; case .right: return .right; case .middle: return .center }
    }
}
