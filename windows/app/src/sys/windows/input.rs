//! Performs planned input with SendInput. Every event Roost sends is marked (dwExtraInfo = ROOST_MARK) so the
//! privacy curtain can tell the viewer's keys from ones pressed at the PC itself (only the latter lift it).
use crate::keymap::Key;
use crate::planner::{Button, Planned, Touch};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, CURSORINFO, CURSOR_SHOWING, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};

/// "ROOST" in the low bytes.
pub const ROOST_MARK: usize = 0x524F_4F53;

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: ROOST_MARK } } }
}

fn key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: ROOST_MARK } } }
}

/// Where the keyboard layout of the window in front has a letter.
pub fn letter_key(c: char) -> Option<Key> {
    unsafe { letter_key_in(c, GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None))) }
}

fn letter_key_in(c: char, layout: HKL) -> Option<Key> {
    // By the letter's virtual key, which is what shortcuts go by. (VkKeyScanExW says which key types it: on a Turkish one "i" is another.)
    let code = unsafe { MapVirtualKeyExW(c.to_ascii_uppercase() as u32, MAPVK_VK_TO_VSC_EX, Some(layout)) };
    (1..=0xFF).contains(&code).then_some(Key::Scan { code: code as u16, ext: false })
}

#[cfg(test)]
mod layout_tests {
    use super::*;
    use windows::core::w;

    #[test]
    fn letters_are_found_where_the_layout_has_them() {
        let at = |c, l| match letter_key_in(c, l) { Some(Key::Scan { code, .. }) => code, _ => 0 };
        unsafe {
            let french = LoadKeyboardLayoutW(w!("0000040c"), KLF_NOTELLSHELL).unwrap();
            assert_eq!((at('a', french), at('q', french), at('w', french), at('z', french), at('c', french)), (0x10, 0x1E, 0x2C, 0x11, 0x2E));
            let german = LoadKeyboardLayoutW(w!("00000407"), KLF_NOTELLSHELL).unwrap();
            assert_eq!((at('z', german), at('y', german)), (0x15, 0x2C));
            let turkish = LoadKeyboardLayoutW(w!("0000041f"), KLF_NOTELLSHELL).unwrap();
            assert_eq!((at('i', turkish), at('c', turkish)), (0x17, 0x2E));
            let russian = LoadKeyboardLayoutW(w!("00000419"), KLF_NOTELLSHELL).unwrap();
            assert_eq!((at('a', russian), at('c', russian)), (0x1E, 0x2E));
            let us = LoadKeyboardLayoutW(w!("00000409"), KLF_NOTELLSHELL).unwrap();
            assert_eq!((at('a', us), at('z', us)), (0x1E, 0x2C));
        }
    }
}

/// A pixel of the virtual desktop in SendInput's 0–65535 absolute coordinates.
fn absolute(x: f64, y: f64) -> (i32, i32) {
    unsafe {
        let (vx, vy) = (GetSystemMetrics(SM_XVIRTUALSCREEN) as f64, GetSystemMetrics(SM_YVIRTUALSCREEN) as f64);
        let (vw, vh) = (GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2) as f64, GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2) as f64);
        ((((x - vx) * 65535.0 / (vw - 1.0)).round()) as i32, (((y - vy) * 65535.0 / (vh - 1.0)).round()) as i32)
    }
}

fn pointer_hidden() -> bool {
    let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
    unsafe { GetCursorInfo(&mut ci).is_ok() && ci.flags.0 & CURSOR_SHOWING.0 == 0 }
}

pub fn post(plan: &[Planned]) {
    let mut inputs: Vec<INPUT> = Vec::with_capacity(plan.len() * 2);
    for p in plan {
        match p {
            Planned::Move { x, y } => {
                let (ax, ay) = absolute(*x, *y);
                inputs.push(mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0));
            }
            Planned::Nudge { dx, dy } => inputs.push(mouse(MOUSEEVENTF_MOVE, dx.round() as i32, dy.round() as i32, 0)),
            Planned::Button { b, down, x, y, nudged } => {
                let (ax, ay) = absolute(*x, *y);
                let f = match (b, down) {
                    (Button::Left, true) => MOUSEEVENTF_LEFTDOWN, (Button::Left, false) => MOUSEEVENTF_LEFTUP,
                    (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN, (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
                    (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN, (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
                };
                // (A game that hides the pointer and turns by the movement: a click that also went to a place on the screen turned
                // it too. Where the pointer shows, the viewer's page draws it at that place, and the click belongs there.)
                if *nudged && pointer_hidden() { inputs.push(mouse(f, 0, 0, 0)); continue; }
                inputs.push(mouse(f | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0));
            }
            Planned::Wheel { dx, dy, .. } => {
                if *dy != 0 { inputs.push(mouse(MOUSEEVENTF_WHEEL, 0, 0, *dy)); }
                if *dx != 0 { inputs.push(mouse(MOUSEEVENTF_HWHEEL, 0, 0, *dx)); }
            }
            Planned::Touch { phase, a, b } => {
                flush(&mut inputs);
                if let Err(e) = super::touch::send(*phase, [*a, *b]) {
                    if *phase == Touch::Down { crate::log::write("WARN", "input", &format!("Windows took no pinch: {e}")); }
                }
            }
            Planned::Key { key: Key::Scan { code, ext }, down } => {
                let mut f = KEYEVENTF_SCANCODE;
                if *ext { f |= KEYEVENTF_EXTENDEDKEY; }
                if !down { f |= KEYEVENTF_KEYUP; }
                inputs.push(key(0, *code, f));
            }
            Planned::Key { key: Key::Vk(vk), down } => inputs.push(key(*vk, 0, if *down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP })),
            Planned::Text(s) => {
                // Typed text carries no modifiers of its own: each UTF-16 unit goes as a Unicode "key".
                for u in s.encode_utf16() {
                    inputs.push(key(0, u, KEYEVENTF_UNICODE));
                    inputs.push(key(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
            }
            Planned::Sys(k) => {
                flush(&mut inputs);
                super::brightness::step(k == "brightnessUp");
            }
        }
    }
    flush(&mut inputs);
}

fn flush(inputs: &mut Vec<INPUT>) {
    if inputs.is_empty() { return; }
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if (sent as usize) < inputs.len() {
        // Usually UIPI: the window under the pointer belongs to an app running as administrator, or the PC is on its
        // lock screen. Every key and pointer move fails then, so say it at most every 10 seconds, with a count.
        use std::sync::atomic::{AtomicU64, Ordering};
        static LAST_MS: AtomicU64 = AtomicU64::new(0);
        static HELD: AtomicU64 = AtomicU64::new(0);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let last = LAST_MS.load(Ordering::Relaxed);
        if last == 0 || now.saturating_sub(last) >= 10_000 {
            LAST_MS.store(now, Ordering::Relaxed);
            let held = HELD.swap(0, Ordering::Relaxed);
            let more = if held > 0 { format!("; {held} more times since the last report") } else { String::new() };
            crate::log::write("WARN", "input", &format!("Windows took {sent} of {} input events (the lock screen, or an administrator app in front?){more}", inputs.len()));
        } else {
            HELD.fetch_add(1, Ordering::Relaxed);
        }
    }
    inputs.clear();
}
