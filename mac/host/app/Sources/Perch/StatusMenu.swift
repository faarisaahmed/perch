// The menu bar item. Its contents come from the host's `status` command (state, Mac name, Setup link, settings,
// available update) and `session` command (who is connected); MenuModel decides what to show and this class only
// draws it. Choosing an item sends a `menu` event to the host, which owns the settings and answers with a fresh
// `status`. Main thread.
import AppKit
import PerchCore

final class StatusMenu: NSObject, NSMenuDelegate {
    /// A `menu` event action (pause, resume, disconnect, backup-on, ...).
    var onAction: ((String) -> Void)?
    var onOpenURL: ((URL) -> Void)?
    var onQuit: (() -> Void)?

    private let item: NSStatusItem
    private let menu = NSMenu()
    private var status: [String: Any] = [:]
    private var viewer: String?
    private var problem: String?
    private var shownConnected: Bool?

    override init() {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength) // the singing bird is wider than the quiet one
        super.init()
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        refresh()
    }

    func update(status s: [String: Any]) {
        status = s
        problem = nil
        refresh()
    }

    /// `viewer` nil means nobody is connected.
    func setSession(viewer v: String?) {
        viewer = v
        refresh()
    }

    /// Shown instead of the host's status while the host isn't running.
    func setProblem(_ text: String?) {
        problem = text
        refresh()
    }

    func remove() { NSStatusBar.system.removeStatusItem(item) }

    func menuNeedsUpdate(_ menu: NSMenu) { refresh() }

    private func refresh() {
        let model = MenuModel(status: status, viewer: viewer, problem: problem)
        if let button = item.button {
            if shownConnected != model.connected {
                shownConnected = model.connected
                button.image = MenuIcon.image(model.connected ? .connected : .idle)
                Log.shared.info("menu bar icon: \(model.connected ? "connected" : "idle")")
            }
            // Dimmed the way macOS shows an inactive menu extra.
            button.appearsDisabled = model.dimmed
            button.toolTip = model.tooltip
        }
        menu.removeAllItems()
        for entry in model.entries { menu.addItem(menuItem(entry, tone: model.tone)) }
    }

    private static func color(_ tone: MenuModel.Tone) -> NSColor {
        switch tone {
        // A plain, solid green: systemGreen is a pale mint in a dark menu.
        case .good: return NSColor(srgbRed: 0.16, green: 0.72, blue: 0.29, alpha: 1)
        case .attention: return .systemOrange
        case .idle: return .tertiaryLabelColor
        case .problem: return .systemRed
        }
    }

    /// Where a menu item's checkmark column starts.
    private static let inset: CGFloat = 14
    /// The header's dot, and the room it takes before the header's text (where the detail lines start too).
    private static let dotSize: CGFloat = 7
    private static let dotRoom: CGFloat = 17

    /// The header's status dot: a small solid circle, drawn (a "●" in the font came out soft-edged and faint).
    private static func dot(_ tone: MenuModel.Tone, font: NSFont) -> NSAttributedString {
        let color = Self.color(tone)
        let image = NSImage(size: NSSize(width: dotRoom, height: dotSize), flipped: false) { _ in
            color.setFill()
            NSBezierPath(ovalIn: NSRect(x: 0, y: 0, width: dotSize, height: dotSize)).fill()
            return true
        }
        let attachment = NSTextAttachment()
        attachment.image = image
        // Centred on the text's capitals.
        attachment.bounds = NSRect(x: 0, y: ((font.capHeight - dotSize) / 2).rounded(), width: dotRoom, height: dotSize)
        return NSAttributedString(attachment: attachment)
    }

    /// A line of text that isn't an item: never greyed, never highlighted.
    private static func label(_ text: NSAttributedString, left: CGFloat, top: CGFloat, bottom: CGFloat) -> NSView {
        let field = NSTextField(labelWithAttributedString: text)
        field.lineBreakMode = .byTruncatingTail
        field.sizeToFit()
        let width = min(field.frame.width, 420)
        let view = NSView(frame: NSRect(x: 0, y: 0, width: left + width + 14, height: field.frame.height + top + bottom))
        field.frame = NSRect(x: left, y: bottom, width: width, height: field.frame.height)
        view.addSubview(field)
        view.autoresizingMask = [.width]
        return view
    }

    private func menuItem(_ entry: MenuModel.Entry, tone: MenuModel.Tone) -> NSMenuItem {
        switch entry {
        case .separator:
            return .separator()
        case .header(let text):
            // What Perch is doing, in full strength beside a coloured dot. It is a view: macOS greys the title of an
            // item that can't be chosen, whatever colour it is given.
            let i = NSMenuItem(title: text, action: nil, keyEquivalent: "")
            let font = NSFont.systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
            let line = NSMutableAttributedString(attributedString: Self.dot(tone, font: font))
            line.append(NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: NSColor.labelColor]))
            i.view = Self.label(line, left: Self.inset, top: 6, bottom: 1)
            i.isEnabled = false
            return i
        case .section(let text):
            let i = NSMenuItem(title: text, action: nil, keyEquivalent: "")
            i.attributedTitle = NSAttributedString(string: text, attributes: [
                .font: NSFont.boldSystemFont(ofSize: NSFont.smallSystemFontSize),
                .foregroundColor: NSColor.secondaryLabelColor,
            ])
            i.isEnabled = false
            return i
        case .detail(let text):
            // Lined up under the header's text, past its dot.
            let i = NSMenuItem(title: text, action: nil, keyEquivalent: "")
            i.view = Self.label(NSAttributedString(string: text, attributes: [
                .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize),
                .foregroundColor: NSColor.secondaryLabelColor,
            ]), left: Self.inset + Self.dotRoom, top: 0, bottom: 4)
            i.isEnabled = false
            return i
        case let .item(title, command, enabled, checked, key, tip, symbol):
            let i = NSMenuItem(title: title, action: #selector(choose(_:)), keyEquivalent: key)
            i.target = self
            i.representedObject = Box(command)
            i.isEnabled = enabled
            if let checked { i.state = checked ? .on : .off }
            i.toolTip = tip
            if let symbol, let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) {
                i.image = image.withSymbolConfiguration(.init(pointSize: NSFont.systemFontSize, weight: .regular))
            }
            return i
        }
    }

    @objc private func choose(_ sender: NSMenuItem) {
        guard let command = (sender.representedObject as? Box)?.command else { return }
        switch command {
        case .event(let action): onAction?(action)
        case .openSetup(let url): onOpenURL?(url)
        case .quit: onQuit?()
        case .none: break
        }
    }

    /// NSMenuItem.representedObject wants an object.
    private final class Box {
        let command: MenuModel.Command
        init(_ c: MenuModel.Command) { command = c }
    }
}
