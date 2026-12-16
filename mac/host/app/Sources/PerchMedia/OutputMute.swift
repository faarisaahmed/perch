// The Mac's speakers turned off while a viewer hides the Mac, on a macOS without Core Audio taps (before 14.2; after
// it SoundTapper does this and more). The sound output itself is muted: ScreenCaptureKit takes the sound before the
// output's volume, so the viewer still hears everything (`Perch --mute-check` proves it on a Mac).
//
// Unlike a tap, this changes a setting of the Mac, so it must always be put back: when the viewer shows the Mac
// again, when the session ends, and, should Perch have crashed in between, when it next starts (`saved`). Somebody who
// turned the sound back on at the Mac meanwhile keeps it on.
import Foundation
import CoreAudio

/// One sound output, as much of it as muting needs. Volumes are per element (master, or left and right).
public protocol MutableOutput {
    var uid: String { get }
    /// Elements with a mute switch, and whether it is on; empty when the output has none.
    var mutes: [UInt32: Bool] { get }
    var volumes: [UInt32: Float] { get }
    func setMute(_ element: UInt32, _ on: Bool)
    func setVolume(_ element: UInt32, _ level: Float)
}

public final class OutputMute {
    /// What was changed: the output, the mute switches that were off, and (an output without any) its volumes.
    public struct Saved: Codable, Equatable {
        public var uid: String
        public var unmuted: [UInt32]
        public var volumes: [UInt32: Float]
    }

    private let main: () -> MutableOutput?
    private let find: (String) -> MutableOutput?
    private let load: () -> Saved?
    private let store: (Saved?) -> Void
    public private(set) var isOn = false
    public var log: (String) -> Void = { _ in }

    public init(main: @escaping () -> MutableOutput?, find: @escaping (String) -> MutableOutput?,
                load: @escaping () -> Saved?, store: @escaping (Saved?) -> Void) {
        self.main = main; self.find = find; self.load = load; self.store = store
    }

    public func set(_ on: Bool) {
        guard on != isOn else { return }
        isOn = on
        if on { mute() } else { restore() }
    }

    /// The Mac plays on another output now (headphones plugged in): that one is muted instead.
    public func outputsChanged() {
        guard isOn, let now = main(), now.uid != load()?.uid else { return }
        restore()
        mute()
    }

    /// At launch: what a crashed Perch left muted.
    public func recover() { if load() != nil { restore() } }

    private func mute() {
        guard let out = main() else { return }
        let mutes = out.mutes
        var saved = Saved(uid: out.uid, unmuted: mutes.filter { !$0.value }.map(\.key).sorted(), volumes: [:])
        if mutes.isEmpty { saved.volumes = out.volumes.filter { $0.value > 0 } }
        if mutes.isEmpty && out.volumes.isEmpty { log("speakers: this output can't be turned off"); return }
        // Written down before anything is changed. (Nothing to put back when it was silent already.)
        guard !saved.unmuted.isEmpty || !saved.volumes.isEmpty else { return }
        store(saved)
        for e in saved.unmuted { out.setMute(e, true) }
        for e in saved.volumes.keys { out.setVolume(e, 0) }
        log("speakers: off while the Mac is hidden")
    }

    private func restore() {
        guard let saved = load() else { return }
        // Unplugged: macOS keeps each output's own settings, so it is put back when it returns (recover at launch, or the
        // next time the Mac is hidden and shown).
        guard let out = find(saved.uid) else { return }
        let mutes = out.mutes, volumes = out.volumes
        for e in saved.unmuted where mutes[e] == true { out.setMute(e, false) }
        for (e, v) in saved.volumes where (volumes[e] ?? 0) <= 0.001 { out.setVolume(e, v) }
        store(nil)
        log("speakers: as they were")
    }
}

extension OutputMute {
    /// Whether the Mac's sound is turned off this way: where a tap can't do it.
    public static var needed: Bool { !SoundTap.available }

    /// The Mac's own outputs, remembering in Perch's preferences.
    public static func system() -> OutputMute {
        let key = "mutedOutput"
        return OutputMute(
            main: { AudioOutputs.list().first(where: \.isDefault).map(SystemOutput.init) },
            find: { uid in AudioOutputs.list().first { $0.uid == uid }.map(SystemOutput.init) },
            load: { UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(Saved.self, from: $0) } },
            store: {
                if let s = $0, let d = try? JSONEncoder().encode(s) { UserDefaults.standard.set(d, forKey: key) } else { UserDefaults.standard.removeObject(forKey: key) }
                UserDefaults.standard.synchronize() // it must outlive a crash a moment later
            })
    }
}

private struct SystemOutput: MutableOutput {
    let device: AudioOutput
    var uid: String { device.uid }

    private func address(_ selector: AudioObjectPropertySelector, _ e: UInt32) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeOutput, mElement: e)
    }

    /// The whole output's switch if it can be set, else left's and right's.
    private func read<T>(_ selector: AudioObjectPropertySelector, _ zero: T) -> [UInt32: T] {
        func one(_ e: UInt32) -> T? {
            var a = address(selector, e), can = DarwinBoolean(false), v = zero
            var size = UInt32(MemoryLayout<T>.size)
            guard AudioObjectHasProperty(device.id, &a), AudioObjectIsPropertySettable(device.id, &a, &can) == noErr, can.boolValue,
                  withUnsafeMutablePointer(to: &v, { AudioObjectGetPropertyData(device.id, &a, 0, nil, &size, $0) }) == noErr else { return nil }
            return v
        }
        if let v = one(kAudioObjectPropertyElementMain) { return [kAudioObjectPropertyElementMain: v] }
        var all: [UInt32: T] = [:]
        for e in [UInt32(1), 2] { all[e] = one(e) }
        return all
    }

    private func write<T>(_ selector: AudioObjectPropertySelector, _ e: UInt32, _ value: T) {
        var a = address(selector, e), v = value
        _ = withUnsafePointer(to: &v) { AudioObjectSetPropertyData(device.id, &a, 0, nil, UInt32(MemoryLayout<T>.size), $0) }
    }

    var mutes: [UInt32: Bool] { read(kAudioDevicePropertyMute, UInt32(0)).mapValues { $0 != 0 } }
    var volumes: [UInt32: Float] { read(kAudioDevicePropertyVolumeScalar, Float32(0)) }
    func setMute(_ element: UInt32, _ on: Bool) { write(kAudioDevicePropertyMute, element, UInt32(on ? 1 : 0)) }
    func setVolume(_ element: UInt32, _ level: Float) { write(kAudioDevicePropertyVolumeScalar, element, Float32(level)) }
}
