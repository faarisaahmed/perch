//! OpenH264's search along a block's row and column for where it came from, done faster with the same results. For every
//! block that is new it compared the pixels at every place there: two thirds of the time a page that was partly new took.
//! Two blocks differ by at least as much as the sums of their rows do (and those of their columns), so places whose sums
//! alone are too far off are passed over, many at a time.
//!
//! lines.cpp puts this in place of OpenH264's own, with its headers; an encoder that isn't as expected keeps its own.
use super::yuv::fast;
use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicPtr, AtomicU32, Ordering::*};

type Sad = unsafe extern "C" fn(*const u8, i32, *const u8, i32) -> i32;

/// A block to search for, as in lines.cpp: its pixels, those at its own place in the last picture, what each distance costs
/// (in quarter pixels from here), and the best so far.
#[repr(C)]
pub struct Block {
    own: *const u8, there: *const u8, cost: *const u16, sad: Sad,
    own_stride: i32, stride: i32, x: i32, y: i32, size: i32, min: i32, max: i32,
    fixed: u32, best: u32, mv: i32,
}

/// Sums of eight pixels of the last picture, made as they are asked for. `down`: for each eight columns, one a row from the
/// top; `along`: for each eight rows, one a column from the left.
struct Sums { each: Box<[UnsafeCell<u16>]>, long: usize, ready: Vec<AtomicU32> }

impl Sums {
    fn new(lines: usize, long: usize) -> Self {
        Self { each: (0..lines * long).map(|_| UnsafeCell::new(0)).collect(), long, ready: (0..lines).map(|_| AtomicU32::new(0)).collect() }
    }

    /// Line `k`, made by `make` if this picture's isn't yet (`now` is even, and one more while a thread makes it).
    fn line(&self, k: usize, now: u32, make: impl Fn(&mut [u16])) -> &[u16] {
        let state = &self.ready[k];
        let cells = &self.each[k * self.long..][..self.long];
        loop {
            let is = state.load(Acquire);
            // (Only the thread that changed `ready` writes, and others read only once it says it is done.)
            if is == now { return unsafe { std::slice::from_raw_parts(cells.as_ptr().cast(), cells.len()) }; }
            if is != now + 1 && state.compare_exchange(is, now + 1, Acquire, Relaxed).is_ok() {
                make(unsafe { std::slice::from_raw_parts_mut(cells.as_ptr().cast_mut().cast(), cells.len()) });
                state.store(now, Release);
            } else { std::hint::spin_loop(); }
        }
    }
}

/// What is known of one encoder's last picture.
struct Known { w: usize, h: usize, now: AtomicU32, pic: AtomicPtr<u8>, down: Sums, along: Sums }

// The cells are written by one thread at a time, and read after that (Sums::line).
unsafe impl Sync for Known {}
unsafe impl Send for Known {}

/// Encoders at once that can have it: a few screens and viewers. Any more keep OpenH264's own search.
const MOST: usize = 32;
static WHOSE: [AtomicPtr<()>; MOST] = [const { AtomicPtr::new(std::ptr::null_mut()) }; MOST];
static KNOWN: [AtomicPtr<Known>; MOST] = [const { AtomicPtr::new(std::ptr::null_mut()) }; MOST];

/// An encoder's place here; dropped only once the encoder has stopped.
pub struct Lines(usize);

impl Lines {
    /// For the encoder lines.cpp knows by `funcs`, with pictures of `w` × `h`.
    pub fn new(funcs: *const (), w: usize, h: usize) -> Option<Self> {
        if funcs.is_null() { return None; }
        debug_assert!(!WHOSE.iter().any(|w| std::ptr::eq(w.load(Acquire), funcs)), "another encoder's search is still here");
        let (w, h) = (w.next_multiple_of(16), h.next_multiple_of(16));
        let place = (0..MOST).find(|k| KNOWN[*k].load(Acquire).is_null() && {
            let known = Box::into_raw(Box::new(Known { w, h, now: AtomicU32::new(0), pic: Default::default(), down: Sums::new(w / 8, h), along: Sums::new(h / 8, w) }));
            let ok = KNOWN[*k].compare_exchange(std::ptr::null_mut(), known, AcqRel, Relaxed).is_ok();
            if !ok { drop(unsafe { Box::from_raw(known) }); }
            ok
        })?;
        WHOSE[place].store(funcs.cast_mut(), Release);
        Some(Self(place))
    }

    /// Before each picture: the last one is another now.
    pub fn next(&self) {
        let known = unsafe { &*KNOWN[self.0].load(Acquire) };
        known.pic.store(std::ptr::null_mut(), Release);
        known.now.store(known.now.load(Relaxed).wrapping_add(2).max(2), Release);
    }
}

