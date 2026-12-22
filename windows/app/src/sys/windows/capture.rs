//! Screen pictures on Windows: DXGI Desktop Duplication (Windows 8 and later; fast, tells us when the screen
//! changed, gives the pointer separately), with a GDI fallback for the PCs where it isn't available (some virtual
//! machines and remote sessions, hybrid-graphics laptops where the display hangs off the other GPU).
use super::screens;
use crate::media::yuv::{Bgra, Converter, I420};
use crate::planner::Rect;
use crate::system::{DisplayInfo, SourceError, VideoSource};
use std::time::{Duration, Instant};
use windows::core::Interface;
use windows::Win32::Foundation::{HMODULE, POINT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_9_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, SetThreadDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_ACCESS_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{DrawIconEx, GetCursorInfo, GetIconInfo, GetSystemMetrics, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HCURSOR, ICONINFO, SM_CXCURSOR};

pub fn source(d: &DisplayInfo) -> Result<Box<dyn VideoSource>, String> {
    // Only the owner's lock screen helper, where they have it, can show a locked PC.
    if super::locked::locked() && super::locked::installed() {
        return Ok(match super::locked::LockScreen::new(d) {
            Ok(s) => { crate::info!("showing the lock screen"); Box::new(s) }
            Err(e) => Box::new(super::locked::NotYet::new(e)),
        });
    }
    follow_input_desktop();
    source_here(d)
}

/// Pictures of the desktop this thread is on.
pub fn source_here(d: &DisplayInfo) -> Result<Box<dyn VideoSource>, String> {
    let (device, rect) = screens::device_name(d.id).ok_or("That display is no longer connected.")?;
    match Duplication::new(&device, rect) {
        Ok(s) => { *FALLBACK_SAID.lock().unwrap_or_else(|e| e.into_inner()) = None; Ok(Box::new(s)) }
        Err(e) => {
            // On the lock screen this is retried every few hundred milliseconds: say it once, until it changes.
            let said = format!("{device} ({e})");
            let mut last = FALLBACK_SAID.lock().unwrap_or_else(|e| e.into_inner());
            if last.as_deref() != Some(said.as_str()) {
                crate::info!("Desktop Duplication isn't available for {said}; using GDI capture (said once until it changes)");
                *last = Some(said);
            }
            Ok(Box::new(GdiSource::new(rect)))
        }
    }
}

/// The last "Desktop Duplication isn't available" said, so the same one isn't said again and again.
static FALLBACK_SAID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Self-test, reported: on this PC's main display at its own size, the first picture's GPU copy wait, then reading
/// out and converting the same picture 20 times (the static CI desktop sends one picture).
pub fn picture_timings(d: &DisplayInfo) -> Result<String, String> {
    let (device, rect) = screens::device_name(d.id).ok_or("no display")?;
    let mut s = Duplication::new(&device, rect)?;
    s.configure(None, s.dw & !1, s.dh & !1);
    let mut pic = I420::new(s.dw & !1, s.dh & !1);
    let mut got = false;
    for _ in 0..20 { if s.next(&mut pic, Duration::from_millis(100)).map_err(|e| format!("{e:?}"))? { got = true; break; } }
    if !got { return Err("no picture".into()); }
    let wait = s.took[0];
    let (mut read, mut conv) = (Duration::ZERO, Duration::ZERO);
    for _ in 0..20 { s.compose(&mut pic)?; read += s.took[0] + s.took[1]; conv += s.took[2]; }
    let ms = |d: Duration| d.as_secs_f64() * 1000.0 / 20.0;
    Ok(format!("{}x{}: GPU copy wait {:.2} ms, read out {:.2} ms, convert {:.2} ms a picture", s.dw, s.dh,
        wait.as_secs_f64() * 1000.0, ms(read), ms(conv)))
}

/// Capture follows whichever desktop has the input (after a UAC prompt or the lock screen, Windows switches back
/// to "Default"; an elevated Roost can also see some it otherwise couldn't).
fn follow_input_desktop() {
    unsafe {
        if let Ok(d) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS_FLAGS(0x1000_0000) /* GENERIC_ALL, which SetThreadDesktop needs */) {
            let _ = SetThreadDesktop(d);
            let _ = CloseDesktop(d);
        }
    }
}

