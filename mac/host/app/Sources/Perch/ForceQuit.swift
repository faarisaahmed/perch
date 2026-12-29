// Opens the Mac's Force Quit window for the viewer. macOS 27 ignores ⌘⌥Esc from a program, whichever way it is posted
// (tried seven, 27 December 2026), but not "Force Quit…" in the Apple menu, and that can be pressed in any app's menu, in
// front or not. Finder's first; an app that has frozen doesn't answer, and then it is the next one's turn.
import AppKit
import ApplicationServices
import PerchCore

enum ForceQuit {
    /// The menu item's action, the same in every language.
    static let action = "_forceQuitPanelRequested:"
    private static let answerWithin: Float = 0.7
    /// It took 325-344 ms on a busy Mac.
    private static let shownWithin: TimeInterval = 1.5
    private static let queue = DispatchQueue(label: "perch.force-quit", qos: .userInitiated)

    static func open() {
        queue.async {
            // (Open already, or the lock screen, which is loginwindow's too.)
            guard !loginwindowShows() else { return }
            let t = Date()
            var tries = 3
            for app in candidates() {
                guard let item = menuItem(of: app.processIdentifier),
                      AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else { continue }
                let name = app.localizedName ?? "an app"
                if appears(within: shownWithin) {
                    Log.shared.info("Force Quit window open, through \(name)'s menu, \(Int(Date().timeIntervalSince(t) * 1000)) ms")
                    return
                }
                Log.shared.warn("Force Quit window asked for through \(name)'s menu, but it didn't come")
                tries -= 1
                if tries == 0 { return }
            }
            Log.shared.warn("couldn't open the Force Quit window: no app's Apple menu answered")
        }
    }

    /// Finder is always there; then the others, the one in front last (it may be the frozen one).
    static func candidates() -> [NSRunningApplication] {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        func turn(_ a: NSRunningApplication) -> Int { a.processIdentifier == front ? 2 : a.bundleIdentifier == "com.apple.finder" ? 0 : 1 }
        return NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
            .enumerated().sorted { (turn($0.element), $0.offset) < (turn($1.element), $1.offset) }.map(\.element)
    }

    /// "Force Quit…" in an app's Apple menu; nil when the app doesn't answer in time.
    static func menuItem(of pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, answerWithin)
        guard let bar = get(app, kAXMenuBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID() else { return nil }
        guard let apple = children(bar as! AXUIElement).first, let menu = children(apple).first else { return nil }
        return children(menu).first { get($0, kAXIdentifierAttribute) as? String == action }
    }

    private static func appears(within: TimeInterval) -> Bool {
        let end = Date().addingTimeInterval(within)
        while Date() < end {
            if loginwindowShows() { return true }
            usleep(50_000)
        }
        return false
    }

    private static func loginwindowShows() -> Bool {
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        return all.contains { $0[kCGWindowOwnerName as String] as? String == "loginwindow" }
    }

    private static func get(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
        var v: CFTypeRef?
        return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
    }

    private static func children(_ e: AXUIElement) -> [AXUIElement] { get(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
}