impl Drop for Lines {
    fn drop(&mut self) {
        WHOSE[self.0].store(std::ptr::null_mut(), Release);
        drop(unsafe { Box::from_raw(KNOWN[self.0].swap(std::ptr::null_mut(), AcqRel)) });
    }
}

fast! { fn sum_down(pic: &[u8], stride: usize, out: &mut [u16]) {
    for (o, row) in out.iter_mut().zip(pic.chunks(stride)) { *o = row[..8].iter().map(|p| *p as u16).sum(); }
} }

fast! { fn sum_along(pic: &[u8], stride: usize, out: &mut [u16]) {
    out.fill(0);
    for row in pic.chunks(stride).take(8) { for (o, p) in out.iter_mut().zip(row) { *o += *p as u16; } }
} }

/// Places looked at together.
const RUN: usize = 32;

/// The block against the pixels `mv` places away.
#[inline(always)]
unsafe fn compare(b: &mut Block, mv: i32, step: isize) {
    let c = (b.sad)(b.own, b.own_stride, b.there.offset(mv as isize * step), b.stride) as u32 + b.fixed + *b.cost.offset(mv as isize * 4) as u32;
    if c < b.best { (b.best, b.mv) = (c, mv); }
}

/// How far eight of the block's sums are from those at each place of a run, added to `least`; the lowest of all.
#[inline(always)]
fn eight(line: &[u16; RUN + 7], own: &[u16; 8], least: &mut [u16; RUN]) -> u16 {
    // (Written out, so that a run stays in registers.)
    for (k, l) in least.iter_mut().enumerate() {
        let d = |t: usize| line[k + t].abs_diff(own[t]);
        *l = l.wrapping_add(d(0)).wrapping_add(d(1)).wrapping_add(d(2)).wrapping_add(d(3)).wrapping_add(d(4)).wrapping_add(d(5)).wrapping_add(d(6)).wrapping_add(d(7));
    }
    least.iter().fold(u16::MAX, |m, l| m.min(*l))
}

fast! {
/// The `places` (a run or more) from `first` on. `lines`: the last picture's sums from there; `own`: the block's.
fn scan(lines: &[&[u16]], own: &[[u16; 16]; 2], first: i32, places: usize, step: isize, b: &mut Block) {
    let eights = b.size as usize / 8;
    let mut at = 0;
    'runs: while at < places {
        // (The last run may take some places again, which changes nothing.)
        let start = at.min(places - RUN);
        at = start + RUN;
        // (32 sums at most 2040 apart: 65 280 fits. Most runs are too far off after the first eight.)
        let mut least = [0u16; RUN];
        for (line, own) in lines.iter().zip(own) {
            for e in 0..eights {
                let lowest = eight(line[start + e * 8..][..RUN + 7].try_into().unwrap(), own[e * 8..][..8].try_into().unwrap(), &mut least);
                if lowest as u32 + b.fixed >= b.best { continue 'runs; }
            }
        }
        for (k, l) in least.iter().enumerate() {
            let mv = first + (start + k) as i32;
            unsafe { if *l as u32 + b.fixed + (*b.cost.offset(mv as isize * 4) as u32) < b.best { compare(b, mv, step); } }
        }
    }
} }