/// The pointer as Desktop Duplication reports it: where it is, whether it shows, and its picture.
#[derive(Default)]
struct Pointer {
    visible: bool,
    x: i32,
    y: i32,
    kind: u32,
    w: usize,
    h: usize,
    pitch: usize,
    shape: Vec<u8>,
}

impl Pointer {
    /// Draws the pointer into a BGRA picture whose top-left is at (ox, oy) on the display.
    fn draw(&self, img: &mut [u8], iw: usize, ih: usize, ox: i32, oy: i32) {
        if !self.visible || self.shape.is_empty() { return; }
        let rows = if self.kind == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME.0 as u32 { self.h / 2 } else { self.h };
        for row in 0..rows {
            let ty = self.y - oy + row as i32;
            if ty < 0 || ty >= ih as i32 { continue; }
            for col in 0..self.w {
                let tx = self.x - ox + col as i32;
                if tx < 0 || tx >= iw as i32 { continue; }
                let d = (ty as usize * iw + tx as usize) * 4;
                let px = &mut img[d..d + 4];
                match self.kind {
                    k if k == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME.0 as u32 => {
                        let bit = 0x80u8 >> (col % 8);
                        let and = self.shape[row * self.pitch + col / 8] & bit != 0;
                        let xor = self.shape[(row + rows) * self.pitch + col / 8] & bit != 0;
                        match (and, xor) {
                            (false, false) => { px[0] = 0; px[1] = 0; px[2] = 0; }
                            (false, true) => { px[0] = 255; px[1] = 255; px[2] = 255; }
                            (true, true) => { px[0] ^= 255; px[1] ^= 255; px[2] ^= 255; }
                            (true, false) => {}
                        }
                    }
                    ON_BLACK_AND_WHITE => {
                        let s = &self.shape[row * self.pitch + col * 8..];
                        for c in 0..3 {
                            let (b, w) = (s[c] as i32, s[c + 4] as i32);
                            px[c] = (b + px[c] as i32 * (w - b) / 255).clamp(0, 255) as u8;
                        }
                    }
                    k if k == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR.0 as u32 => {
                        let s = &self.shape[row * self.pitch + col * 4..];
                        if s[3] == 0 { px[..3].copy_from_slice(&s[..3]); } else { px[0] ^= s[0]; px[1] ^= s[1]; px[2] ^= s[2]; }
                    }
                    _ => {
                        let s = &self.shape[row * self.pitch + col * 4..];
                        let a = s[3] as u32;
                        for c in 0..3 { px[c] = ((s[c] as u32 * a + px[c] as u32 * (255 - a)) / 255) as u8; }
                    }
                }
            }
        }
    }
}

/// A pointer's picture as drawn on black and on white, 8 bytes a pixel. Between them they say all a pointer can do to
/// what is under it: cover it, shade it, leave it or turn it round.
const ON_BLACK_AND_WHITE: u32 = 1000;

/// The pointer from Windows itself, for when it isn't drawn on the screen (the curtain is up) and Desktop Duplication
/// has none.
#[derive(Default)]
struct OwnPointer { handle: usize, hot: (i32, i32), seen: (bool, i32, i32) }

impl OwnPointer {
    /// Whether it moved or changed since the last look.
    fn look(&mut self, p: &mut Pointer, display: &Rect) -> bool {
        unsafe {
            let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
            if GetCursorInfo(&mut ci).is_err() { return false; }
            let (shown, handle) = (ci.flags == CURSOR_SHOWING, ci.hCursor.0 as usize);
            let mut changed = false;
            if shown && handle != self.handle {
                if let Some(hot) = cursor_picture(ci.hCursor, p) { (self.handle, self.hot, changed) = (handle, hot, true); }
            }
            let now = (shown, ci.ptScreenPos.x, ci.ptScreenPos.y);
            if now == self.seen && !changed { return false; }
            self.seen = now;
            (p.visible, p.x, p.y) = (shown, now.1 - display.x as i32 - self.hot.0, now.2 - display.y as i32 - self.hot.1);
            true
        }
    }
}

