// Where the keyboard layout in use has the letters a to z: "a" is on another key of a French keyboard than of a US one.
import Carbon.HIToolbox
import Foundation

public enum KeyLayout {
    /// The key of each letter, as it is with ⌘ held (some layouts change then, "Dvorak - QWERTY ⌘"). Empty for one without them.
    public static func letters(in source: TISInputSource) -> [String: UInt16] {
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return [:] }
        let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
        var found: [String: UInt16] = [:]
        data.withUnsafeBytes { bytes in
            guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
            for key in UInt16(0)..<UInt16(51) { // (the main block; the keypad comes after it)
                var dead: UInt32 = 0, length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, key, UInt16(kUCKeyActionDown), UInt32(cmdKey >> 8), UInt32(LMGetKbdType()),
                                            OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, chars.count, &length, &chars)
                guard status == noErr, length == 1, (97...122).contains(chars[0]) else { continue }
                let letter = String(utf16CodeUnits: chars, count: 1)
                if found[letter] == nil { found[letter] = key }
            }
        }
        return found
    }

    /// Of the layout in use. On the main thread only (macOS insists).
    public static func current() -> [String: UInt16] {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else { return [:] }
        return letters(in: source)
    }

    /// One that macOS has, whether the owner added it or not ("com.apple.keylayout.French"): for tests.
    public static func named(_ id: String) -> TISInputSource? {
        let list = TISCreateInputSourceList([kTISPropertyInputSourceID as String: id] as CFDictionary, true)?.takeRetainedValue() as? [TISInputSource]
        return list?.first
    }
}
