// What the menu bar item shows, worked out from the host's latest `status` and `session` commands as plain values.
// StatusMenu turns this into real NSMenuItems; the self-test checks it directly, so menu rules (Disconnect only
// while someone is connected, Backup Sign-in only once a backup password exists, ...) are tested without putting
// anything in the menu bar.
import Foundation
import PerchCore

struct MenuModel: Equatable {
    /// What choosing an item does.
    enum Command: Equatable {
        /// Send `{e:"menu", action}` to the host, which owns every setting and answers with a fresh `status`.
        case event(String)
        case openSetup(URL)
        case quit
        /// Shown but not usable (Open Setup… before the host has said where Setup is).
        case none
    }

    /// The colour of the dot beside the status line.
    enum Tone: Equatable { case good, attention, idle, problem }

    enum Entry: Equatable {
        /// The first line: what Perch is doing right now.
        case header(String)
        /// A smaller grey line under it.
        case detail(String)
        /// A small grey label over a group of items.
        case section(String)
        case separator
        /// `symbol`: an SF Symbol drawn beside the title.
        case item(title: String, command: Command, enabled: Bool, checked: Bool?, key: String, tip: String?, symbol: String?)
    }

    var entries: [Entry] = []
    /// The screen in the icon is drawn lit while someone is connected.
    var connected = false
    /// The icon is dimmed while Perch is paused or its helper isn't running.
    var dimmed = false
    var tooltip = "Perch"
    var tone = Tone.idle

    /// `status` is the host's latest status command, `viewer` who the latest `session` command says is connected,
    /// and `problem` a message shown instead of the host's status while the host isn't running.
    init(status: [String: Any], viewer: String?, problem: String?) {
        let state = JSONValue.string(status["state"]) ?? "starting"
        let settings = JSONValue.object(status["settings"]) ?? [:]
        connected = viewer != nil || state == "connected"
        let paused = state == "paused" || JSONValue.bool(settings["paused"]) == true
        let text = Self.stateText(status: status, state: state, viewer: viewer, problem: problem)
        dimmed = problem != nil || (paused && !connected)
        tooltip = "Perch — \(text)"
        // Nothing but Quit can work while the host isn't running.
        let live = problem == nil
        tone = problem != nil || state == "error" ? .problem
            : paused || state == "offline" || state == "starting" || status.isEmpty ? .idle
            : state == "needs-setup" ? .attention : .good

        entries.append(.header(text))
        if let name = JSONValue.string(status["macName"]), !name.isEmpty { entries.append(.detail("This Mac is \(name)")) }
        entries.append(.separator)

        if let url = Self.setupURL(status) {
            // While setup isn't finished, that is what Setup is for.
            let title = state == "needs-setup" ? "Finish Setting Up…" : "Open Setup…"
            entries.append(.item(title: title, command: .openSetup(url), enabled: live, checked: nil, key: ",", tip: nil, symbol: "gearshape"))
        } else {
            entries.append(.item(title: "Open Setup…", command: .none, enabled: false, checked: nil, key: ",",
                                 tip: "Setup isn't ready yet.", symbol: "gearshape"))
        }
        if paused {
            entries.append(.item(title: "Resume Perch", command: .event("resume"), enabled: live, checked: nil, key: "", tip: nil,
                                 symbol: "play.circle"))
        } else {
            entries.append(.item(title: "Pause Perch", command: .event("pause"), enabled: live, checked: nil, key: "",
                                 tip: "Nobody can connect while Perch is paused.", symbol: "pause.circle"))
        }
        if connected {
            entries.append(.item(title: "Disconnect \(viewer ?? "Viewer")", command: .event("disconnect"), enabled: live,
                                 checked: nil, key: "", tip: nil, symbol: "xmark.circle"))
        }
        entries.append(.separator)
        entries.append(.section("Options"))

        let login = JSONValue.bool(settings["loginItem"]) ?? false
        entries.append(.item(title: "Start at Login", command: .event(login ? "login-item-off" : "login-item-on"),
                             enabled: live, checked: login, key: "",
                             tip: "Perch starts by itself when you log in to this Mac.", symbol: "person.crop.circle"))
        let awake = JSONValue.bool(settings["keepAwake"]) ?? false
        entries.append(.item(title: "Keep Mac Awake", command: .event(awake ? "keep-awake-off" : "keep-awake-on"),
                             enabled: live, checked: awake, key: "", tip: "Stops this Mac going to sleep by itself, so you can always reach it.", symbol: "cup.and.saucer"))
        // Backup sign-in can only be switched on once a backup password exists (chosen in Setup). It can always be
        // switched off.
        let backup = JSONValue.bool(settings["backupOn"]) ?? false
        let passwordSet = JSONValue.bool(status["backupSet"]) ?? JSONValue.bool(settings["backupSet"]) ?? false
        entries.append(.item(title: "Backup Sign-in", command: .event(backup ? "backup-off" : "backup-on"),
                             enabled: live && (passwordSet || backup), checked: backup, key: "",
                             tip: passwordSet || backup ? "Sign in with your backup password where a passkey can't be used."
                                : "Choose a backup password in Setup first.", symbol: "key"))
        entries.append(.separator)

        // A newer Perch is already on disk but this one is still running (an update that couldn't restart Perch):
        // only a restart finishes it, so that is offered instead of updating again.
        if let v = Self.restartVersion(status) {
            entries.append(.item(title: "Restart to Finish Updating to \(v)", command: .event("restart"), enabled: live,
                                 checked: nil, key: "", tip: "Perch \(v) is installed. Restarting Perch starts using it.",
                                 symbol: "arrow.clockwise.circle"))
        }
        // An update waiting is offered by itself, in place of checking for one.
        if Self.restartVersion(status) == nil, let v = Self.updateVersion(status) {
            entries.append(.item(title: "Update to \(v)…", command: .event("update"), enabled: live, checked: nil, key: "", tip: nil,
                                 symbol: "arrow.down.circle.fill"))
        } else if Self.restartVersion(status) == nil {
            // The last check found nothing newer: say so here, as the notification it also sends may be turned off.
            if let v = Self.upToDateVersion(status) {
                entries.append(.item(title: "Perch \(v) Is Up to Date", command: .none, enabled: false, checked: nil, key: "",
                                     tip: "GitHub has no newer Perch.", symbol: "checkmark.circle"))
            }
            entries.append(.item(title: "Check for Updates…", command: .event("check-updates"), enabled: live, checked: nil, key: "",
                                 tip: nil, symbol: "arrow.triangle.2.circlepath"))
        }
        entries.append(.separator)
        entries.append(.item(title: "Quit Perch", command: .quit, enabled: true, checked: nil, key: "q", tip: nil, symbol: "power"))
    }