/// Puts the cursor's picture into `p`; its hot spot.
unsafe fn cursor_picture(cursor: HCURSOR, p: &mut Pointer) -> Option<(i32, i32)> {
    let mut ii = ICONINFO::default();
    GetIconInfo(cursor.into(), &mut ii).ok()?;
    let mut bm = BITMAP::default();
    let colour = !ii.hbmColor.is_invalid();
    let of = if colour { ii.hbmColor } else { ii.hbmMask };
    let got = GetObjectW(of.into(), std::mem::size_of::<BITMAP>() as i32, Some((&mut bm as *mut BITMAP).cast()));
    if !ii.hbmMask.is_invalid() { let _ = DeleteObject(ii.hbmMask.into()); }
    if colour { let _ = DeleteObject(ii.hbmColor.into()); }
    // (Without colours the mask holds two pictures, one above the other.)
    let (bw, bh) = (bm.bmWidth, if colour { bm.bmHeight } else { bm.bmHeight / 2 });
    if got == 0 || bw < 1 || bh < 1 || bw > 512 || bh > 512 { return None; }
    // As big as Windows draws it on a screen with bigger text.
    let (w, h) = { let m = GetSystemMetrics(SM_CXCURSOR).clamp(bw, 512); (m, bh * m / bw) };
    let mem = CreateCompatibleDC(None);
    let mut shape = vec![0u8; (w * h * 8) as usize];
    let mut ok = true;
    for (half, under) in [(0usize, 0u8), (4, 255)] {
        let bmi = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h,
            biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() }, ..Default::default() };
        let mut bits = std::ptr::null_mut();
        let Ok(dib) = CreateDIBSection(Some(mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else { ok = false; break };
        let old = SelectObject(mem, dib.into());
        let px = std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize);
        px.fill(under);
        ok &= DrawIconEx(mem, 0, 0, cursor.into(), w, h, 0, None, DI_NORMAL).is_ok();
        let _ = GdiFlush();
        for (d, s) in shape.chunks_exact_mut(8).zip(px.chunks_exact(4)) { d[half..half + 3].copy_from_slice(&s[..3]); }
        SelectObject(mem, old);
        let _ = DeleteObject(dib.into());
    }
    let _ = DeleteDC(mem);
    if !ok { return None; }
    (p.kind, p.w, p.h, p.pitch, p.shape) = (ON_BLACK_AND_WHITE, w as usize, h as usize, w as usize * 8, shape);
    Some((ii.xHotspot as i32 * w / bw, ii.yHotspot as i32 * h / bh))
}

struct Duplication {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    dup: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    /// Desktop size as duplicated (before rotation).
    dw: usize,
    dh: usize,
    rotation: DXGI_MODE_ROTATION,
    display: Rect,
    region: Option<Rect>,
    w: usize,
    h: usize,
    have: bool,
    /// Another part or size was asked for: what is on the screen is shown anew, moved or not.
    anew: bool,
    pointer: Pointer,
    /// In use while the pointer is hidden on the PC's own screens.
    own: Option<OwnPointer>,
    crop: Vec<u8>,
    conv: Converter,
    /// When the last picture came off the screen.
    taken: Option<Instant>,
    /// The last picture's times: the GPU copy until the CPU could read it, reading it out (and the pointer), converting.
    took: [Duration; 3],
}

// The D3D objects are only ever used from the one capture thread that owns this source.
unsafe impl Send for Duplication {}