/// Finds the block's best place in its column (`vertical`) or row, and says so in it. False if OpenH264 should look itself.
///
/// # Safety
/// As lines.cpp calls it, while the encoder is encoding: the block and the last picture are there, with its edges.
#[no_mangle]
pub unsafe extern "C" fn roost_search_line(funcs: *const (), b: &mut Block, vertical: bool) -> bool {
    let Some(place) = WHOSE.iter().position(|w| std::ptr::eq(w.load(Acquire), funcs)) else { return false };
    let known = &*KNOWN[place].load(Acquire);
    let (x, y, size, stride) = (b.x as usize, b.y as usize, b.size as usize, b.stride as usize);
    if b.x < 0 || b.y < 0 || x % 8 != 0 || y % 8 != 0 || x + size > known.w || y + size > known.h || b.stride < known.w as i32 { return false; }
    // The picture's first pixel; there is one last picture for all of its blocks.
    let first = b.there.sub(y * stride + x).cast_mut();
    let is = known.pic.compare_exchange(std::ptr::null_mut(), first, AcqRel, Acquire).unwrap_or_else(|is| is);
    if !is.is_null() && is != first { return false; }
    let now = known.now.load(Acquire);
    let pic = std::slice::from_raw_parts(first, (known.h - 1) * stride + known.w);

    let (here, long) = if vertical { (y, known.h) } else { (x, known.w) };
    let from = b.min.max(-(here as i32));
    let to = b.max.min((long - size - here) as i32 + 1);
    if to - from < RUN as i32 { return false; }
    let step = if vertical { stride as isize } else { 1 };

    let mut own = [[0u16; 16]; 2];
    for r in 0..size {
        let row = std::slice::from_raw_parts(b.own.add(r * b.own_stride as usize), size);
        for (c, p) in row.iter().enumerate() { if vertical { own[c / 8][r] += *p as u16; } else { own[r / 8][c] += *p as u16; } }
    }
    let start = (here as i32 + from) as usize;
    let line = |k: usize| if vertical {
        &known.down.line(x / 8 + k, now, |out| sum_down(&pic[x + k * 8..], stride, out))[start..]
    } else {
        &known.along.line(y / 8 + k, now, |out| sum_along(&pic[(y + k * 8) * stride..], stride, out))[start..]
    };
    let lines = [line(0), line(size / 8 - 1)];

    // (In order, as the first of equals wins; those outside the picture one at a time.)
    for mv in b.min..from { compare(b, mv, step); }
    scan(&lines[..size / 8], &own, from, (to - from) as usize, step, b);
    for mv in to..b.max { compare(b, mv, step); }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    unsafe extern "C" fn sad(a: *const u8, sa: i32, b: *const u8, sb: i32) -> i32 { apart(a, sa, b, sb, 8) }
    unsafe extern "C" fn sad16(a: *const u8, sa: i32, b: *const u8, sb: i32) -> i32 { apart(a, sa, b, sb, 16) }
    unsafe fn apart(a: *const u8, sa: i32, b: *const u8, sb: i32, n: usize) -> i32 {
        (0..n * n).map(|i| (*a.add(i / n * sa as usize + i % n)).abs_diff(*b.add(i / n * sb as usize + i % n)) as i32).sum()
    }

    /// Every block finds the place that comparing them all finds, at the edges too.
    #[test]
    fn the_same_place_as_comparing_all() {
        let (w, h, edge) = (160usize, 112usize, 32usize);
        let stride = w + 2 * edge;
        let noise = |i: usize| (i.wrapping_mul(2654435761) >> 13) as u8;
        let page = |shift: usize| -> Vec<u8> {
            (0..stride * (h + 2 * edge)).map(|i| {
                let (x, y) = (i % stride + shift, i / stride + shift * 2);
                if (x / 9 + y / 11) % 3 == 0 { noise(x / 2 * 31 + y / 2 * 1009) } else { 235 }
            }).collect()
        };
        let (last, new) = (page(0), page(13));
        let cost: Vec<u16> = (0..8 * stride as i32).map(|i| ((i - 4 * stride as i32).unsigned_abs() / 9) as u16).collect();
        let funcs = 8 as *const ();
        let lines = Lines::new(funcs, w, h).unwrap();
        let mut found = 0;
        for (round, last) in [&last, &new, &last].into_iter().enumerate() {
            lines.next();
            for size in [8usize, 16] { for vertical in [true, false] { for y in (0..=h - size).step_by(size) { for x in (0..=w - size).step_by(size) {
                let at = (y + edge) * stride + x + edge;
                let long = if vertical { h } else { w } as i32;
                let here = if vertical { y } else { x } as i32;
                let mut b = Block {
                    own: &new[at], there: &last[at], cost: &cost[4 * stride], sad: if size == 8 { sad } else { sad16 }, own_stride: stride as i32, stride: stride as i32,
                    x: x as i32, y: y as i32, size: size as i32, min: -here - 5, max: long - here - size as i32 + 6, fixed: 3, best: 3000, mv: 0,
                };
                let step = if vertical { stride as isize } else { 1 };
                let (mut best, mut mv) = (b.best, 0);
                for m in b.min..b.max { unsafe {
                    let c = (b.sad)(b.own, b.own_stride, b.there.offset(m as isize * step), b.stride) as u32 + b.fixed + *b.cost.offset(m as isize * 4) as u32;
                    if c < best { (best, mv) = (c, m); }
                } }
                assert!(unsafe { roost_search_line(funcs, &mut b, vertical) });
                assert_eq!((b.best, b.mv), (best, mv), "round {round}, {size} at {x},{y}, vertical: {vertical}");
                if best < 3000 { found += 1; }
            } } } }
        }
        assert!(found > 300, "{found}");
        drop(lines);
        assert!(!WHOSE.iter().any(|w| std::ptr::eq(w.load(Acquire), funcs)));
    }
}
