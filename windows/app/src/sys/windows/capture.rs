//! Screen pictures on Windows: DXGI Desktop Duplication (Windows 8 and later; fast, tells us when the screen
//! changed, gives the pointer separately), with a GDI fallback for the PCs where it isn't available (some virtual
//! machines and remote sessions, hybrid-graphics laptops where the display hangs off the other GPU).
use super::screens;
use crate::pointer::{see_through, Look, Looker, Shape};
use crate::media::yuv::{Bgra, Converter, I420};
use crate::planner::Rect;
use crate::system::{DisplayInfo, SourceError, VideoSource};
use std::ops::Range;
use std::time::{Duration, Instant};
use windows::core::Interface;
use windows::Win32::Foundation::{RECT, HMODULE, POINT};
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
    for _ in 0..20 { s.stale = Stale::All; s.compose(&mut pic)?; read += s.took[0] + s.took[1]; conv += s.took[2]; }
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
    /// The rows of the picture that `draw` would draw on, as they are now, and where each starts in it.
    fn under(&self, img: &[u8], iw: usize, ih: usize, ox: i32, oy: i32) -> Vec<(usize, Vec<u8>)> {
        if !self.visible || self.shape.is_empty() { return vec![]; }
        let (x0, x1) = ((self.x - ox).clamp(0, iw as i32) as usize, (self.x - ox + self.w as i32).clamp(0, iw as i32) as usize);
        let (y0, y1) = ((self.y - oy).clamp(0, ih as i32) as usize, (self.y - oy + self.h as i32).clamp(0, ih as i32) as usize);
        (y0..y1).map(|y| { let at = (y * iw + x0) * 4; (at, img[at..at + (x1 - x0) * 4].to_vec()) }).collect()
    }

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

/// The pointer for a viewer that draws it itself.
pub fn pointer_looker() -> Looker {
    let mut handle = 0usize;
    Box::new(move || unsafe {
        let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
        // (The lock screen's picture has its pointer in it, and an administrator prompt's desktop isn't ours to ask about.)
        let ours = !super::locked::in_picture() && GetCursorInfo(&mut ci).is_ok();
        let mut look = Look { shown: ours && ci.flags == CURSOR_SHOWING, x: ci.ptScreenPos.x as f64, y: ci.ptScreenPos.y as f64, shape: None };
        if look.shown && ci.hCursor.0 as usize != handle {
            let mut p = Pointer::default();
            if let Some((hx, hy)) = cursor_picture(ci.hCursor, &mut p) {
                handle = ci.hCursor.0 as usize;
                look.shape = Some(Shape { w: p.w, h: p.h, hx, hy, rgba: see_through(&p.shape, p.w, p.h) });
            }
        }
        look
    })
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
    /// Stands in until there is a first picture (`meanwhile`).
    stand_in: Option<GdiSource>,
    pointer: Pointer,
    /// The viewer sees it in the picture; otherwise it draws it itself, and moves of the pointer alone make no picture.
    draws: bool,
    /// In use while the pointer is hidden on the PC's own screens.
    own: Option<OwnPointer>,
    /// What is shown, without the pointer, as of the last compose; `stale` says what of it is older than the staging texture.
    crop: Vec<u8>,
    stale: Stale,
    /// The rows of it the pointer was drawn on in the last picture.
    drawn_on: Range<usize>,
    /// When the whole screen was last copied, not only what Windows said had changed.
    whole_at: Instant,
    conv: Converter,
    #[cfg(test)]
    proof: Option<Proof>,
    /// When the last picture came off the screen.
    taken: Option<Instant>,
    /// The last picture's times: the GPU copy until the CPU could read it, reading it out (and the pointer), converting.
    took: [Duration; 3],
}

/// The parts of the screen that changed since they were last read, in its own pixels.
enum Stale { All, Parts(Vec<RECT>) }

/// Whether a part of the screen is in what is shown of it, as compose() cuts that out.
fn meets(p: &RECT, r: Rect) -> bool {
    let (x, y) = (r.x.max(0.0) as i32, r.y.max(0.0) as i32);
    p.right > x && p.bottom > y && p.left < x + r.w as i32 && p.top < y + r.h as i32
}