impl Duplication {
    fn new(device_name: &str, display: Rect) -> Result<Self, String> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(|e| e.to_string())?;
            let mut a = 0;
            while let Ok(adapter) = factory.EnumAdapters1(a) {
                a += 1;
                let mut o = 0;
                while let Ok(output) = adapter.EnumOutputs(o) {
                    o += 1;
                    let desc = output.GetDesc().map_err(|e| e.to_string())?;
                    let name = String::from_utf16_lossy(&desc.DeviceName[..desc.DeviceName.iter().position(|c| *c == 0).unwrap_or(32)]);
                    if !name.eq_ignore_ascii_case(device_name) { continue; }
                    let (mut device, mut ctx) = (None, None);
                    D3D11CreateDevice(&adapter, D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                        Some(&[D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_9_1]), D3D11_SDK_VERSION,
                        Some(&mut device), None, Some(&mut ctx)).map_err(|e| format!("Direct3D: {e}"))?;
                    let (device, ctx) = (device.ok_or("no device")?, ctx.ok_or("no context")?);
                    // DuplicateOutput1 lets Windows convert HDR desktops to ordinary 8-bit colour for us.
                    let dup = match output.cast::<IDXGIOutput5>() {
                        Ok(o5) => o5.DuplicateOutput1(&device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM]),
                        Err(_) => output.cast::<IDXGIOutput1>().map_err(|e| e.to_string())?.DuplicateOutput(&device),
                    }.map_err(|e| format!("DuplicateOutput: {e}"))?;
                    let dd = dup.GetDesc();
                    return Ok(Self { device, ctx, dup, staging: None, dw: dd.ModeDesc.Width as usize, dh: dd.ModeDesc.Height as usize,
                        rotation: dd.Rotation, display, region: None, w: 0, h: 0, have: false, anew: false, pointer: Pointer::default(), own: None,
                        crop: vec![], conv: Converter::default(), taken: None, took: Default::default() });
                }
            }
            Err(format!("no DXGI output for {device_name}"))
        }
    }

    fn staging(&mut self) -> Result<ID3D11Texture2D, String> {
        if let Some(s) = &self.staging { return Ok(s.clone()); }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: self.dw as u32, Height: self.dh as u32, MipLevels: 1, ArraySize: 1, Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 }, Usage: D3D11_USAGE_STAGING,
            BindFlags: 0, CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32, MiscFlags: 0,
        };
        let mut tex = None;
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut tex)).map_err(|e| e.to_string())?; }
        let tex = tex.ok_or("no staging texture")?;
        self.staging = Some(tex.clone());
        Ok(tex)
    }

    /// Copies what is shown out of the staging texture (turning it upright if the display is rotated), draws the
    /// pointer on it, and converts it.
    fn compose(&mut self, out: &mut I420) -> Result<(), String> {
        let staging = self.staging()?;
        let rotated = matches!(self.rotation, DXGI_MODE_ROTATION_ROTATE90 | DXGI_MODE_ROTATION_ROTATE270);
        let (fw, fh) = if rotated { (self.dh, self.dw) } else { (self.dw, self.dh) };
        let r = self.region.unwrap_or(Rect::new(0.0, 0.0, fw as f64, fh as f64));
        let (rx, ry) = (r.x.max(0.0) as usize, r.y.max(0.0) as usize);
        let (rw, rh) = ((r.w as usize).min(fw.saturating_sub(rx)), (r.h as usize).min(fh.saturating_sub(ry)));
        if rw < 2 || rh < 2 { return Err("nothing to show".into()); }
        self.crop.resize(rw * rh * 4, 0);
        let t = Instant::now();
        unsafe {
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut map)).map_err(|e| e.to_string())?;
            self.took[0] = t.elapsed();
            let pitch = map.RowPitch as usize;
            let src = std::slice::from_raw_parts(map.pData as *const u8, pitch * self.dh);
            if !rotated && self.rotation != DXGI_MODE_ROTATION_ROTATE180 {
                for y in 0..rh {
                    let s = (ry + y) * pitch + rx * 4;
                    self.crop[y * rw * 4..(y + 1) * rw * 4].copy_from_slice(&src[s..s + rw * 4]);
                }
            } else {
                // Upright (x, y) on the display ← (sx, sy) in the duplicated, unrotated desktop.
                for y in 0..rh {
                    for x in 0..rw {
                        let (ux, uy) = (rx + x, ry + y);
                        let (sx, sy) = match self.rotation {
                            DXGI_MODE_ROTATION_ROTATE90 => (uy, self.dh - 1 - ux),
                            DXGI_MODE_ROTATION_ROTATE180 => (self.dw - 1 - ux, self.dh - 1 - uy),
                            _ => (self.dw - 1 - uy, ux), // 270
                        };
                        let s = sy * pitch + sx * 4;
                        self.crop[(y * rw + x) * 4..(y * rw + x) * 4 + 4].copy_from_slice(&src[s..s + 4]);
                    }
                }
            }
            self.ctx.Unmap(&staging, 0);
        }
        self.pointer.draw(&mut self.crop, rw, rh, rx as i32, ry as i32);
        self.took[1] = t.elapsed() - self.took[0];
        let src = Bgra { width: rw, height: rh, stride: rw * 4, data: &self.crop };
        self.conv.convert(&src, self.w, self.h, out);
        self.took[2] = t.elapsed() - self.took[0] - self.took[1];
        Ok(())
    }
}

