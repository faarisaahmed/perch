// Perch.app's brain: starts the host process (and restarts it if it dies), turns its commands into capture, input,
// menu, power and notification changes, and reports what happens on the Mac back to it as events.
// docs/PROTOCOL.md, "App ⇄ host process (IPC)". Main thread unless noted.
import AppKit
import PerchCore
import PerchMedia

final class AppController: NSObject, NSApplicationDelegate, @unchecked Sendable {
    let options: Options
    private let bundled = AppPaths.isBundled
    private let capture: CaptureController
    private let input: InputHandler
    private let pointerWatch: PointerWatch
    private let power = Power()
    private let watch: SystemWatch
    private var menu: StatusMenu?
    private var notifier: Notifier?

    /// The running host and its pipe. `link` is read from capture threads, so it sits behind a lock.
    private var host: HostProcess?
    private let linkLock = NSLock()
    private var link: HostProcess?
    private var restarts = 0
    private var restartTimer: DispatchWorkItem?
    private var keepReady: KeepReady?
    private var lastHostStatus: Int32?

    private let curtain = Curtain()
    /// The speakers off while the Mac is hidden, where a tap can't do it (macOS before 14.2).
    private lazy var outputMute: OutputMute? = {
        guard OutputMute.needed, systemChangesAllowed else { return nil }
        let m = OutputMute.system()
        m.log = { Log.shared.info($0) }
        return m
    }()
    /// Plays the viewer's microphone. Made on first use: only the real app ever makes a sound.
    private lazy var mic: MicPlayer = {
        let m = MicPlayer(dryRun: !systemChangesAllowed)
        m.onFailure = { [weak self] why in
            Log.shared.warn("microphone playback stopped: \(why)")
            self?.sendEvent(["e": "mic", "on": false, "ok": false, "error": why])
        }
        m.onLevel = { [weak self] s in
            self?.sendEvent(["e": "mic-level", "packets": s.packets, "frames": s.frames, "late": s.late, "rms": s.rms])
        }
        return m
    }()
    private var micOn = false
    private var sessionViewer: String?
    private var sessionActive = false
    private var shuttingDown = false
    private var loggedPermissions: Permissions?
    private var signalSources: [DispatchSourceSignal] = []
    /// App Nap would otherwise throttle a menu bar app with no windows: timers fire minutes late (a 2 s host restart
    /// took 12 minutes in testing), sign-ins answer slowly and capture stutters. Held for the app's whole life; it
    /// still lets the Mac sleep (that is the Keep Mac Awake setting's job).
    private var awakeActivity: NSObjectProtocol?
    /// Held while a viewer is connected, so the system treats capture, encoding and input as latency critical.
    private var sessionActivity: NSObjectProtocol?

    /// Above this many bytes waiting for the host, video frames are dropped (and a keyframe follows once it
    /// catches up) instead of queueing up seconds of delay.
    static let videoBacklogLimit = 4 << 20

    /// Test runs never change the login item or move the app to the Trash, unless explicitly allowed.
    private var systemChangesAllowed: Bool {
        options.allowSystemChanges ||
            (bundled && !options.noUI && !options.synthetic && !options.echoInput &&
             ProcessInfo.processInfo.environment["PERCH_TEST"] != "1")
    }

    init(options: Options) {
        self.options = options
        capture = CaptureController(synthetic: options.synthetic)
        input = InputHandler(echo: options.echoInput, synthetic: options.synthetic)
        pointerWatch = PointerWatch(synthetic: options.synthetic)
        watch = SystemWatch(synthetic: options.synthetic, echoInput: options.echoInput)
        super.init()
    }