/// Copying the whole screen for a few letters typed took 10 to 20 ms a picture without a graphics chip, and at 4K is 33 MB
/// each time with one. So only what Windows says has changed is copied, but all of it this often: should a driver ever
/// leave something out, it isn't wrong for long.
const WHOLE_EVERY: Duration = Duration::from_secs(2);
/// Copied whole when it is more than this share of the screen, or in more pieces.
const MOSTLY: f64 = 0.6;
const MOST_PARTS: usize = 64;

/// For the tests: every picture made of changed parts, against the whole screen copied at the same moment.
#[cfg(test)]
#[derive(Default)]
struct Proof { parts: u32, whole: u32, wrong: u32, share: f64, on: bool }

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
                        rotation: dd.Rotation, display, region: None, w: 0, h: 0, have: false, anew: false, stand_in: None, pointer: Pointer::default(), draws: true, own: None,
                        crop: vec![], stale: Stale::All, drawn_on: 0..0, whole_at: Instant::now(), conv: Converter::default(), taken: None, took: Default::default(),
                        #[cfg(test)] proof: None });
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

    fn upright(&self) -> bool {
        !matches!(self.rotation, DXGI_MODE_ROTATION_ROTATE90 | DXGI_MODE_ROTATION_ROTATE180 | DXGI_MODE_ROTATION_ROTATE270)
    }

    /// What changed on the screen with the picture just taken, or None for all of it.
    unsafe fn changed(&self, info: &DXGI_OUTDUPL_FRAME_INFO) -> Option<Vec<RECT>> {
        if !self.have || !self.upright() || info.TotalMetadataBufferSize == 0 || self.whole_at.elapsed() > WHOLE_EVERY { return None; }
        let bytes = info.TotalMetadataBufferSize as usize;
        let mut moves = vec![DXGI_OUTDUPL_MOVE_RECT::default(); bytes / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>() + 1];
        let mut dirty = vec![RECT::default(); bytes / std::mem::size_of::<RECT>() + 1];
        let mut n = 0u32;
        self.dup.GetFrameMoveRects(std::mem::size_of_val(&moves[..]) as u32, moves.as_mut_ptr(), &mut n).ok()?;
        moves.truncate(n as usize / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>());
        self.dup.GetFrameDirtyRects(std::mem::size_of_val(&dirty[..]) as u32, dirty.as_mut_ptr(), &mut n).ok()?;
        dirty.truncate(n as usize / std::mem::size_of::<RECT>());
        // (What was moved is read again where it went.)
        let (dw, dh) = (self.dw as i32, self.dh as i32);
        let parts: Vec<RECT> = moves.iter().map(|m| m.DestinationRect).chain(dirty)
            .map(|p| RECT { left: p.left.clamp(0, dw), top: p.top.clamp(0, dh), right: p.right.clamp(0, dw), bottom: p.bottom.clamp(0, dh) })
            .filter(|p| p.right > p.left && p.bottom > p.top).collect();
        let area: f64 = parts.iter().map(|p| (p.right - p.left) as f64 * (p.bottom - p.top) as f64).sum();
        (!parts.is_empty() && parts.len() <= MOST_PARTS && area <= MOSTLY * dw as f64 * dh as f64).then_some(parts)
    }

    /// Desktop Duplication gives the whole screen first, unless the pointer moved since it started: then its first news is of the
    /// pointer only, with a black picture, and on a screen that stands still no other ever comes. A plain screenshot does until then.
    fn meanwhile(&mut self, out: &mut I420) -> Result<bool, SourceError> {
        let mut g = self.stand_in.take().unwrap_or_else(|| { crate::info!("the screen stands still: a screenshot until it changes"); GdiSource::new(self.display) });
        (g.region, g.w, g.h, g.draws) = (self.region, self.w, self.h, self.draws);
        self.taken = Some(Instant::now());
        self.took = Default::default();
        g.last.clear();
        let got = g.look(out);
        self.stand_in = Some(g);
        got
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
        if self.crop.len() != rw * rh * 4 { self.crop.resize(rw * rh * 4, 0); self.stale = Stale::All; }
        let t = Instant::now();
        self.took = Default::default();
        let stale = std::mem::replace(&mut self.stale, Stale::Parts(vec![]));
        // (Only the pointer moved: nothing to read.)
        if !matches!(&stale, Stale::Parts(p) if p.is_empty()) { unsafe {
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut map)).map_err(|e| e.to_string())?;
            self.took[0] = t.elapsed();
            let pitch = map.RowPitch as usize;
            let src = std::slice::from_raw_parts(map.pData as *const u8, pitch * self.dh);
            if self.upright() {
                let all = [RECT { left: 0, top: 0, right: self.dw as i32, bottom: self.dh as i32 }];
                for p in match &stale { Stale::All => &all[..], Stale::Parts(p) => &p[..] } {
                    let (x0, x1) = ((p.left as usize).max(rx), (p.right as usize).min(rx + rw));
                    let (y0, y1) = ((p.top as usize).max(ry), (p.bottom as usize).min(ry + rh));
                    if x0 >= x1 { continue; }
                    for y in y0..y1 {
                        let (s, d, n) = (y * pitch + x0 * 4, ((y - ry) * rw + x0 - rx) * 4, (x1 - x0) * 4);
                        self.crop[d..d + n].copy_from_slice(&src[s..s + n]);
                    }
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
        } }
        let under = if self.draws { self.pointer.under(&self.crop, rw, rh, rx as i32, ry as i32) } else { vec![] };
        // Only the rows that changed are converted: with something new in them, and where the pointer was and is.
        let row = rw * 4;
        let on = under.first().map_or(0, |(at, _)| at / row)..under.last().map_or(0, |(at, _)| at / row + 1);
        let was = std::mem::replace(&mut self.drawn_on, on.clone());
        let changed = match &stale {
            Stale::All => None,
            Stale::Parts(p) => Some(p.iter().map(|p| (p.top as usize).saturating_sub(ry).min(rh)..(p.bottom as usize).saturating_sub(ry).min(rh))
                .chain([was, on]).filter(|r| !r.is_empty()).collect::<Vec<_>>()),
        };
        if self.draws { self.pointer.draw(&mut self.crop, rw, rh, rx as i32, ry as i32); }
        self.took[1] = t.elapsed() - self.took[0];
        let src = Bgra { width: rw, height: rh, stride: rw * 4, data: &self.crop };
        self.conv.convert_changed(&src, self.w, self.h, out, changed.as_deref());
        self.took[2] = t.elapsed() - self.took[0] - self.took[1];
        for (at, was) in under { self.crop[at..at + was.len()].copy_from_slice(&was); }
        Ok(())
    }
}