    private static func stateText(status: [String: Any], state: String, viewer: String?, problem: String?) -> String {
        if let problem { return problem }
        if let t = JSONValue.string(status["text"]), !t.isEmpty { return t }
        switch state {
        case "ready": return "Ready"
        case "needs-setup": return "Needs setting up"
        case "offline": return "Offline"
        case "paused": return "Paused"
        case "connected": return viewer.map { "\($0) is connected" } ?? "Viewer connected"
        case "error": return "Something went wrong"
        default: return "Starting…"
        }
    }

    /// Setup is a page the host serves on this Mac; nothing else may be opened from the menu.
    private static func setupURL(_ status: [String: Any]) -> URL? {
        guard let s = JSONValue.string(status["setupUrl"]), let url = URL(string: s),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        return url
    }

    /// `restart` is `{version}`: the version installed on disk, when it isn't the one running.
    private static func restartVersion(_ status: [String: Any]) -> String? {
        guard let v = JSONValue.object(status["restart"]).flatMap({ JSONValue.string($0["version"]) }), !v.isEmpty else { return nil }
        return String(v.prefix(32))
    }

    /// `upToDate` is `{version}`: the host's last check found that this is the newest Perch.
    private static func upToDateVersion(_ status: [String: Any]) -> String? {
        guard let v = JSONValue.object(status["upToDate"]).flatMap({ JSONValue.string($0["version"]) }), !v.isEmpty else { return nil }
        return String(v.prefix(32))
    }

    /// `update` is `{version, ...}` from the host's updater (a bare version string is accepted too).
    private static func updateVersion(_ status: [String: Any]) -> String? {
        let v = JSONValue.string(status["update"]) ?? JSONValue.object(status["update"]).flatMap { JSONValue.string($0["version"]) }
        guard let v, !v.isEmpty else { return nil }
        return String(v.prefix(32))
    }
}
