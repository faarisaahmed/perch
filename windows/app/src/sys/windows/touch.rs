//! Two fingers on the screen, for a pinch (planner.rs): Windows' synthetic touch, which apps take for a touch screen's.
use crate::planner::Touch;
use std::cell::Cell;
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Controls::{CreateSyntheticPointerDevice, HSYNTHETICPOINTERDEVICE, POINTER_FEEDBACK_NONE, POINTER_TYPE_INFO, POINTER_TYPE_INFO_0};
use windows::Win32::UI::Input::Pointer::{InjectSyntheticPointerInput, POINTER_FLAGS, POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_INRANGE, POINTER_FLAG_UP, POINTER_FLAG_UPDATE, POINTER_INFO, POINTER_TOUCH_INFO};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, PT_TOUCH, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};

thread_local! {
    /// Made at the first pinch, and kept: all input is sent from one thread.
    static DEVICE: Cell<Option<HSYNTHETICPOINTERDEVICE>> = const { Cell::new(None) };
}

pub fn send(phase: Touch, fingers: [(f64, f64); 2]) -> windows::core::Result<()> {
    let device = match DEVICE.get() {
        Some(d) => d,
        None => {
            let d = unsafe { CreateSyntheticPointerDevice(PT_TOUCH, 2, POINTER_FEEDBACK_NONE)? };
            DEVICE.set(Some(d));
            d
        }
    };
    // Counted from the virtual screen's top left corner, which isn't 0,0 with a display left of or above the main one.
    let (vx, vy) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN)) };
    let inject = |flags: POINTER_FLAGS| {
        let info = [0, 1].map(|i| {
            let at = POINT { x: fingers[i].0 as i32 - vx, y: fingers[i].1 as i32 - vy };
            let pointer = POINTER_INFO { pointerType: PT_TOUCH, pointerId: i as u32, pointerFlags: flags, ptPixelLocation: at, ..Default::default() };
            POINTER_TYPE_INFO { r#type: PT_TOUCH, Anonymous: POINTER_TYPE_INFO_0 { touchInfo: POINTER_TOUCH_INFO { pointerInfo: pointer, ..Default::default() } } }
        });
        unsafe { InjectSyntheticPointerInput(device, &info) }
    };
    let down = POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT;
    match phase {
        Touch::Down => inject(down),
        // If Windows has lifted the fingers by itself, put them down again.
        Touch::Move => inject(POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT).or_else(|_| inject(down)),
        Touch::Up => inject(POINTER_FLAG_UP),
    }
}