impl VideoSource for Duplication {
    fn configure(&mut self, region: Option<Rect>, w: usize, h: usize) {
        self.region = region;
        self.w = w;
        self.h = h;
        self.anew = true;
        self.stale = Stale::All;
    }

    fn next(&mut self, out: &mut I420, timeout: Duration) -> Result<bool, SourceError> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut res: Option<IDXGIResource> = None;
        let until = Instant::now() + timeout;
        if super::ui::arrow_hidden() != self.own.is_some() { self.own = if self.own.is_none() { Some(OwnPointer::default()) } else { None }; }
        unsafe {
            // Nothing tells of a hidden pointer's moves, so look often.
            let anew = std::mem::take(&mut self.anew);
            let mut moved = anew && self.have;
            loop {
                let left = until.saturating_duration_since(Instant::now());
                if let (true, Some(o)) = (self.draws, &mut self.own) { moved |= o.look(&mut self.pointer, &self.display); }
                let wait = if moved { Duration::ZERO } else if self.draws && self.own.is_some() { left.min(Duration::from_millis(8)) } else { left };
                match self.dup.AcquireNextFrame(wait.as_millis() as u32, &mut info, &mut res) {
                Ok(()) => break,
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    if moved && self.have { self.taken = Some(Instant::now()); self.compose(out).map_err(SourceError::Lost)?; return Ok(true); }
                    if left.is_zero() || self.own.is_none() { return if anew && !self.have { self.meanwhile(out) } else { Ok(false) }; }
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
                changed |= self.draws;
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
                        match self.changed(&info) {
                            Some(parts) => {
                                for p in &parts {
                                    let part = D3D11_BOX { left: p.left as u32, top: p.top as u32, front: 0, right: p.right as u32, bottom: p.bottom as u32, back: 1 };
                                    self.ctx.CopySubresourceRegion(&staging, 0, part.left, part.top, 0, &tex, 0, Some(&part));
                                }
                                #[cfg(test)]
                                self.prove(&tex, &staging, Some(&parts));
                                // (Beside the one window that is shown: kept for later, but no new picture.)
                                let r = self.region;
                                let seen: Vec<RECT> = parts.into_iter().filter(|p| r.is_none_or(|r| meets(p, r))).collect();
                                changed |= !seen.is_empty();
                                if let Stale::Parts(p) = &mut self.stale { p.extend(seen); }
                            }
                            None => {
                                self.ctx.CopyResource(&staging, &tex);
                                self.stale = Stale::All;
                                self.whole_at = Instant::now();
                                changed = true;
                                #[cfg(test)]
                                self.prove(&tex, &staging, None);
                            }
                        }
                        self.have = true;
                        self.stand_in = None;
                    }
                }
            }
            let _ = self.dup.ReleaseFrame();
            if !self.have && (changed || anew) { return self.meanwhile(out); }
            if !changed || !self.have { return Ok(false); }
        }
        self.compose(out).map_err(SourceError::Lost)?;
        Ok(true)
    }

    fn draw_pointer(&mut self, on: bool) {
        self.anew |= self.draws != on;
        self.draws = on;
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
    draws: bool,
}