impl VideoSource for Duplication {
    fn configure(&mut self, region: Option<Rect>, w: usize, h: usize) {
        self.region = region;
        self.w = w;
        self.h = h;
        self.anew = true;
    }

    fn next(&mut self, out: &mut I420, timeout: Duration) -> Result<bool, SourceError> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut res: Option<IDXGIResource> = None;
        let until = Instant::now() + timeout;
        if super::ui::arrow_hidden() != self.own.is_some() { self.own = if self.own.is_none() { Some(OwnPointer::default()) } else { None }; }
        unsafe {
            // Nothing tells of a hidden pointer's moves, so look often.
            let mut moved = std::mem::take(&mut self.anew) && self.have;
            loop {
                let left = until.saturating_duration_since(Instant::now());
                if let Some(o) = &mut self.own { moved |= o.look(&mut self.pointer, &self.display); }
                let wait = if moved { Duration::ZERO } else if self.own.is_some() { left.min(Duration::from_millis(8)) } else { left };
                match self.dup.AcquireNextFrame(wait.as_millis() as u32, &mut info, &mut res) {
                Ok(()) => break,
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    if moved && self.have { self.taken = Some(Instant::now()); self.compose(out).map_err(SourceError::Lost)?; return Ok(true); }
                    if left.is_zero() || self.own.is_none() { return Ok(false); }
                }
                // ACCESS_LOST: a mode change, full-screen app, the lock screen or a UAC prompt. Rebuild.
                Err(e) => return Err(SourceError::Lost(e.message())),
                }
            }
            self.taken = Some(Instant::now());
            let mut changed = moved;
            if info.LastMouseUpdateTime != 0 && self.own.is_none() {
                self.pointer.visible = info.PointerPosition.Visible.as_bool();
                self.pointer.x = info.PointerPosition.Position.x;
                self.pointer.y = info.PointerPosition.Position.y;
                changed = true;
            }
            if info.PointerShapeBufferSize > 0 && self.own.is_none() {
                let mut buf = vec![0u8; info.PointerShapeBufferSize as usize];
                let mut needed = 0u32;
                let mut si = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
                if self.dup.GetFramePointerShape(buf.len() as u32, buf.as_mut_ptr().cast(), &mut needed, &mut si).is_ok() {
                    self.pointer.kind = si.Type;
                    self.pointer.w = si.Width as usize;
                    self.pointer.h = si.Height as usize;
                    self.pointer.pitch = si.Pitch as usize;
                    self.pointer.shape = buf;
                }
            }
            if info.LastPresentTime != 0 {
                if let Some(r) = res.as_ref() {
                    if let (Ok(tex), Ok(staging)) = (r.cast::<ID3D11Texture2D>(), self.staging()) {
                        self.ctx.CopyResource(&staging, &tex);
                        self.have = true;
                        changed = true;
                    }
                }
            }
            let _ = self.dup.ReleaseFrame();
            if !changed || !self.have { return Ok(false); }
        }
        self.compose(out).map_err(SourceError::Lost)?;
        Ok(true)
    }

    fn taken(&self) -> Option<Instant> { self.taken }

    fn took(&self) -> [Duration; 3] { self.took }

    fn name(&self) -> String { format!("Desktop Duplication {}x{}", self.display.w, self.display.h) }
}

/// GDI: BitBlt from the screen. No change notification, so each picture is compared with the last.
struct GdiSource {
    display: Rect,
    region: Option<Rect>,
    w: usize,
    h: usize,
    last: Vec<u8>,
    buf: Vec<u8>,
    conv: Converter,
    last_at: Instant,
}

unsafe impl Send for GdiSource {}

impl GdiSource {
    fn new(display: Rect) -> Self {
        Self { display, region: None, w: 0, h: 0, last: vec![], buf: vec![], conv: Converter::default(), last_at: Instant::now() }
    }

