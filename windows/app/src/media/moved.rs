//! Two steps of OpenH264's search for text that moved, done faster. For every pixel of the last
//! picture it adds up the 8×8 block that starts there, then lists the places by that sum. OpenH264 does it one pixel at
//! a time on one thread: over half of the time a page that scrolls took to encode, however many slices. Here plain
//! stretches go many at a time, a quarter of the rows is enough, and they are shared out over a few threads.
//!
//! And only for a picture that did scroll. OpenH264 means to leave it out where it is no use, but takes a screen that stood
//! still for one that scrolled by nothing, and so listed all of the last picture for every key typed: 70% of what encoding
//! such a picture took. Nor for one that scrolled so little that next to nothing came into view. What else moves, a window
//! or a line of text, looks the same without it, and so does a pane that scrolls in a page that doesn't.
//!
//! OpenH264's C++ calls these because .cargo/config.toml gives its own functions these names (Windows only; elsewhere
//! the encoder keeps its own).
use super::yuv::fast;
use openh264_sys2::ISVCEncoder;
use std::cell::{Cell, RefCell};
use std::ops::Range;

/// Places looked at together: on a page most are plain, with the same sum all along.
const RUN: usize = 16;

fast! { fn sums(pic: &[u8], w: usize, h: usize, stride: usize, out: &mut [u16], times: &mut [u32]) {
    // Each column's eight pixels added up, moved down a row at a time; then eight columns, by adding neighbours thrice.
    let mut cols = vec![0u16; w + 8];
    let mut pairs = vec![0u16; w + 8];
    for r in 0..7 { for (c, p) in cols.iter_mut().zip(&pic[r * stride..][..w + 8]) { *c += *p as u16; } }
    for (y, out) in out.chunks_exact_mut(w).take(h).enumerate() {
        for (c, p) in cols.iter_mut().zip(&pic[(y + 7) * stride..][..w + 8]) { *c += *p as u16; }
        for ((o, a), b) in pairs.iter_mut().zip(&cols).zip(&cols[1..]) { *o = a.wrapping_add(*b); }
        // (In place, front to back: each reads only what is not written yet.)
        for x in 0..w + 4 { pairs[x] = pairs[x].wrapping_add(pairs[x + 2]); }
        for ((o, a), b) in out.iter_mut().zip(&pairs).zip(&pairs[4..]) { *o = a.wrapping_add(*b); }
        for (c, p) in cols.iter_mut().zip(&pic[y * stride..][..w + 8]) { *c = c.wrapping_sub(*p as u16); }
        let mut runs = out.chunks_exact(RUN);
        for run in &mut runs {
            let v = run[0];
            if run.iter().fold(0, |d, x| d | (x ^ v)) == 0 { times[v as usize] += RUN as u32; } else { for v in run { times[*v as usize] += 1; } }
        }
        for v in runs.remainder() { times[*v as usize] += 1; }
    }
} }

fast! {
/// `next[sum]` points at where the next place with that sum goes: x and y in quarter pixels, two bytes each.
fn places(sums: &[u16], w: usize, first: usize, next: *mut *mut u32) {
    for (y, row) in (first..).zip(sums.chunks_exact(w)) {
        let at = |x: usize| ((x as u32) << 2 & 0xffff) | ((y as u32) << 2) << 16;
        let mut runs = row.chunks_exact(RUN);
        let mut x = 0;
        for run in &mut runs {
            let v = run[0];
            unsafe {
                if run.iter().fold(0, |d, x| d | (x ^ v)) == 0 {
                    let to = next.add(v as usize);
                    let list = std::slice::from_raw_parts_mut(*to, RUN);
                    for (k, o) in list.iter_mut().enumerate() { *o = at(x + k); }
                    *to = (*to).add(RUN);
                } else {
                    for (k, v) in run.iter().enumerate() { let to = next.add(*v as usize); **to = at(x + k); *to = (*to).add(1); }
                }
            }
            x += RUN;
        }
        for (k, v) in runs.remainder().iter().enumerate() { unsafe { let to = next.add(*v as usize); **to = at(x + k); *to = (*to).add(1); } }
    }
} }

/// The largest sum, 8 × 8 × 255, and one.
const SUMS: usize = 8 * 8 * 255 + 1;