unsafe impl Send for GdiSource {}

impl GdiSource {
    fn new(display: Rect) -> Self {
        Self { display, region: None, w: 0, h: 0, last: vec![], buf: vec![], conv: Converter::default(), last_at: Instant::now(), draws: true }
    }

    /// What is on the screen now; false when it is what it was at the last look.
    fn look(&mut self, out: &mut I420) -> Result<bool, SourceError> {
        let r = self.region.unwrap_or(Rect::new(0.0, 0.0, self.display.w, self.display.h));
        self.grab(r).map_err(SourceError::Lost)?;
        if self.buf == self.last { return Ok(false); }
        std::mem::swap(&mut self.buf, &mut self.last);
        let src = Bgra { width: r.w as usize, height: r.h as usize, stride: r.w as usize * 4, data: &self.last };
        self.conv.convert(&src, self.w, self.h, out);
        Ok(true)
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
                if self.draws && GetCursorInfo(&mut ci).is_ok() && ci.flags == CURSOR_SHOWING {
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
    fn second_best(&self) -> bool { true }
    fn draw_pointer(&mut self, on: bool) { self.draws = on; }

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
        self.look(out)
    }

    fn taken(&self) -> Option<Instant> { Some(self.last_at) }

    fn name(&self) -> String { format!("GDI {}x{}", self.display.w, self.display.h) }
}

#[cfg(test)]
impl Duplication {
    unsafe fn prove(&mut self, tex: &ID3D11Texture2D, staging: &ID3D11Texture2D, parts: Option<&[RECT]>) {
        let Some(mut p) = self.proof.take() else { return };
        match parts {
            None => p.whole += 1,
            Some(parts) => {
                p.parts += 1;
                p.share += parts.iter().map(|r| (r.right - r.left) as f64 * (r.bottom - r.top) as f64).sum::<f64>() / (self.dw * self.dh) as f64;
                if p.on {
                    let kept = self.staging.take();
                    let whole = self.staging().unwrap();
                    self.staging = kept;
                    self.ctx.CopyResource(&whole, tex);
                    let (mut a, mut b) = (D3D11_MAPPED_SUBRESOURCE::default(), D3D11_MAPPED_SUBRESOURCE::default());
                    self.ctx.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut a)).unwrap();
                    self.ctx.Map(&whole, 0, D3D11_MAP_READ, 0, Some(&mut b)).unwrap();
                    let row = |m: &D3D11_MAPPED_SUBRESOURCE, y: usize| std::slice::from_raw_parts((m.pData as *const u8).add(y * m.RowPitch as usize), self.dw * 4);
                    if (0..self.dh).any(|y| row(&a, y) != row(&b, y)) { p.wrong += 1; }
                    self.ctx.Unmap(staging, 0);
                    self.ctx.Unmap(&whole, 0);
                }
            }
        }
        self.proof = Some(p);
    }
}