    fn grab(&mut self, r: Rect) -> Result<(), String> {
        let (x, y, w, h) = ((self.display.x + r.x) as i32, (self.display.y + r.y) as i32, r.w as i32, r.h as i32);
        unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = w;
            bmi.bmiHeader.biHeight = -h; // top-down
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            let mut bits = std::ptr::null_mut();
            let result = (|| -> Result<(), String> {
                let dib = CreateDIBSection(Some(mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0).map_err(|e| e.to_string())?;
                let old = SelectObject(mem, dib.into());
                let r = BitBlt(mem, 0, 0, w, h, Some(screen), x, y, SRCCOPY | CAPTUREBLT).map_err(|e| e.to_string());
                // The pointer isn't part of the screen's picture: draw it like Windows would.
                let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
                if GetCursorInfo(&mut ci).is_ok() && ci.flags == CURSOR_SHOWING {
                    let mut ii = ICONINFO::default();
                    if GetIconInfo(ci.hCursor.into(), &mut ii).is_ok() {
                        let p = POINT { x: ci.ptScreenPos.x - x - ii.xHotspot as i32, y: ci.ptScreenPos.y - y - ii.yHotspot as i32 };
                        let _ = DrawIconEx(mem, p.x, p.y, ci.hCursor.into(), 0, 0, 0, None, DI_NORMAL);
                        if !ii.hbmMask.is_invalid() { let _ = DeleteObject(ii.hbmMask.into()); }
                        if !ii.hbmColor.is_invalid() { let _ = DeleteObject(ii.hbmColor.into()); }
                    }
                }
                if r.is_ok() {
                    let n = (w * h * 4) as usize;
                    self.buf.resize(n, 0);
                    std::ptr::copy_nonoverlapping(bits as *const u8, self.buf.as_mut_ptr(), n);
                }
                SelectObject(mem, old);
                let _ = DeleteObject(dib.into());
                r
            })();
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            result
        }
    }
}

impl VideoSource for GdiSource {
    fn configure(&mut self, region: Option<Rect>, w: usize, h: usize) {
        self.region = region;
        self.w = w;
        self.h = h;
        self.last.clear();
    }

    fn next(&mut self, out: &mut I420, timeout: Duration) -> Result<bool, SourceError> {
        // Look about every 33 ms at most; the session paces the frame rate itself.
        let wait = Duration::from_millis(33).saturating_sub(self.last_at.elapsed()).min(timeout);
        std::thread::sleep(wait);
        self.last_at = Instant::now();
        let r = self.region.unwrap_or(Rect::new(0.0, 0.0, self.display.w, self.display.h));
        self.grab(r).map_err(SourceError::Lost)?;
        if self.buf == self.last { return Ok(false); }
        std::mem::swap(&mut self.buf, &mut self.last);
        let src = Bgra { width: r.w as usize, height: r.h as usize, stride: r.w as usize * 4, data: &self.last };
        self.conv.convert(&src, self.w, self.h, out);
        Ok(true)
    }

    fn taken(&self) -> Option<Instant> { Some(self.last_at) }

    fn name(&self) -> String { format!("GDI {}x{}", self.display.w, self.display.h) }
}