/// A thread for every so many places listed: starting more would cost more than it saves.
const WORTH_SHARING: usize = 250_000;

/// Of every so many rows only the first few are listed. On a page of text the same letters stand all over, so what comes into
/// view is found nearly as often: on real text 0.3 dB less (0.6 at worst) and up to 6% more bits, where no lists at all cost
/// twice that. A band is higher than a line of text, for a block to find each part of a letter in it.
const BAND: usize = 32;
const EVERY: usize = 4 * BAND;

/// The rows to list among the `n` from `first` on.
fn listed(first: usize, n: usize) -> impl Iterator<Item = Range<usize>> {
    let end = first + n;
    (first / EVERY..=end / EVERY).map(move |b| (b * EVERY).max(first)..(b * EVERY + BAND).min(end)).filter(|y| y.start < y.end)
}

/// The rows of a `w` × `h` picture for each thread: how many threads, and how many rows each (the last may have fewer).
fn shares(w: usize, h: usize) -> (usize, usize) {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let n = (w * h / (EVERY / BAND) / WORTH_SHARING).clamp(1, cores.clamp(1, 4));
    let rows = h.div_ceil(n);
    (h.div_ceil(rows), rows)
}

/// What the sums leave for the places: which picture's they were, and how often each sum came in each thread's rows.
struct Counted { sums: *mut u16, w: usize, h: usize, each: Vec<Vec<u32>> }

extern "C" {
    /// lines.cpp: how many of a hundred blocks changed in the picture this encoder has in hand, if it is the last one
    /// scrolled; or 0.
    fn roost_scrolled(encoder: *mut ISVCEncoder) -> u32;
}

/// The least that must change, in hundredths of the blocks, for the lists to show. Panes of up to 1000 × 800 in 1920 × 1080
/// (12 to 39) lose 0.2 dB at most without them; 1500 × 900 (45 to 54) lost 2; a whole page of text is 61 to 72. (How much
/// each block changes says less: it is as much for a small pane of dense text as for half a page of thin.)
const MOST_OF_IT: u32 = 42;

thread_local! {
    /// The encoder at work on this thread, if any. OpenH264 calls the two steps from the thread that called it.
    static AT_WORK: Cell<*mut ISVCEncoder> = const { Cell::new(std::ptr::null_mut()) };
    /// The sums were left out, so there are no places to list, nor room for them.
    static LEFT_OUT: Cell<bool> = const { Cell::new(false) };
    #[cfg(test)]
    pub static LISTED: Cell<u32> = const { Cell::new(0) };
}

/// Runs `encode`, which has `encoder` encode one picture.
pub fn with<T>(encoder: *mut ISVCEncoder, encode: impl FnOnce() -> T) -> T {
    AT_WORK.set(encoder);
    let r = encode();
    AT_WORK.set(std::ptr::null_mut());
    r
}

thread_local! { static COUNTED: RefCell<Option<Counted>> = const { RefCell::new(None) }; }

/// OpenH264's SumOf8x8BlockOfFrame: `w` × `h` places in a picture at least eight wider and higher.
///
/// # Safety
/// As OpenH264 calls it: `out` has room for w × h, `times` for every sum, and nothing else uses them meanwhile.
#[no_mangle]
pub unsafe extern "C" fn roost_sum_of_8x8(pic: *mut u8, w: i32, h: i32, stride: i32, out: *mut u16, times: *mut u32) {
    if w <= 0 || h <= 0 { return; }
    // (No sum came even once, says `times`, which OpenH264 has cleared: its search then finds nothing to look at.)
    let encoder = AT_WORK.get();
    LEFT_OUT.set(!encoder.is_null() && roost_scrolled(encoder) < MOST_OF_IT);
    if LEFT_OUT.get() { return; }
    #[cfg(test)]
    LISTED.set(LISTED.get() + 1);
    let (w, h, stride) = (w as usize, h as usize, stride as usize);
    let pic = std::slice::from_raw_parts(pic, (h + 6) * stride + w + 8);
    let to = std::slice::from_raw_parts_mut(out, w * h);
    let times = std::slice::from_raw_parts_mut(times, SUMS);
    let (n, rows) = shares(w, h);
    let mut each = vec![vec![0u32; SUMS]; n];
    std::thread::scope(|scope| {
        for (k, (to, count)) in to.chunks_mut(rows * w).zip(&mut each).enumerate() {
            let mut work = move || for y in listed(k * rows, to.len() / w) {
                let own = y.start - k * rows..y.end - k * rows;
                sums(&pic[y.start * stride..], w, own.len(), stride, &mut to[own.start * w..own.end * w], count);
            };
            if k + 1 < n { scope.spawn(work); } else { work(); }
        }
    });
    for count in &each { for (t, c) in times.iter_mut().zip(count) { *t += c; } }
    COUNTED.set(Some(Counted { sums: out, w, h, each }));
}