#[cfg(test)]
mod parts_tests {
    use super::*;

    /// On whatever the screen shows for six seconds (tests/e2e/parts.mjs has a page on it): the changed parts put into the
    /// last picture are the whole screen, and what is made of them is what a source that starts anew makes.
    #[test]
    #[ignore]
    fn the_changed_parts_make_the_whole_screen() {
        let (dev, r) = screens::device_name(screens::displays()[0].id).unwrap();
        let mut d = Duplication::new(&dev, r).unwrap();
        let (w, h) = (d.dw & !1, d.dh & !1);
        d.configure(None, w, h);
        let mut pic = I420::new(w, h);
        for on in [true, false] {
            d.proof = Some(Proof { on, ..Default::default() });
            let (t, mut n, mut took) = (Instant::now(), 0u32, [Duration::ZERO; 3]);
            while t.elapsed() < Duration::from_secs(3) {
                if n % 3 == 0 { super::pointer_tests::nudge(if n % 60 < 30 { 7 } else { -7 }); } // its picture must not stay behind
                if d.next(&mut pic, Duration::from_millis(40)).unwrap() {
                    // Only the changed rows of it were converted: as good as all of them.
                    if on && n % 5 == 4 {
                        let mut whole = I420::new(w, h);
                        d.stale = Stale::All;
                        d.compose(&mut whole).unwrap();
                        assert!(pic.y == whole.y && pic.u == whole.u && pic.v == whole.v, "picture {n} differs from one converted whole");
                    }
                    n += 1; for (s, x) in took.iter_mut().zip(d.took) { *s += x; } }
            }
            let p = d.proof.take().unwrap();
            let ms = |x: Duration| x.as_secs_f64() * 1000.0 / n.max(1) as f64;
            println!("PARTS {n} pictures: {} of changed parts ({:.1}% of the screen on average), {} whole, {} WRONG{}; copy {:.2}, read {:.2}, convert {:.2} ms",
                p.parts, 100.0 * p.share / p.parts.max(1) as f64, p.whole, p.wrong, if on { "" } else { " (not compared)" }, ms(took[0]), ms(took[1]), ms(took[2]));
            assert_eq!(p.wrong, 0);
        }
        // The pointer left nothing of itself behind either.
        let kept = d.crop.clone();
        d.stale = Stale::All;
        d.compose(&mut pic).unwrap();
        assert!(kept == d.crop, "what was kept isn't what is on the screen");
    }
}