    // MARK: lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        Log.shared.info("Perch \(AppPaths.appVersion) starting (pid \(getpid()), \(bundled ? Bundle.main.bundlePath : "not in an app bundle")"
            + "\(options.synthetic ? ", synthetic" : "")\(options.echoInput ? ", echo input" : "")\(options.noUI ? ", no UI" : ""))")
        if !options.ignored.isEmpty { Log.shared.info("ignoring arguments: \(options.ignored.joined(separator: " "))") }
        awakeActivity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep], reason: "Perch answers sign-ins and streams on demand")
        handleSignals()

        capture.onVideo = { [weak self] f in
            _ = self?.send(.video, IPC.videoPayload(keyframe: f.isKeyframe, ptsMicros: f.ptsMicros, annexB: f.annexB))
        }
        capture.onAudio = { [weak self] pts, packet in _ = self?.send(.audio, IPC.audioPayload(ptsMicros: pts, packet: packet)) }
        capture.onEvent = { [weak self] e in
            self?.sendEvent(e)
            // A viewer that draws the pointer itself hears about it for as long as the picture is without one.
            guard let name = JSONValue.string(e["e"]), name == "capture-started" || name == "capture-stopped" else { return }
            let without = name == "capture-started" && JSONValue.bool(e["pointer"]) == false
            DispatchQueue.main.async { if without { self?.pointerWatch.start() } else { self?.pointerWatch.stop() } }
        }
        pointerWatch.onEvent = { [weak self] e in self?.sendEvent(e) }
        pointerWatch.bounds = { [weak self] in self?.input.bounds() ?? .zero }
        capture.canSendVideo = { [weak self] in
            guard let self, let w = self.currentLink()?.writer else { return false }
            return w.pendingBytes < Self.videoBacklogLimit
        }
        capture.log = { Log.shared.info($0) }
        input.displayID = { [weak self] in self?.capture.displayID }
        input.region = { [weak self] in self?.capture.inputBounds }
        input.onEcho = { [weak self] e in self?.sendEvent(e) }
        input.onTextFocus = { [weak self] e in self?.sendEvent(e) }

        watch.onPermissions = { [weak self] p in
            self?.logPermissions(p)
            self?.sendEvent(["e": "permissions", "screen": p.screen, "accessibility": p.accessibility])
        }
        logPermissions(watch.permissions)
        watch.onLock = { [weak self] locked in
            self?.input.lockChanged(locked)
            if locked, self?.uncovering != nil { self?.uncover(after: 0.3) }
            self?.sendEvent(["e": "lock", "locked": locked])
        }
        watch.onDisplays = { [weak self] d in self?.sendEvent(["e": "displays", "displays": d.map(\.json)]) }
        MainWork.shared.log = { Log.shared.warn($0) }
        watch.start()
        if !options.synthetic {
            AudioOutputs.watch { [weak self] in self?.sendAudioOutputs(); self?.outputMute?.outputsChanged() }
        }
        outputMute?.recover() // what a crash left muted
        // The hardware encoder's one-time start, paid now rather than by the first viewer (H264Encoder.prepareHardware).
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1) {
            if let ms = H264Encoder.prepareHardware() { Log.shared.info("video encoder ready (\(ms) ms)") }
        }
        // And the sound's (OpusEncoder.prepare).
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1) {
            if let ms = OpusEncoder.prepare() { Log.shared.info("sound encoder ready (\(ms) ms)") }
        }
        // Likewise ScreenCaptureKit's first look at the displays (ScreenCapturer.prepare).
        if !options.synthetic {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1) {
                Task { if let ms = await ScreenCapturer.prepare() { Log.shared.info("screen capture ready (\(ms) ms)") } }
            }
        }

        // And kept ready between viewers (KeepReady).
        let ready = KeepReady(every: 30, wanted: { [weak self] in
            guard let self else { return false }
            return !self.capture.isCapturing && KeepReady.onMains
        })
        ready.start()
        keepReady = ready

        if !options.noUI {
            let m = StatusMenu()
            m.onAction = { [weak self] a in self?.sendEvent(["e": "menu", "action": a]) }
            m.onOpenURL = { [weak self] url in self?.open(url) }
            m.onQuit = { [weak self] in self?.shutDown() }
            menu = m
            if bundled { notifier = Notifier() }
        }
        startHost()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Logging out or shutting down: stop the host properly first; shutDown() exits the process itself.
        shutDown()
        return .terminateLater
    }

    // MARK: the host process

    private func currentLink() -> HostProcess? { linkLock.withLock { link } }

    private func send(_ type: FrameType, _ payload: Data) -> Bool {
        currentLink()?.send(type, payload) ?? false
    }

    private func sendEvent(_ event: [String: Any]) {
        _ = send(.event, IPC.json(event))
    }

    private func startHost() {
        restartTimer = nil
        guard !shuttingDown else { return }
        let env = ProcessInfo.processInfo.environment
        guard let node = AppPaths.nodePath(options: options, environment: env) else {
            hostCouldNotStart("Perch can't find Node.js to run its helper.")
            return
        }
        guard let script = AppPaths.hostScript(options: options) else {
            hostCouldNotStart("Perch's helper is missing\(options.hostPath.map { " (\($0))" } ?? "").")
            return
        }
        var environment = env
        environment["PERCH_APP_VERSION"] = AppPaths.appVersion
        let h = HostProcess(node: node, script: script)
        h.onFrame = { [weak self] type, payload in self?.received(type, payload) }
        h.onProtocolError = { [weak self, weak h] message in
            DispatchQueue.main.async {
                Log.shared.error("host sent a bad frame (\(message)); restarting it")
                if let h, self?.host === h { h.terminate() }
            }
        }
        h.onExit = { [weak self, weak h] status, ran in
            guard let self, let h, self.host === h else { return }
            self.hostExited(status: status, ran: ran)
        }
        do {
            try h.launch(environment: environment)
        } catch {
            hostCouldNotStart("Perch couldn't start its helper: \(error.localizedDescription)")
            return
        }
        host = h
        linkLock.withLock { link = h }
        Log.shared.info("host started: \(node) \(script) (pid \(h.pid))")
        menu?.setProblem(nil)
        sendHello()
    }

    /// Said at launch and when it changes: without Accessibility a viewer sees the Mac and can't type or click.
    private func logPermissions(_ p: Permissions) {
        guard loggedPermissions != p else { return }
        loggedPermissions = p
        Log.shared.info("permissions: Screen Recording \(p.screen ? "on" : "OFF"), Accessibility \(p.accessibility ? "on" : "OFF")")
    }

    private func sendHello() {
        input.setAsksFocus(true) // what a new host takes it to do
        let v = ProcessInfo.processInfo.operatingSystemVersion
        let hello: [String: Any] = [
            "app": "Perch",
            "version": AppPaths.appVersion,
            "ipc": IPC.version,
            "macos": "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)",
            "synthetic": options.synthetic,
            // The Mac's sound can be kept off its speakers while a viewer hears it (a Core Audio tap, macOS 14.2+).
            "soundTap": SoundTap.available && !options.synthetic,
            // Before 14.2 only all or nothing: the output itself is muted (OutputMute).
            "outputMute": outputMute != nil,
            "permissions": watch.permissions.json,
            "displays": watch.currentDisplays.map(\.json),
            "loginItem": LoginItem.current(bundled: bundled),
        ]
        _ = send(.hello, IPC.json(hello))
        // The protocol's HELLO has no lock state, so say it straight away.
        sendEvent(["e": "lock", "locked": LockState.isLocked])
        sendAudioOutputs()
    }

    private func hostCouldNotStart(_ message: String) {
        Log.shared.error(message)
        menu?.setProblem(message)
        scheduleRestart()
    }

    private func hostExited(status: Int32, ran: TimeInterval) {
        host = nil
        linkLock.withLock { link = nil }
        lastHostStatus = status
        // Everything the host had switched on goes with it; a new host starts from a clean slate and resends.
        capture.stop(reason: "host-exited", notify: false)
        endSession()
        power.setKeepAwake(false)
        if shuttingDown { return }
        if ran > 60 { restarts = 0 }
        menu?.setProblem("Perch's helper stopped. Restarting…")
        scheduleRestart()
    }

    /// 1, 2, 4 ... 30 seconds between attempts; back to 1 s once a host has run for a minute.
    private func scheduleRestart() {
        guard !shuttingDown, restartTimer == nil else { return }
        let delay = min(30, pow(2, Double(restarts)))
        restarts += 1
        Log.shared.info("restarting the host in \(Int(delay)) s")
        let work = DispatchWorkItem { [weak self] in self?.startHost() }
        restartTimer = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// Called on the reader thread.
    private func received(_ type: UInt8, _ payload: Data) {
        switch FrameType(rawValue: type) {
        case .input?:
            input.handle(payload)
        case .mic?:
            mic.push(payload)
        case .command?:
            commandArrived(payload)
        default:
            Log.shared.warn("ignored a frame of type 0x\(String(type, radix: 16)) from the host")
        }
    }

    // MARK: commands

    private let orderLock = NSLock()
    private var order = CommandOrder()

    /// Reader thread: the few that can't wait for the main thread are acted on here (CommandOrder), the rest there.
    private func commandArrived(_ payload: Data) {
        // (Not the big ones, a picture for the clipboard: input comes on this thread too.)
        let cmd = payload.count <= 4096 ? IPC.parseObject(payload) : nil
        let name = cmd.flatMap { JSONValue.string($0["c"]) }
        if let cmd, let name, orderLock.withLock({ order.arrived(name) }) { return handle(name, cmd) }
        let at = Date()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            MainWork.shared.waited(Date().timeIntervalSince(at), name ?? "?")
            if let name { self.orderLock.withLock { self.order.handled(name) } }
            guard let cmd = cmd ?? IPC.parseObject(payload), let c = JSONValue.string(cmd["c"]) else {
                self.warn("ignored a command that isn't a JSON object with a \"c\" field")
                return
            }
            MainWork.shared.step("the command \(c)") { self.handle(c, cmd) }
        }
    }

    /// The main thread, but for what CommandOrder lets through.
    private func handle(_ c: String, _ cmd: [String: Any]) {
        switch c {
        case "capture":
            // Only an explicit `on: true` starts showing the screen; a malformed command must never switch it on.
            switch JSONValue.bool(cmd["on"]) {
            case true?:
                // The sound levels come with it (and alone in `audio-levels` when they change mid-session).
                if cmd["speakers"] != nil || cmd["stream"] != nil {
                    capture.setAudioLevels(AudioLevels(command: cmd, base: capture.audioLevels))
                    outputMute?.set(capture.audioLevels.speakers < 0.001)
                }
                let request = CaptureRequest(command: cmd)
                // A window just chosen comes to the front, so what the viewer sees is what their clicks reach.
                // (Not for guests by themselves: one put away by whoever is at the Mac stays away.)
                if let wid = request.window, wid != capture.windowID, JSONValue.bool(cmd["raise"]) != false { raiseWindow(wid) }
                capture.capture(request)
            case false?: capture.stop(reason: "requested")
            case nil: warn("capture without on")
            }
        case "audio-levels":
            let levels = AudioLevels(command: cmd, base: capture.audioLevels)
            capture.setAudioLevels(levels)
            outputMute?.set(levels.speakers < 0.001)
            Log.shared.info("sound levels: Mac speakers \(Int(levels.speakers * 100))%, sent \(Int(levels.stream * 100))%")
        case "clipboard-get":
            var e: [String: Any] = ["e": "clipboard", "ok": true, "text": clipboardText()]
            if JSONValue.bool(cmd["images"]) == true, let png = clipboardImage() {
                e["image"] = png.base64EncodedString()
                e["mime"] = "image/png"
            }
            if JSONValue.bool(cmd["auto"]) == true { e["auto"] = true }
            sendEvent(e)
        case "clipboard-set":
            // Text, an image (base64), or both. An image that isn't one macOS can read is refused.
            let text = JSONValue.string(cmd["text"])
            var image: Data?
            if let b64 = JSONValue.string(cmd["image"]) { image = Data(base64Encoded: b64) ?? Data() }
            let fits = (text?.utf16.count ?? 0) <= Self.clipboardMax && (image?.count ?? 0) <= Self.clipboardImageMax
            if fits, text != nil || image != nil, setClipboard(text, image: image) {
                if JSONValue.bool(cmd["paste"]) == true { input.pressPaste() }
                sendEvent(["e": "clipboard-set", "ok": true])
            } else {
                sendEvent(["e": "clipboard-set", "ok": false])
            }
        case "mic":
            setMic(JSONValue.bool(cmd["on"]) == true, device: JSONValue.string(cmd["device"]))
        case "windows":
            sendEvent(["e": "windows", "list": Windows.list(synthetic: options.synthetic).map(\.json)])
        case "window-fit":
            if let wid = JSONValue.int(cmd["window"]), let w = JSONValue.number(cmd["w"]), let h = JSONValue.number(cmd["h"]),
               wid > 0, w > 0, h > 0 {
                fitWindow(UInt32(wid), aspect: w / h)
            } else {
                warn("window-fit without window, w and h")
            }
        case "keyframe":
            capture.keyframe()
        case "warm":
            // A viewer said hello and is signing in: wake the encoder and ScreenCaptureKit now, unless a picture is
            // already going (node's _warmCapture). Hours after the last session the first encoder took 125-162 ms.
            guard !capture.isCapturing else { break }
            let synthetic = options.synthetic
            DispatchQueue.global(qos: .userInitiated).async {
                if let ms = H264Encoder.prepareHardware() { Log.shared.info("video encoder woken for a viewer (\(ms) ms)") }
            }
            DispatchQueue.global(qos: .userInitiated).async { OpusEncoder.prepare() }
            if !synthetic { Task.detached(priority: .userInitiated) { _ = await ScreenCapturer.prepare() } }
        case "bitrate":
            if let kbps = JSONValue.int(cmd["kbps"]) { capture.setBitrate(kbps: kbps) } else { warn("bitrate without kbps") }
            // The detail cap can move with it (Sharp on a link too slow for it): on the running encoder, no keyframe.
            if let qp = JSONValue.int(cmd["maxQp"]) { capture.setMaxQP(CaptureSizing.clampQP(qp)) }
            if let fps = JSONValue.int(cmd["fps"]) { DispatchQueue.main.async { [capture] in capture.setFPS(fps) } }
        case "session":
            if JSONValue.bool(cmd["active"]) == true {
                startSession(viewer: JSONValue.string(cmd["viewer"]), route: JSONValue.string(cmd["route"]))
                setCurtain(JSONValue.bool(cmd["curtain"]) == true)
            } else {
                endSession(locks: JSONValue.bool(cmd["lock"]) == true)
            }
        case "lock":
            lockScreen()
        case "status":
            menu?.update(status: cmd)
        case "notify":
            let title = JSONValue.string(cmd["title"]) ?? "Perch"
            notify(title: title, body: JSONValue.string(cmd["body"]) ?? "")
        case "permissions":
            watch.checkPermissions(force: true)
        case "reset-permission":
            // Only the real app, never a test run: this changes what macOS remembers.
            let which = JSONValue.string(cmd["which"]) ?? ""
            guard systemChangesAllowed else {
                sendEvent(["e": "permission-reset", "which": which, "ok": false, "error": "Not done in test runs."])
                return
            }
            let ok = Permissions.reset(which)
            sendEvent(["e": "permission-reset", "which": which, "ok": ok])
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.watch.checkPermissions() }
        case "relaunch":
            // Quit and open again: macOS only gives a running app a fresh answer about Screen Recording after a restart.
            guard systemChangesAllowed, bundled else {
                sendEvent(["e": "relaunch", "ok": false, "error": "Not done in test runs."])
                return
            }
            // Opens Perch again once this process has really gone (stopping the host and capture can take a few
            // seconds): `open` while it is still running would only bring the old one forward.
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/sh")
            p.arguments = ["-c", "i=0; while kill -0 \"$1\" 2>/dev/null && [ $i -lt 150 ]; do sleep 0.2; i=$((i+1)); done; " +
                           "for n in 1 2 3 4 5; do /usr/bin/open \"$0\" && exit; sleep 2; done", Bundle.main.bundlePath, String(ProcessInfo.processInfo.processIdentifier)]
            do {
                try p.run()
                Log.shared.info("relaunching")
                shutDown()
            } catch {
                sendEvent(["e": "relaunch", "ok": false, "error": "\(error)"])
            }
        case "request-permission":
            Permissions.request(JSONValue.string(cmd["which"]) ?? "")
            // The answer can take a while; look again soon rather than at the next 3 s poll.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.watch.checkPermissions() }
        case "open-url":
            if let s = JSONValue.string(cmd["url"]), let url = URL(string: s) { open(url) } else { warn("open-url without a valid url") }
        case "login-item":
            if let on = JSONValue.bool(cmd["on"]) {
                sendEvent(LoginItem.set(on, allowed: systemChangesAllowed, bundled: bundled))
            } else {
                warn("login-item without on")
            }
        case "text-focus":
            input.setAsksFocus(JSONValue.bool(cmd["on"]) != false)
        case "keep-awake":
            power.setKeepAwake(JSONValue.bool(cmd["on"]) == true)
        case "uninstall":
            uninstall()
        case "quit":
            shutDown()
        default:
            warn("ignored unknown command \"\(c)\"")
        }
    }

    /// A warning in the log, also sent to the host so it shows up in its log next to whatever caused it.
    // MARK: clipboard (text and images)

    /// The most text that goes either way at once (it has to fit in one message on the connection).
    static let clipboardMax = 30_000
    /// Clipboard types that mean "don't share this" (nspasteboard.org): passwords and one-time codes from password
    /// managers, and contents an app only put there for a moment.
    static let privateClipboardTypes: Set<String> = [
        "org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType", "org.nspasteboard.AutoGeneratedType",
        "com.agilebits.onepassword", "de.petermaurer.TransientPasteboardType",
    ]
    /// The biggest image either way (the host sends it in pieces).
    static let clipboardImageMax = 20 << 20
    /// Test runs never touch the real clipboard of whoever is at this Mac.
    private var testClipboard = ""
    private var testClipboardImage: Data?
    /// While a viewer is connected, the clipboard is checked twice a second; a change (other than our own) is
    /// reported, so the viewer's device gets what was just copied here.
    private var clipboardTimer: Timer?
    private var clipboardSeen = 0

    private func watchClipboard(_ on: Bool) {
        clipboardTimer?.invalidate()
        clipboardTimer = nil
        guard on, systemChangesAllowed else { return }
        clipboardSeen = NSPasteboard.general.changeCount
        let t = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self else { return }
            let n = MainWork.shared.step("looking at the clipboard") { NSPasteboard.general.changeCount }
            guard n != self.clipboardSeen else { return }
            self.clipboardSeen = n
            // Password managers mark a copied password as concealed or transient (nspasteboard.org): those are never
            // sent off this Mac by themselves. Asking for the clipboard from the viewer still gets them.
            let types = MainWork.shared.step("the clipboard's types") { Set((NSPasteboard.general.types ?? []).map(\.rawValue)) }
            if !types.isDisjoint(with: Self.privateClipboardTypes) {
                Log.shared.info("clipboard changed: marked private, not shared")
                return
            }
            self.sendEvent(["e": "clipboard-changed"])
        }
        t.tolerance = 0.2
        RunLoop.main.add(t, forMode: .common)
        clipboardTimer = t
    }

    /// The clipboard's picture as PNG, if it holds one (not for copied files, whose icon would come along).
    private func clipboardImage() -> Data? {
        guard systemChangesAllowed else { return testClipboardImage }
        let pb = NSPasteboard.general
        if pb.types?.contains(.fileURL) == true { return nil }
        var png = pb.data(forType: .png)
        if png == nil, let tiff = pb.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff) {
            png = rep.representation(using: .png, properties: [:])
        }
        guard let png, png.count <= Self.clipboardImageMax else { return nil }
        return png
    }

    private func clipboardText() -> String {
        guard systemChangesAllowed else { return testClipboard }
        let text = NSPasteboard.general.string(forType: .string) ?? ""
        // Cut on a whole character, so nothing half-encoded goes out.
        var out = "", units = 0
        for ch in text {
            units += ch.utf16.count
            if units > Self.clipboardMax { break }
            out.append(ch)
        }
        return out
    }

    private func setClipboard(_ text: String?, image: Data?) -> Bool {
        var png: Data?, tiff: Data?
        if let image {
            guard let rep = NSBitmapImageRep(data: image) else { return false }
            png = image.starts(with: [0x89, 0x50, 0x4E, 0x47]) ? image : rep.representation(using: .png, properties: [:])
            tiff = rep.tiffRepresentation
            guard png != nil else { return false }
        }
        guard systemChangesAllowed else {
            testClipboard = text ?? ""
            testClipboardImage = png
            return true
        }
        let pb = NSPasteboard.general
        pb.clearContents()
        if let png { pb.setData(png, forType: .png) }
        if let tiff { pb.setData(tiff, forType: .tiff) }
        if let text { pb.setString(text, forType: .string) }
        clipboardSeen = pb.changeCount // our own change: not sent back to the viewer
        return true
    }

    /// Starts or stops playing the viewer's microphone on this Mac. Only while a session is on.
    private func setMic(_ on: Bool, device: String?) {
        guard on else {
            if micOn {
                micOn = false
                mic.stop()
                Log.shared.info("microphone off")
            }
            sendEvent(["e": "mic", "on": false, "ok": true])
            return
        }
        guard sessionActive else {
            sendEvent(["e": "mic", "on": false, "ok": false, "error": "Nobody is connected."])
            return
        }
        do {
            try mic.start(deviceUID: device)
            micOn = true
            Log.shared.info("microphone on\(device.map { ", playing on \($0)" } ?? "")\(systemChangesAllowed ? "" : " (not played in a test run)")")
            sendEvent(["e": "mic", "on": true, "ok": true])
        } catch {
            micOn = false
            Log.shared.warn("could not play the microphone: \(error)")
            sendEvent(["e": "mic", "on": false, "ok": false, "error": "\(error)"])
        }
    }

    /// The Mac's sound outputs, for the picker in Setup. Synthetic runs list one pretend output, the same everywhere.
    private func sendAudioOutputs() {
        let list: [[String: Any]] = options.synthetic
            ? [["uid": "test-speakers", "name": "Test Speakers", "main": true]]
            : AudioOutputs.list().map(\.json)
        sendEvent(["e": "audio-outputs", "list": list])
    }

    // Accessibility calls wait on the other app, so they stay off the main thread.
    private let windowQueue = DispatchQueue(label: "perch.windows", qos: .userInitiated)

    private func raiseWindow(_ id: UInt32) {
        let synthetic = options.synthetic
        // Test runs never rearrange the windows of whoever is sitting at this Mac.
        guard synthetic || systemChangesAllowed else { return }
        windowQueue.async {
            guard let w = Windows.find(id, synthetic: synthetic) else { return }
            if !Windows.raise(w, synthetic: synthetic) { Log.shared.info("could not bring window \(id) to the front") }
        }
    }

    /// Reshapes the window to the viewer's screen shape. The capture follows the window, so the picture changes by
    /// itself a moment later. Never done for real in a test run, like every other change to the Mac.
    private func fitWindow(_ id: UInt32, aspect: Double) {
        let synthetic = options.synthetic
        guard synthetic || systemChangesAllowed else {
            sendEvent(["e": "window-fit", "window": Int(id), "ok": false, "error": "Windows are not reshaped in test runs."])
            return
        }
        guard let w = Windows.find(id, synthetic: synthetic) else {
            sendEvent(["e": "window-fit", "window": Int(id), "ok": false, "error": "That window is no longer on screen."])
            return
        }
        let displays = Displays.list(synthetic: synthetic)
        let middle = CGPoint(x: w.bounds.midX, y: w.bounds.midY)
        let display = displays.first(where: { $0.bounds.contains(middle) }) ?? displays.first(where: { $0.isMain }) ?? displays.first
        guard let display else { return }
        let area = Windows.usableArea(displayID: display.id, synthetic: synthetic)
        windowQueue.async { [weak self] in
            let ok = Windows.fit(w, aspect: aspect, in: area, synthetic: synthetic)
            var e: [String: Any] = ["e": "window-fit", "window": Int(id), "ok": ok]
            if !ok { e["error"] = "This window can't be reshaped." }
            self?.sendEvent(e)
        }
    }

    private func warn(_ message: String) {
        Log.shared.warn(message)
        sendEvent(["e": "log", "level": "warn", "message": message])
    }

    private func startSession(viewer: String?, route: String?) {
        uncovering?.invalidate() // (the host says whether it is hidden now)
        uncovering = nil
        let isNew = !sessionActive || viewer != sessionViewer
        sessionActive = true
        sessionViewer = viewer
        power.setSessionActive(true)
        if clipboardTimer == nil { watchClipboard(true) }
        if sessionActivity == nil {
            sessionActivity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical], reason: "A viewer is connected")
        }
        menu?.setSession(viewer: viewer ?? "Viewer")
        if isNew {
            Log.shared.info("session started: \(viewer ?? "unnamed viewer") via \(route ?? "unknown route")")
            notify(title: "\(viewer ?? "Someone") is viewing this Mac",
                   body: "You can disconnect them from Perch in the menu bar.")
        }
    }

    /// The privacy curtain only ever shows from a real, bundled Perch (never in test runs: a test must not black out
    /// the screen of the Mac it runs on).
    private func setCurtain(_ on: Bool) {
        guard systemChangesAllowed, !options.noUI else {
            if on { Log.shared.info("privacy curtain requested (not shown in a test run)") }
            sendEvent(["e": "curtain", "up": false, "requested": on, "test": true])
            return
        }
        if on {
            curtain.exclude = { [weak self] ids, done in
                guard let self else { done(); return }
                self.capture.setExcludedWindows(ids, done: done)
            }
            curtain.onLifted = { [weak self] in self?.sendEvent(["e": "curtain", "up": false, "lifted": true]) }
            curtain.raise()
        } else {
            curtain.lower()
        }
        sendEvent(["e": "curtain", "up": curtain.isUp, "requested": on])
    }

    private func lockScreen() {
        guard systemChangesAllowed else {
            Log.shared.info("lock requested (not done in a test run; lock call available: \(ScreenLock.available))")
            sendEvent(["e": "lock-request", "performed": false, "available": ScreenLock.available])
            return
        }
        let ok = ScreenLock.lock()
        Log.shared.info(ok ? "locked the screen (session ended)" : "could not lock the screen")
        sendEvent(["e": "lock-request", "performed": ok, "available": ScreenLock.available])
    }

    /// The curtain is up after a session, until the screen is locked.
    private var uncovering: Timer?
    private func uncover(after seconds: TimeInterval) {
        uncovering?.invalidate()
        let t = Timer(timeInterval: seconds, repeats: false) { [weak self] _ in self?.uncovering = nil; self?.curtain.lower() }
        RunLoop.main.add(t, forMode: .common)
        uncovering = t
    }

    /// `locks`: the screen is locked next. Black until it is (but not for long: the lock may fail), or whoever is at the Mac sees
    /// the desktop for a moment.
    private func endSession(locks: Bool = false) {
        if locks && curtain.isUp && !watch.locked {
            uncover(after: 1.5)
        } else {
            uncovering?.invalidate()
            uncovering = nil
            curtain.lower()
        }
        outputMute?.set(false)
        input.releaseAll()
        if micOn { micOn = false; mic.stop(); Log.shared.info("microphone off (session ended)") }
        guard sessionActive else { return }
        sessionActive = false
        sessionViewer = nil
        watchClipboard(false)
        power.setSessionActive(false)
        if let a = sessionActivity { ProcessInfo.processInfo.endActivity(a); sessionActivity = nil }
        menu?.setSession(viewer: nil)
        Log.shared.info("session ended")
    }

    private func notify(title: String, body: String) {
        if let notifier { notifier.show(title: title, body: body) } else { Log.shared.info("notification (not shown here): \(title) — \(body)") }
    }

    /// Only web pages: the host never needs to open anything else, so nothing else is allowed.
    private func open(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            warn("refused to open \(url.scheme ?? "a") URL (only http and https are allowed)")
            return
        }
        // --no-ui (how the tests run the app): no menu bar item, and no browser tabs either. Every test run starts
        // from an empty home, which the host takes as a first run and asks to open Setup: one dead tab per run in
        // the browser of whoever ran the tests.
        if options.noUI {
            Log.shared.info("not opening \(url.host ?? "a page") (--no-ui)")
            return
        }
        NSWorkspace.shared.open(url)
    }

    private func uninstall() {
        Log.shared.info("uninstalling")
        guard systemChangesAllowed && bundled else {
            warn("uninstall: not removing anything (\(bundled ? "test run" : "not running from Perch.app"))")
            shutDown()
            return
        }
        _ = LoginItem.set(false, allowed: true, bundled: true)
        NSWorkspace.shared.recycle([Bundle.main.bundleURL]) { [weak self] _, error in
            if let error { Log.shared.error("could not move Perch to the Trash: \(error.localizedDescription)") }
            DispatchQueue.main.async { self?.shutDown() }
        }
    }

    // MARK: quitting

    /// Stops everything and exits: release input and power, stop capture, close the host's stdin, wait up to 2 s
    /// for it to exit, then terminate it. "Quit Perch" in the menu, the `quit` command, logging out and SIGTERM all
    /// end here. Nothing special is sent first: the host treats the end of its input as "quit", and says goodbye to
    /// a connected viewer by itself.
    private func shutDown() {
        guard !shuttingDown else { return }
        shuttingDown = true
        Log.shared.info("quitting")
        restartTimer?.cancel()
        keepReady?.stop()
        watch.stop()
        menu?.remove()
        input.releaseAll(wait: true)
        power.releaseAll()
        capture.stop(reason: "quit", notify: false)
        let finish: (Int32?) -> Void = { [weak self] status in
            guard let self else { exit(0) }
            if let status { self.lastHostStatus = status }
            // Give capture a moment to stop cleanly, but never hang on it.
            let done = DispatchSemaphore(value: 0)
            self.capture.whenSettled { done.signal() }
            _ = done.wait(timeout: .now() + 1)
            let code = self.options.exitWithHost ? (self.lastHostStatus ?? 1) : 0
            Log.shared.info("bye (exit \(code))")
            exit(code)
        }
        if let h = host {
            linkLock.withLock { link = nil }
            h.shutdown(timeout: 2, completion: finish)
        } else {
            finish(nil)
        }
    }

    private func handleSignals() {
        signal(SIGPIPE, SIG_IGN) // a dead host's pipe must not kill the app
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            s.setEventHandler { [weak self] in
                Log.shared.info("got signal \(sig)")
                self?.shutDown()
            }
            s.resume()
            signalSources.append(s)
        }
    }
}