/// OpenH264's FillQpelLocationByFeatureValue.
///
/// # Safety
/// As OpenH264 calls it: `next` has a pointer for every sum, with room behind each for as many places as have it.
#[no_mangle]
pub unsafe extern "C" fn roost_fill_places(feature: *mut u16, w: i32, h: i32, next: *mut *mut u16) {
    if w <= 0 || h <= 0 || LEFT_OUT.replace(false) { return; }
    let (w, h, next) = (w as usize, h as usize, next.cast::<*mut u32>());
    let all = std::slice::from_raw_parts(feature, w * h);
    let counted = COUNTED.take().filter(|c| (c.sums, c.w, c.h) == (feature, w, h) && c.each.len() > 1);
    let Some(counted) = counted else { { for y in listed(0, h) { places(&all[y.start * w..y.end * w], w, y.start, next); } return; } };
    // Each thread starts in every list where the rows before its own end: the same lists as one thread makes.
    let next = std::slice::from_raw_parts_mut(next, SUMS);
    let rows = shares(w, h).1;
    std::thread::scope(|scope| {
        for (k, (part, count)) in all.chunks(rows * w).zip(&counted.each).enumerate() {
            let mut own: Vec<usize> = next.iter().map(|p| *p as usize).collect();
            for (p, c) in next.iter_mut().zip(count) { *p = p.add(*c as usize); }
            let mut work = move || for y in listed(k * rows, part.len() / w) { places(&part[(y.start - k * rows) * w..(y.end - k * rows) * w], w, y.start, own.as_mut_ptr().cast()); };
            if k + 1 < counted.each.len() { scope.spawn(work); } else { work(); }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A page: plain, with noise in places, and some rows of black and white.
    fn page(stride: usize, rows: usize) -> Vec<u8> {
        (0..stride * rows).map(|i| {
            let (x, y) = (i % stride, i / stride);
            if (x / 40 + y / 30) % 4 == 0 { ((i * 2654435761usize) >> 13) as u8 } else if y % 50 < 2 { if x % 2 == 0 { 0 } else { 255 } } else { 235 }
        }).collect()
    }

    type Sum = unsafe extern "C" fn(*mut u8, i32, i32, i32, *mut u16, *mut u32);
    type Fill = unsafe extern "C" fn(*mut u16, i32, i32, *mut *mut u16);

    /// The two steps, with OpenH264's own small one between them: the sums, how often each comes, and the lists.
    fn run(sum: Sum, fill: Fill, pic: &mut [u8], w: usize, h: usize, stride: usize, ms: &mut [f64; 2]) -> (Vec<u16>, Vec<u32>, Vec<u16>) {
        let (mut out, mut times, mut list) = (vec![1u16; w * h], vec![0u32; SUMS], vec![1u16; w * h * 2 + 2]);
        // (Ones, not zeros: written, so that the system has really handed the memory over, as it has in the encoder.)
        let t = std::time::Instant::now();
        unsafe { sum(pic.as_mut_ptr(), w as i32, h as i32, stride as i32, out.as_mut_ptr(), times.as_mut_ptr()); }
        ms[0] += t.elapsed().as_secs_f64() * 1000.0;
        let mut at = list.as_mut_ptr();
        let mut next: Vec<*mut u16> = times.iter().map(|n| { let p = at; at = unsafe { at.add(*n as usize * 2) }; p }).collect();
        let t = std::time::Instant::now();
        unsafe { fill(out.as_mut_ptr(), w as i32, h as i32, next.as_mut_ptr()); }
        ms[1] += t.elapsed().as_secs_f64() * 1000.0;
        // Every list ends where the next begins.
        let mut end = list.as_ptr();
        for (n, p) in times.iter().zip(&next) { end = unsafe { end.add(*n as usize * 2) }; assert!(std::ptr::eq(*p, end)); }
        (out, times, list)
    }

    /// As OpenH264's plain C says it, for the rows listed.
    unsafe extern "C" fn plain_sum(pic: *mut u8, w: i32, h: i32, stride: i32, out: *mut u16, times: *mut u32) {
        for y in listed(0, h as usize).flatten() { for x in 0..w as usize {
            let mut s = 0u32;
            for r in 0..8 { for c in 0..8 { s += *pic.add((y + r) * stride as usize + x + c) as u32; } }
            *out.add(y * w as usize + x) = s as u16;
            *times.add(s as usize) += 1;
        } }
    }
    unsafe extern "C" fn plain_fill(f: *mut u16, w: i32, h: i32, next: *mut *mut u16) {
        for y in listed(0, h as usize).flatten() { for x in 0..w as usize {
            let to = next.add(*f.add(y * w as usize + x) as usize);
            **to = (x << 2) as u16; *(*to).add(1) = (y << 2) as u16;
            *to = (*to).add(2);
        } }
    }

    #[test]
    fn the_same_sums_and_places_as_openh264() {
        for (w, h, stride) in [(1usize, 1usize, 9usize), (7, 3, 15), (16, 9, 24), (33, 40, 64), (632, 352, 704), (1912, 1072, 1984), (3832, 700, 3904)] {
            let mut pic = page(stride, h + 8);
            let (a, b) = (run(plain_sum, plain_fill, &mut pic, w, h, stride, &mut [0.0; 2]), run(roost_sum_of_8x8, roost_fill_places, &mut pic, w, h, stride, &mut [0.0; 2]));
            assert!(a.0 == b.0, "{w}x{h}: the sums");
            assert!(a.1 == b.1, "{w}x{h}: how often each comes");
            assert!(a.2 == b.2, "{w}x{h}: the places");
        }
    }

    /// cargo test --release moved_timings -- --ignored --nocapture
    #[test]
    #[ignore]
    fn moved_timings() {
        #[cfg(target_arch = "aarch64")]
        extern "C" {
            fn SumOf8x8BlockOfFrame_AArch64_neon(p: *mut u8, w: i32, h: i32, s: i32, o: *mut u16, t: *mut u32);
            fn FillQpelLocationByFeatureValue_AArch64_neon(f: *mut u16, w: i32, h: i32, n: *mut *mut u16);
        }
        #[cfg(target_arch = "x86_64")]
        extern "C" {
            #[link_name = "SumOf8x8BlockOfFrame_sse4"]
            fn SumOf8x8BlockOfFrame_AArch64_neon(p: *mut u8, w: i32, h: i32, s: i32, o: *mut u16, t: *mut u32);
            #[link_name = "FillQpelLocationByFeatureValue_sse2"]
            fn FillQpelLocationByFeatureValue_AArch64_neon(f: *mut u16, w: i32, h: i32, n: *mut *mut u16);
        }
        for (w, h) in [(1912usize, 1072usize), (2552, 1432)] {
            for noisy in [false, true] {
                let stride = w + 72;
                let mut pic = page(stride, h + 8);
                if noisy { for (i, p) in pic.iter_mut().enumerate() { *p = ((i * 2654435761usize) >> 13) as u8; } }
                let (mut own, mut ours) = ([0.0; 2], [0.0; 2]);
                for _ in 0..20 {
                    let a = run(SumOf8x8BlockOfFrame_AArch64_neon, FillQpelLocationByFeatureValue_AArch64_neon, &mut pic, w, h, stride, &mut own);
                    let b = run(roost_sum_of_8x8, roost_fill_places, &mut pic, w, h, stride, &mut ours);
                    std::hint::black_box((a, b));
                }
                println!("{w}x{h}{}: sums {:.2} -> {:.2} ms, places {:.2} -> {:.2} ms", if noisy { ", all noise" } else { "" }, own[0] / 20.0, ours[0] / 20.0, own[1] / 20.0, ours[1] / 20.0);
            }
        }
    }
}