#[cfg(test)]
mod pointer_tests {
    use super::*;
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_MOVE, MOUSEINPUT};

    pub(super) fn nudge(dx: i32) {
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

    /// The pointer moving just as the capture starts: the first picture still comes at once, and is the screen's.
    #[test]
    fn the_first_picture_comes_though_the_pointer_moved() {
        if std::env::var_os("CI").is_none() { return; }
        let _turn = super::super::the_screen();
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        let (dev, rect) = screens::device_name(main.id).unwrap();
        to_the_middle(main.rect);
        let light = |p: &I420| p.y.iter().map(|v| *v as f64).sum::<f64>() / p.y.len() as f64;
        for move_first in [false, true, true, true] {
            let mut d = match Duplication::new(&dev, rect) { Ok(d) => d, Err(e) => return println!("no duplication here: {e}") };
            d.configure(None, 640, 360);
            if move_first { nudge(9); std::thread::sleep(Duration::from_millis(30)); }
            let (mut pic, t) = (I420::new(640, 360), Instant::now());
            let mut came = false;
            while !came && t.elapsed() < Duration::from_secs(1) {
                if move_first { nudge(5); }
                came = d.next(&mut pic, Duration::from_millis(50)).unwrap();
            }
            let took = t.elapsed().as_millis();
            let (mut g, mut same) = (GdiSource::new(rect), I420::new(640, 360));
            g.configure(None, 640, 360);
            assert!(g.next(&mut same, Duration::from_millis(50)).unwrap());
            let off = pic.y.iter().zip(&same.y).filter(|(a, b)| a.abs_diff(**b) > 24).count() * 100 / pic.y.len();
            println!("0 moves: first picture, pointer moved {move_first}: {came} after {took} ms, light {:.0} (a screenshot {:.0}), {off}% differs", light(&pic), light(&same));
            assert!(came && off < 5);
        }
    }

    #[test]
    fn a_part_beside_the_window_is_not_in_it() {
        let at = |left, top, right, bottom| meets(&RECT { left, top, right, bottom }, Rect::new(100.0, 50.0, 200.0, 80.0));
        assert!(at(0, 0, 101, 51) && at(299, 129, 400, 400) && at(150, 60, 160, 70) && at(0, 0, 999, 999));
        assert!(!at(0, 0, 100, 999) && !at(300, 0, 999, 999) && !at(0, 0, 999, 50) && !at(0, 130, 999, 999));
    }

    /// One window shown: what changes beside it makes no pictures, and is there when that is shown next.
    #[test]
    fn what_changes_beside_the_shown_window_makes_no_pictures() {
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, GetClassNameW, MoveWindow, SetWindowTextW, WindowFromPoint, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE};
        if std::env::var_os("CI").is_none() { return; }
        let _turn = super::super::the_screen();
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        let (dev, rect) = screens::device_name(main.id).unwrap();
        let mut d = match Duplication::new(&dev, rect) { Ok(d) => d, Err(e) => return println!("no duplication here: {e}") };
        to_the_middle(main.rect);
        let win = unsafe { CreateWindowExW(WS_EX_TOPMOST, windows::core::w!("STATIC"), windows::core::w!("0"), WS_POPUP | WS_VISIBLE,
            rect.x as i32 + 40, rect.y as i32 + 40, 240, 120, None, None, None, None) }.unwrap();
        let (on_it, beside) = (Rect::new(40.0, 40.0, 240.0, 120.0), Rect::new(400.0, 300.0, 240.0, 120.0));
        let mut pic = I420::new(240, 120);
        // Is it to be seen at all? (Something covers the whole screen of some of GitHub's machines: a screenshot tells.)
        let (mut g, mut shot) = (GdiSource::new(rect), I420::new(240, 120));
        g.configure(Some(on_it), 240, 120);
        let mut seen = 0;
        for i in 0..6 {
            unsafe { SetWindowTextW(win, if i % 2 == 0 { windows::core::w!("MW8#MW8#") } else { windows::core::w!("....") }).unwrap(); }
            std::thread::sleep(Duration::from_millis(50));
            seen += g.look(&mut shot).unwrap() as u32;
        }
        if seen < 5 {
            let (mut class, top) = ([0u16; 64], unsafe { WindowFromPoint(POINT { x: rect.x as i32 + 60, y: rect.y as i32 + 60 }) });
            let n = unsafe { GetClassNameW(top, &mut class) } as usize;
            unsafe { let _ = DestroyWindow(win); }
            return println!("0 beside: not tried, the window isn't to be seen ({seen} of 6 changes): {} is over it", String::from_utf16_lossy(&class[..n]));
        }
        let count = |d: &mut Duplication, r: Rect, pic: &mut I420| {
            d.configure(Some(r), 240, 120);
            for _ in 0..6 { let _ = d.next(pic, Duration::from_millis(50)).unwrap(); }
            (0..20).filter(|i| {
                let text: Vec<u16> = format!("{}\0", "MW8#".repeat(1 + i % 7)).encode_utf16().collect();
                unsafe { SetWindowTextW(win, windows::core::PCWSTR(text.as_ptr())).unwrap(); }
                d.next(pic, Duration::from_millis(50)).unwrap()
            }).count()
        };
        let (with, without) = (count(&mut d, on_it, &mut pic), count(&mut d, beside, &mut pic));
        // Half of it goes while the other is shown.
        unsafe { MoveWindow(win, rect.x as i32 + 40, rect.y as i32 + 40, 240, 60, true).unwrap(); }
        for _ in 0..8 { let _ = d.next(&mut pic, Duration::from_millis(50)).unwrap(); }
        d.configure(Some(on_it), 240, 120);
        assert!(d.next(&mut pic, Duration::from_millis(50)).unwrap(), "shown at once");
        let (mut g, mut same) = (GdiSource::new(rect), I420::new(240, 120));
        g.configure(Some(on_it), 240, 120);
        assert!(g.next(&mut same, Duration::from_millis(50)).unwrap());
        let differs = |a: &I420| a.y.iter().zip(&same.y).filter(|(a, b)| a.abs_diff(**b) > 24).count() * 100 / a.y.len();
        let (off, gone) = (differs(&pic), differs(&shot));
        unsafe { let _ = DestroyWindow(win); }
        // (What is behind it could look like it: then this says nothing.)
        println!("0 beside: {gone}% of it changed meanwhile{}", if gone < 20 { ", too little to tell" } else { "" });
        println!("0 beside: 20 changes, {with} pictures of the window that changed, {without} of the one beside it; then {off}% differs");
        assert!(with >= 10 && without <= with / 3, "{with} and {without}");
        assert!(off < 2, "what changed meanwhile is missing: {off}%");
    }

    /// Left to the viewer to draw, the pointer's moves make no pictures; what is told of it is where Windows has it.
    #[test]
    fn a_pointer_the_viewer_draws_makes_no_pictures() {
        if std::env::var_os("CI").is_none() { return; }
        let _turn = super::super::the_screen();
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        let (dev, rect) = screens::device_name(main.id).unwrap();
        let mut d = match Duplication::new(&dev, rect) { Ok(d) => d, Err(e) => return println!("no duplication here: {e}") };
        d.configure(None, 640, 360);
        to_the_middle(main.rect);
        moved(&mut d);
        let (with, mut look) = (moved(&mut d).3, pointer_looker());
        let first = look();
        d.draw_pointer(false);
        let mut pic = I420::new(640, 360);
        assert!(d.next(&mut pic, Duration::ZERO).unwrap(), "without it at once");
        let without = moved(&mut d);
        let now = look();
        let s = first.shape.expect("its shape at the first look");
        let solid = s.rgba.chunks(4).filter(|p| p[3] > 128).count();
        println!("20 moves: {with} pictures with the pointer, {} without; {}x{}, {solid} pixels of it solid, hot spot {},{}", without.3, s.w, s.h, s.hx, s.hy);
        assert!(first.shown && now.shown && now.x > first.x, "it moves: {} {}", first.x, now.x);
        assert!(solid > 20 && solid < s.w * s.h);
        assert!((now.x - main.rect.x - without.1 as f64 - s.hx as f64).abs() <= 2.0 || now.shape.is_some(), "where the picture had it: {} {}", now.x, without.1);
        assert!(with >= 10 && without.3 <= with / 2, "{with} and {}", without.3);
        d.draw_pointer(true);
        assert!(d.next(&mut pic, Duration::ZERO).unwrap(), "back at once");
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
        // (What is under it gives it its shape: once 144 pixels before and after, over text, and an arrow's 364 between.)
        let like = |shown: usize| hidden.2 < shown * 4 && shown < hidden.2 * 4;
        assert!(hidden.2 > 20 && like(before.2) && like(after.2), "a pointer still: {}, {} and {} pixels", before.2, hidden.2, after.2);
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