#[cfg(test)]
mod pointer_tests {
    use super::*;
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_MOVE, MOUSEINPUT};

    fn nudge(dx: i32) {
        let i = INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy: 1, dwFlags: MOUSEEVENTF_MOVE, ..Default::default() } } };
        unsafe { SendInput(&[i], std::mem::size_of::<INPUT>() as i32); }
    }

    /// The pointer to the middle of the screen. At an edge it can't move on, and Windows then says nothing of it: these
    /// tests, one after the other, pushed it there and took that for a hidden pointer.
    fn to_the_middle(r: Rect) {
        let (x, y) = r.mid();
        unsafe { windows::Win32::UI::WindowsAndMessaging::SetCursorPos(x as i32, y as i32).unwrap(); }
    }

    /// Where the pointer is in the pictures, and how many of its pixels cover what is under it.
    fn moved(d: &mut Duplication) -> (bool, i32, usize, usize) {
        let mut pic = I420::new(640, 360);
        let mut pictures = 0;
        for i in 0..20 { nudge(if i % 4 == 0 { -3 } else { 9 }); if d.next(&mut pic, Duration::from_millis(50)).unwrap() { pictures += 1; } }
        let p = &d.pointer;
        let (mut grey, (w, h)) = (vec![128u8; 128 * 128 * 4], (128, 128));
        p.draw(&mut grey, w, h, p.x - 8, p.y - 8);
        (p.visible, p.x, grey.chunks(4).filter(|c| c[0] != 128).count(), pictures)
    }

    /// What Windows itself says of the pointer on the screen.
    fn windows_draws_it(d: &Duplication) -> bool {
        let mut drawn = false;
        for i in 0..10 {
            nudge(if i % 2 == 0 { 5 } else { -5 });
            let (mut info, mut res) = (DXGI_OUTDUPL_FRAME_INFO::default(), None);
            if unsafe { d.dup.AcquireNextFrame(50, &mut info, &mut res) }.is_ok() {
                drawn |= info.LastMouseUpdateTime != 0 && info.PointerPosition.Visible.as_bool();
                let _ = unsafe { d.dup.ReleaseFrame() };
            }
        }
        drawn
    }

    /// Only for the test below: the curtain up in a program of its own, until it is killed.
    #[test]
    #[ignore]
    fn hide_until_killed() {
        assert!(super::super::ui::curtain(true));
        std::thread::sleep(Duration::from_secs(30));
    }

    /// A Roost that crashes or is stopped leaves the PC with its pointer.
    #[test]
    fn the_pointer_is_back_when_roost_is_killed() {
        if std::env::var_os("CI").is_none() { return; }
        let _turn = super::super::the_screen();
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        let (dev, rect) = screens::device_name(main.id).unwrap();
        let d = match Duplication::new(&dev, rect) { Ok(d) => d, Err(e) => return println!("no duplication here: {e}") };
        to_the_middle(main.rect);
        assert!(windows_draws_it(&d));
        let mut other = std::process::Command::new(std::env::current_exe().unwrap()).args(["hide_until_killed", "--ignored"]).spawn().unwrap();
        std::thread::sleep(Duration::from_secs(2));
        let hidden = !windows_draws_it(&d);
        other.kill().unwrap();
        let _ = other.wait();
        std::thread::sleep(Duration::from_millis(700));
        let back = windows_draws_it(&d);
        println!("pointer hidden by another: {hidden}, back once it was killed: {back}");
        assert!(hidden && back);
    }

    /// With the curtain up the PC's own screen has no pointer, and the viewer's picture still does. Moves the real
    /// mouse and blacks out the screen, so on GitHub's machines only.
    #[test]
    fn the_viewer_still_sees_the_hidden_pointer() {
        if std::env::var_os("CI").is_none() { return; }
        let _turn = super::super::the_screen();
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        let (dev, rect) = screens::device_name(main.id).unwrap();
        let mut d = match Duplication::new(&dev, rect) { Ok(d) => d, Err(e) => return println!("no duplication here: {e}") };
        d.configure(None, 640, 360);
        to_the_middle(main.rect);
        let before = moved(&mut d);
        println!("pointer before: {before:?}");
        assert!(super::super::ui::curtain(true));
        std::thread::sleep(Duration::from_millis(300));
        assert!(super::super::ui::arrow_hidden());
        let hidden = moved(&mut d);
        println!("pointer hidden: {hidden:?}");
        // What Windows draws, without our own look at it.
        let drawn = windows_draws_it(&d);
        super::super::ui::curtain(false);
        std::thread::sleep(Duration::from_millis(300));
        let after = moved(&mut d);
        println!("pointer after: {after:?}");
        assert!(!drawn, "Windows still draws it");
        assert!(before.0 && hidden.0 && after.0);
        assert!(hidden.1 > before.1 && after.1 > hidden.1, "it moves");
        // (What is under it can change its shape meanwhile, so as it was before or after.)
        let same = |shown: usize| hidden.2.abs_diff(shown) * 4 < shown;
        assert!(hidden.2 > 20 && (same(before.2) || same(after.2)), "the same arrow: {}, {} and {} pixels", before.2, hidden.2, after.2);
        assert!(hidden.3 >= 10, "its moves make pictures: {}", hidden.3);
        // Another size is shown at once, without waiting for something on the screen to move (a blinking cursor is
        // enough, so not waiting at all is the test). Here, as a program may read each display only once at a time.
        let mut pic = I420::new(640, 360);
        for (w, h) in [(320, 180), (640, 360), (480, 270)] {
            let until = Instant::now() + Duration::from_secs(10);
            while d.next(&mut pic, Duration::from_millis(100)).unwrap() { assert!(Instant::now() < until, "the screen never stood still"); }
            d.configure(None, w, h);
            pic = I420::new(w, h);
            assert!(d.next(&mut pic, Duration::ZERO).unwrap(), "{w}x{h} at once");
        }
    }
}
