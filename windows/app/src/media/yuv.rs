//! Pictures: BGRA (what Windows captures) scaled with an area filter and converted to I420 (what H.264 encodes),
//! in BT.709 video range, which the encoder also writes into the stream's VUI so browsers show the right colours.
use openh264::formats::YUVSource;

use std::ops::Range;

/// An I420 picture with tightly packed planes.
#[derive(Clone)]
pub struct I420 {
    pub width: usize,
    pub height: usize,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
}

impl I420 {
    pub fn new(width: usize, height: usize) -> Self {
        let (cw, ch) = (width.div_ceil(2), height.div_ceil(2));
        Self { width, height, y: vec![16; width * height], u: vec![128; cw * ch], v: vec![128; cw * ch] }
    }
    pub fn chroma_width(&self) -> usize { self.width.div_ceil(2) }
}

impl YUVSource for I420 {
    fn dimensions(&self) -> (usize, usize) { (self.width, self.height) }
    fn strides(&self) -> (usize, usize, usize) { (self.width, self.chroma_width(), self.chroma_width()) }
    fn y(&self) -> &[u8] { &self.y }
    fn u(&self) -> &[u8] { &self.u }
    fn v(&self) -> &[u8] { &self.v }
}

/// A borrowed BGRA picture (bytes B, G, R, A per pixel, rows `stride` bytes apart).
pub struct Bgra<'a> {
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub data: &'a [u8],
}

/// For one output coordinate: the first source index and the weights (in 1/4096) of the source pixels it covers.
#[derive(Clone, Debug)]
struct Taps { start: usize, weights: Vec<u16> }

/// Area-filter taps for scaling `src` samples to `dst`: each output sample averages exactly the stretch of source it
/// covers, so small text stays as legible as the size allows instead of shimmering.
fn taps(src: usize, dst: usize) -> Vec<Taps> {
    let scale = src as f64 / dst as f64;
    (0..dst).map(|i| {
        if scale <= 1.0 {
            // Upscaling (rare: a picture smaller than asked never happens, but a display smaller than 2 px might):
            // nearest source pixel.
            let s = (((i as f64 + 0.5) * scale) as usize).min(src - 1);
            return Taps { start: s, weights: vec![4096] };
        }
        let (a, b) = (i as f64 * scale, (i as f64 + 1.0) * scale);
        let (first, last) = (a.floor() as usize, (b.ceil() as usize).min(src));
        let mut w: Vec<f64> = (first..last).map(|s| (b.min(s as f64 + 1.0) - a.max(s as f64)).max(0.0)).collect();
        let sum: f64 = w.iter().sum();
        w.iter_mut().for_each(|x| *x /= sum);
        let mut q: Vec<u16> = w.iter().map(|x| (x * 4096.0).round() as u16).collect();
        // Make the weights add up to exactly 4096 so flat colours stay flat.
        let total: i32 = q.iter().map(|x| *x as i32).sum();
        if let Some(m) = q.iter_mut().max() { *m = (*m as i32 + 4096 - total) as u16; }
        Taps { start: first, weights: q }
    }).collect()
}

/// The same taps laid flat, `per` weights for each output coordinate (zeros where it has fewer).
#[derive(Default)]
struct Filter { per: usize, start: Vec<usize>, weights: Vec<u16> }

impl Filter {
    fn new(src: usize, dst: usize) -> Self {
        let t = taps(src, dst);
        let per = t.iter().map(|t| t.weights.len()).max().unwrap_or(1);
        let mut f = Self { per, start: Vec::with_capacity(dst), weights: vec![0; dst * per] };
        for (i, t) in t.iter().enumerate() {
            // Near the end it starts earlier, so that all `per` are inside the source.
            let start = t.start.min(src - per);
            f.start.push(start);
            f.weights[i * per + t.start - start..][..t.weights.len()].copy_from_slice(&t.weights);
        }
        f
    }
    fn at(&self, i: usize) -> (usize, &[u16]) { (self.start[i], &self.weights[i * self.per..][..self.per]) }
}

/// The source rows one output row covers, weighted into one line, with 8 fractional bits (at most 255·256).
#[inline(always)]
fn down(src: &Bgra, start: usize, weights: &[u16], line: &mut [u16]) {
    let n = line.len();
    let row = |k: usize| &src.data[(start + k) * src.stride..][..n];
    // (As in two_rows: most of it with AVX2, the rest as on any PC.)
    #[cfg(target_arch = "x86_64")]
    if (2..=4).contains(&weights.len()) && std::arch::is_x86_feature_detected!("avx2") {
        let done = unsafe { wide::down(row, weights, line) };
        for (i, o) in line.iter_mut().enumerate().skip(done) { *o = (weights.iter().enumerate().map(|(k, w)| row(k)[i] as u32 * *w as u32).sum::<u32>() >> 4) as u16; }
        return;
    }
    match *weights {
        // One to three rows (up to half the size) in one go: the line is written once and never read back.
        [a] => { let r = row(0); for (o, p) in line.iter_mut().zip(r) { *o = ((*p as u32 * a as u32) >> 4) as u16; } }
        [a, b] => {
            let (r, s) = (row(0), row(1));
            for ((o, p), q) in line.iter_mut().zip(r).zip(s) { *o = ((*p as u32 * a as u32 + *q as u32 * b as u32) >> 4) as u16; }
        }
        [a, b, c] => {
            let (r, s, t) = (row(0), row(1), row(2));
            for (((o, p), q), z) in line.iter_mut().zip(r).zip(s).zip(t) {
                *o = ((*p as u32 * a as u32 + *q as u32 * b as u32 + *z as u32 * c as u32) >> 4) as u16;
            }
        }
        _ => {
            let mut sum = vec![0u32; line.len()];
            for (k, w) in weights.iter().enumerate() { for (l, p) in sum.iter_mut().zip(row(k)) { *l += *p as u32 * *w as u32; } }
            for (o, l) in line.iter_mut().zip(&sum) { *o = (*l >> 4) as u16; }
        }
    }
}

/// That line filtered across into BGRA, `N` weights a pixel.
#[inline(always)]
fn across<const N: usize>(line: &[u16], f: &Filter, out: &mut [u8]) {
    for ((o, start), w) in out.chunks_exact_mut(4).zip(&f.start).zip(f.weights.chunks_exact(N)) {
        let px = &line[start * 4..][..N * 4];
        let mut sum = [1u32 << 19; 4];
        for k in 0..N { for c in 0..4 { sum[c] += px[k * 4 + c] as u32 * w[k] as u32; } }
        for c in 0..4 { o[c] = (sum[c] >> 20).min(255) as u8; }
    }
}

#[inline(always)]
fn across_any(line: &[u16], f: &Filter, out: &mut [u8]) {
    #[cfg(target_arch = "x86_64")]
    if f.start.len() % 4 == 0 && std::arch::is_x86_feature_detected!("avx2") {
        match f.per {
            2 => return unsafe { wide::across::<2>(line, f, out) },
            3 => return unsafe { wide::across::<3>(line, f, out) },
            4 => return unsafe { wide::across::<4>(line, f, out) },
            _ => {}
        }
    }
    match f.per {
        1 => across::<1>(line, f, out),
        2 => across::<2>(line, f, out),
        3 => across::<3>(line, f, out),
        4 => across::<4>(line, f, out),
        n => for (x, o) in out.chunks_exact_mut(4).enumerate() {
            let (start, w) = f.at(x);
            let mut sum = [1u32 << 19; 4];
            for (p, w) in line[start * 4..][..n * 4].chunks_exact(4).zip(w) { for c in 0..4 { sum[c] += p[c] as u32 * *w as u32; } }
            for c in 0..4 { o[c] = (sum[c] >> 20).min(255) as u8; }
        }
    }
}

/// BGR (3 bytes a pixel) → I420, BT.709 video range. Chroma is the average of each 2×2 block. The plain statement of
/// the conversion: to_i420 below does the same, faster, and its test holds it to this.
#[cfg(test)]
pub fn bgr_to_i420(bgr: &[u8], w: usize, h: usize, out: &mut I420) {
    if out.width != w || out.height != h { *out = I420::new(w, h); }
    // BT.709 in 8-bit video range, ×256 fixed point.
    const YR: i32 = 47; const YG: i32 = 157; const YB: i32 = 16;
    const UR: i32 = -26; const UG: i32 = -86; const UB: i32 = 112;
    const VR: i32 = 112; const VG: i32 = -102; const VB: i32 = -10;
    for y in 0..h {
        let row = &bgr[y * w * 3..(y + 1) * w * 3];
        let yo = &mut out.y[y * w..(y + 1) * w];
        for x in 0..w {
            let (b, g, r) = (row[x * 3] as i32, row[x * 3 + 1] as i32, row[x * 3 + 2] as i32);
            yo[x] = (((YR * r + YG * g + YB * b + 128) >> 8) + 16) as u8;
        }
    }
    let cw = out.chroma_width();
    for cy in 0..h.div_ceil(2) {
        for cx in 0..cw {
            let (mut r, mut g, mut b, mut n) = (0i32, 0i32, 0i32, 0i32);
            for dy in 0..2 {
                let yy = cy * 2 + dy;
                if yy >= h { continue; }
                for dx in 0..2 {
                    let xx = cx * 2 + dx;
                    if xx >= w { continue; }
                    let p = (yy * w + xx) * 3;
                    b += bgr[p] as i32; g += bgr[p + 1] as i32; r += bgr[p + 2] as i32; n += 1;
                }
            }
            let (r, g, b) = (r / n, g / n, b / n);
            out.u[cy * cw + cx] = (((UR * r + UG * g + UB * b + 128) >> 8) + 128).clamp(16, 240) as u8;
            out.v[cy * cw + cx] = (((VR * r + VG * g + VB * b + 128) >> 8) + 128).clamp(16, 240) as u8;
        }
    }
}

/// Converts a captured BGRA picture (already cropped to what is shown) into `out` at `w × h`.
#[derive(Default)]
pub struct Converter {
    sizes: (usize, usize, usize, usize),
    across: Filter,
    down: Filter,
    /// Where the last picture went: only there can the next be made by its changed rows alone.
    into: Option<(usize, usize, usize)>,
}

impl Converter {
    pub fn convert(&mut self, src: &Bgra, w: usize, h: usize, out: &mut I420) { self.convert_changed(src, w, h, out, None); }

    /// `changed`: the rows of `src` that aren't as they were the last time, or None for all of them. The rest of `out`, if it
    /// is the picture made then, stays.
    pub fn convert_changed(&mut self, src: &Bgra, w: usize, h: usize, out: &mut I420, changed: Option<&[Range<usize>]>) {
        let sizes = (src.width, src.height, w, h);
        let into = Some((out.y.as_ptr() as usize, out.width, out.height));
        let changed = if self.sizes == sizes && self.into == into { changed } else { None };
        let plain = src.width == w && src.height == h;
        if self.sizes != sizes {
            self.sizes = sizes;
            (self.across, self.down) = if plain || w == 0 || h == 0 { Default::default() } else { (Filter::new(src.width, w), Filter::new(src.height, h)) };
        }
        let pairs = match changed {
            None => vec![0..h.div_ceil(2)],
            Some(rows) => {
                let mut on = vec![false; h.div_ceil(2)];
                if plain { for r in rows { for p in r.start / 2..r.end.min(h).div_ceil(2) { on[p] = true; } } } else {
                    for (p, on) in on.iter_mut().enumerate() {
                        let (from, to) = (self.down.start[p * 2], self.down.start[(p * 2 + 1).min(h - 1)] + self.down.per);
                        *on = rows.iter().any(|r| r.start < to && r.end > from);
                    }
                }
                runs(&on)
            }
        };
        self.fill(src, w, h, out, &pairs);
        self.into = Some((out.y.as_ptr() as usize, out.width, out.height));
    }

    fn fill(&self, src: &Bgra, w: usize, h: usize, out: &mut I420, pairs: &[Range<usize>]) {
        // Not scaled (the usual case on a 1080p screen): straight from the capture.
        if src.width == w && src.height == h { return bands(plain_each(), w, h, out, pairs, |first, y, u, v| plain_band(src.data, src.stride, w, h, first, y, u, v)); }
        if w == 0 || h == 0 { return; }
        // Two rows at a time are scaled and converted while they are still in the processor's cache.
        let (fx, fy) = (&self.across, &self.down);
        bands(SCALED_EACH, w, h, out, pairs, |first, y, u, v| scaled_band(src, fx, fy, w, h, first, y, u, v));
    }
}

/// Where a row of flags is set: [no, yes, yes, no, yes] → 1..3, 4..5.
fn runs(on: &[bool]) -> Vec<Range<usize>> {
    let mut all: Vec<Range<usize>> = vec![];
    for (i, _) in on.iter().enumerate().filter(|(_, on)| **on) {
        match all.last_mut() { Some(r) if r.end == i => r.end += 1, _ => all.push(i..i + 1) }
    }
    all
}

/// Pixels of 4 bytes (B, G, R, A), rows `stride` bytes apart → I420, exactly as bgr_to_i420, in one pass over each pair of
/// rows and split across a few threads. A 1080p frame took 9.7 ms on one thread by way of a BGR copy (Apple M1), as long
/// as encoding it: together they held Roost under 50 frames a second.
pub fn to_i420(src: &[u8], stride: usize, w: usize, h: usize, out: &mut I420) {
    bands(plain_each(), w, h, out, &[0..h.div_ceil(2)], |first, y, u, v| plain_band(src, stride, w, h, first, y, u, v));
}

/// A thread for every so many pixels: one takes 0.1 ms and more to start on Windows. Scaled ones take the longest.
const SCALED_EACH: usize = 300_000;
fn plain_each() -> usize {
    // (With AVX2 all of a 1080p picture takes 0.4 ms. On four threads it took 0.7.)
    #[cfg(target_arch = "x86_64")]
    if std::arch::is_x86_feature_detected!("avx2") { return 2_500_000; }
    700_000
}

/// Splits those pairs of rows over a few threads, `each` pixels or more on every one: `work` gets the first row of a stretch and its planes.
fn bands(each: usize, w: usize, h: usize, out: &mut I420, stretches: &[Range<usize>], work: impl Fn(usize, &mut [u8], &mut [u8], &mut [u8]) + Sync) {
    if out.width != w || out.height != h { *out = I420::new(w, h); }
    if w == 0 || h == 0 { return; }
    let cw = out.chroma_width();
    let total: usize = stretches.iter().map(|r| r.len()).sum();
    if total == 0 { return; }
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 6);
    let threads = (total * 2 * w / each).clamp(1, cores);
    let each = total.div_ceil(threads);
    // Every thread's stretches, cut from the planes from top to bottom.
    let mut jobs: Vec<Vec<(usize, &mut [u8], &mut [u8], &mut [u8])>> = vec![vec![]];
    let (mut y, mut u, mut v, mut at, mut room) = (&mut out.y[..], &mut out.u[..], &mut out.v[..], 0, each);
    for r in stretches {
        let mut from = r.start;
        while from < r.end {
            if room == 0 { jobs.push(vec![]); room = each; }
            let n = (r.end - from).min(room);
            let (ys, us, vs);
            (_, y) = std::mem::take(&mut y).split_at_mut((from - at) * 2 * w);
            (_, u) = std::mem::take(&mut u).split_at_mut((from - at) * cw);
            (_, v) = std::mem::take(&mut v).split_at_mut((from - at) * cw);
            let rows = (n * 2 * w).min(y.len());
            (ys, y) = std::mem::take(&mut y).split_at_mut(rows);
            (us, u) = std::mem::take(&mut u).split_at_mut(n * cw);
            (vs, v) = std::mem::take(&mut v).split_at_mut(n * cw);
            jobs.last_mut().unwrap().push((from * 2, ys, us, vs));
            (at, from, room) = (from + n, from + n, room - n);
        }
    }
    let work = &work;
    let all = |job: Vec<(usize, &mut [u8], &mut [u8], &mut [u8])>| for (first, y, u, v) in job { work(first, y, u, v); };
    if jobs.len() == 1 { return all(jobs.pop().unwrap()); }
    // (One of them here: this thread would only wait.)
    let here = jobs.pop().unwrap();
    std::thread::scope(|scope| { for job in jobs { scope.spawn(move || all(job)); } all(here); });
}

/// `fn name(..)`: the body compiled once for any PC and, on x64, once more with AVX2, used where the processor has it
/// (Intel since 2013, AMD since 2015). Plain x64 has no way to multiply 32-bit numbers side by side.
macro_rules! fast {
    ($(#[$doc:meta])* fn $name:ident($($arg:ident: $t:ty),* $(,)?) $body:block) => {
        $(#[$doc])*
        #[allow(clippy::too_many_arguments)]
        fn $name($($arg: $t),*) {
            #[allow(clippy::too_many_arguments)]
            #[inline(always)]
            fn plain($($arg: $t),*) $body
            #[cfg(target_arch = "x86_64")]
            {
                #[allow(clippy::too_many_arguments)]
                #[target_feature(enable = "avx2")]
                unsafe fn avx2($($arg: $t),*) { plain($($arg),*) }
                // (Safe: only where the processor has it.)
                if std::arch::is_x86_feature_detected!("avx2") { return unsafe { avx2($($arg),*) }; }
            }
            plain($($arg),*)
        }
    };
}
pub(crate) use fast;

fast! { fn plain_band(src: &[u8], stride: usize, w: usize, h: usize, first: usize, y: &mut [u8], u: &mut [u8], v: &mut [u8]) {
    let cw = w.div_ceil(2);
    for (p, (u, v)) in u.chunks_mut(cw).zip(v.chunks_mut(cw)).enumerate() {
        let r = first + p * 2;
        let s0 = &src[r * stride..][..w * 4];
        let s1 = if r + 1 < h { Some(&src[(r + 1) * stride..][..w * 4]) } else { None };
        two_rows(s0, s1, w, &mut y[p * 2 * w..], u, v);
    }
} }

fast! { fn scaled_band(src: &Bgra, fx: &Filter, fy: &Filter, w: usize, h: usize, first: usize, y: &mut [u8], u: &mut [u8], v: &mut [u8]) {
    let cw = w.div_ceil(2);
    let mut line = vec![0u16; src.width * 4];
    let mut rows = vec![0u8; w * 8];
    for (p, (u, v)) in u.chunks_mut(cw).zip(v.chunks_mut(cw)).enumerate() {
        let r = first + p * 2;
        let two = r + 1 < h;
        let (s0, s1) = rows.split_at_mut(w * 4);
        for (r, row) in [(r, &mut *s0), (r + 1, &mut *s1)].into_iter().take(1 + two as usize) {
            let (start, weights) = fy.at(r);
            down(src, start, weights, &mut line);
            across_any(&line, fx, row);
        }
        two_rows(s0, if two { Some(s1) } else { None }, w, &mut y[p * 2 * w..], u, v);
    }
} }

/// One or two rows of BGRA → their luma, and one row of chroma: the average of each 2×2 block. BT.709 in 8-bit video
/// range, ×256 fixed point.
#[inline(always)]
fn two_rows(s0: &[u8], s1: Option<&[u8]>, w: usize, y: &mut [u8], u: &mut [u8], v: &mut [u8]) {
    let bgr = |p: &[u8]| (p[0] as i32, p[1] as i32, p[2] as i32);
    let luma = |s: &[u8], y: &mut [u8]| for (o, p) in y.iter_mut().zip(s.chunks_exact(4)) {
        let (b, g, r) = bgr(p);
        *o = (((47 * r + 157 * g + 16 * b + 128) >> 8) + 16) as u8;
    };
    let chroma = |b: i32, g: i32, r: i32| (
        (((-26 * r - 86 * g + 112 * b + 128) >> 8) + 128).clamp(16, 240) as u8,
        (((112 * r - 102 * g - 10 * b + 128) >> 8) + 128).clamp(16, 240) as u8);
    let (y0, y1) = y.split_at_mut(w);
    let whole = w / 2;
    // Most of a row with AVX2 where there is that, and the rest of it as on any PC.
    #[cfg(target_arch = "x86_64")]
    let done = match s1 {
        Some(s1) if std::arch::is_x86_feature_detected!("avx2") => unsafe { wide::two_rows(s0, s1, w, y0, y1, u, v) },
        _ => 0,
    };
    #[cfg(not(target_arch = "x86_64"))]
    let done = 0;
    // (One row alone: the second has no room, and nothing is done.)
    let (s0, s1, y0, y1) = (&s0[done * 4..], s1.map(|s| &s[done * 4..]), &mut y0[done..], &mut y1[done..]);
    let (u, v, w, whole) = (&mut u[done / 2..], &mut v[done / 2..], w - done, whole - done / 2);
    luma(s0, y0);
    if let Some(s1) = s1 {
        luma(s1, &mut y1[..w]);
        for (((u, v), p), q) in u.iter_mut().zip(v.iter_mut()).zip(s0.chunks_exact(8)).zip(s1.chunks_exact(8)) {
            let sum = |c: usize| (p[c] as i32 + p[c + 4] as i32 + q[c] as i32 + q[c + 4] as i32) >> 2;
            (*u, *v) = chroma(sum(0), sum(1), sum(2));
        }
    } else {
        for ((u, v), p) in u.iter_mut().zip(v.iter_mut()).zip(s0.chunks_exact(8)) {
            let sum = |c: usize| (p[c] as i32 + p[c + 4] as i32) >> 1;
            (*u, *v) = chroma(sum(0), sum(1), sum(2));
        }
    }
    // An odd width: the last column alone.
    if w % 2 == 1 {
        let (b, g, r) = bgr(&s0[(w - 1) * 4..]);
        let (b1, g1, r1) = s1.map_or((b, g, r), |s| bgr(&s[(w - 1) * 4..]));
        (u[whole], v[whole]) = chroma((b + b1) / 2, (g + g1) / 2, (r + r1) / 2);
    }
}

/// two_rows for 32 pixels at a time. The compiler made about four cycles a pixel of the plain one, a fifth of what Roost
/// took for a 1080p picture.
#[cfg(target_arch = "x86_64")]
mod wide {
    use std::arch::x86_64::*;

    /// Two numbers for each pair: what blue (or green) counts for, and red (or alpha).
    #[target_feature(enable = "avx2")]
    unsafe fn pair(low: i16, high: i16) -> __m256i { _mm256_set1_epi32((high as i32) << 16 | (low as u16) as i32) }

    /// Eight pixels: their luma, not yet moved up by 16.
    #[target_feature(enable = "avx2")]
    unsafe fn luma(p: __m256i) -> __m256i {
        let bytes = _mm256_set1_epi16(0xff);
        let rb = _mm256_madd_epi16(_mm256_and_si256(p, bytes), pair(16, 47));
        let g = _mm256_madd_epi16(_mm256_and_si256(_mm256_srli_epi16(p, 8), bytes), pair(157, 0));
        _mm256_srli_epi32(_mm256_add_epi32(_mm256_add_epi32(rb, g), _mm256_set1_epi32(128)), 8)
    }

    /// `down` for two to four rows, as much of the line as goes in 16s; says how much.
    ///
    /// # Safety
    /// Only where there is AVX2. (Every row is as long as the line.)
    #[target_feature(enable = "avx2")]
    pub unsafe fn down<'a>(row: impl Fn(usize) -> &'a [u8], weights: &[u16], line: &mut [u16]) -> usize {
        let n = line.len() / 16 * 16;
        // (A third row goes with itself, weighing nothing the second time.)
        let (a, b, two) = (row(0), row(1), pair(weights[0] as i16, weights[1] as i16));
        let more = (weights.len() > 2).then(|| (row(2), row(weights.len() - 1), pair(weights[2] as i16, if weights.len() > 3 { weights[3] as i16 } else { 0 })));
        assert!(a.len() >= n && b.len() >= n && more.is_none_or(|(c, d, _)| c.len() >= n && d.len() >= n));
        macro_rules! pairs { ($p:expr, $q:expr, $x:expr, $w:expr) => {{
            let p = _mm256_cvtepu8_epi16(_mm_loadu_si128($p.add($x).cast()));
            let q = _mm256_cvtepu8_epi16(_mm_loadu_si128($q.add($x).cast()));
            (_mm256_madd_epi16(_mm256_unpacklo_epi16(p, q), $w), _mm256_madd_epi16(_mm256_unpackhi_epi16(p, q), $w))
        }} }
        let (a, b, out) = (a.as_ptr(), b.as_ptr(), line.as_mut_ptr());
        let put = |x: usize, l, h| _mm256_storeu_si256(out.add(x).cast(), _mm256_packus_epi32(_mm256_srli_epi32(l, 4), _mm256_srli_epi32(h, 4)));
        match more {
            None => for x in (0..n).step_by(16) { let (l, h) = pairs!(a, b, x, two); put(x, l, h); },
            Some((c, d, w)) => {
                let (c, d) = (c.as_ptr(), d.as_ptr());
                for x in (0..n).step_by(16) {
                    let ((l, h), (l2, h2)) = (pairs!(a, b, x, two), pairs!(c, d, x, w));
                    put(x, _mm256_add_epi32(l, l2), _mm256_add_epi32(h, h2));
                }
            }
        }
        n
    }

    /// `across` for two to four weights a pixel and a whole number of fours, four pixels at a time. The multiplication that adds
    /// up pairs takes signed numbers: the line goes in less 32768, and as a pixel's weights add up to 4096, that is the same
    /// for every pixel and added again at the end.
    ///
    /// # Safety
    /// Only where there is AVX2. (The lengths are checked.)
    #[target_feature(enable = "avx2")]
    pub unsafe fn across<const N: usize>(line: &[u16], f: &super::Filter, out: &mut [u8]) {
        let n = f.start.len();
        assert!((2..=4).contains(&N) && n % 4 == 0 && out.len() >= n * 4 && f.weights.len() == n * N);
        assert!(f.start.iter().all(|s| (s + N) * 4 <= line.len()));
        let (top, back) = (_mm256_set1_epi16(i16::MIN), _mm256_set1_epi32((1 << 27) + (1 << 19)));
        let (line, start, weights) = (line.as_ptr(), f.start.as_ptr(), f.weights.as_ptr());
        // (Written out by a macro: as a function the compiler called it for every two pixels.)
        macro_rules! both { ($low:expr, $high:expr) => { _mm256_inserti128_si256(_mm256_castsi128_si256($low), $high, 1) } }
        // Two of the weights, side by side, for each of two pixels, by what they weigh.
        macro_rules! pairs { ($x:expr, $k:expr) => {{
            let (p, q) = (line.add((*start.add($x) + $k) * 4), line.add((*start.add($x + 1) + $k) * 4));
            let (a, b) = (weights.add($x * N + $k), weights.add(($x + 1) * N + $k));
            // (The last of three alone: nothing may be read beyond it.)
            let (v, w) = if $k + 1 < N {
                (both!(_mm_loadu_si128(p.cast()), _mm_loadu_si128(q.cast())),
                    both!(_mm_set1_epi32(a.cast::<i32>().read_unaligned()), _mm_set1_epi32(b.cast::<i32>().read_unaligned())))
            } else { (both!(_mm_loadl_epi64(p.cast()), _mm_loadl_epi64(q.cast())), both!(_mm_set1_epi32(*a as i32), _mm_set1_epi32(*b as i32))) };
            let v = _mm256_xor_si256(v, top);
            _mm256_madd_epi16(_mm256_unpacklo_epi16(v, _mm256_srli_si256(v, 8)), w)
        }} }
        macro_rules! two { ($x:expr) => {{
            let mut sum = _mm256_add_epi32(pairs!($x, 0), back);
            if N > 2 { sum = _mm256_add_epi32(sum, pairs!($x, 2)); }
            _mm256_srli_epi32(sum, 20)
        }} }
        for x in (0..n).step_by(4) {
            let v = _mm256_packs_epi32(two!(x), two!(x + 2));
            let v = _mm_packus_epi16(_mm256_castsi256_si128(v), _mm256_extracti128_si256(v, 1));
            _mm_storeu_si128(out.as_mut_ptr().add(x * 4).cast(), _mm_shuffle_epi32(v, 0xd8));
        }
    }

    /// Does as many of the `w` columns as go in 32s, and says how many.
    ///
    /// # Safety
    /// Only where there is AVX2. (The lengths are checked.)
    #[target_feature(enable = "avx2")]
    pub unsafe fn two_rows(s0: &[u8], s1: &[u8], w: usize, y0: &mut [u8], y1: &mut [u8], u: &mut [u8], v: &mut [u8]) -> usize {
        let n = w / 32 * 32;
        assert!(s0.len() >= n * 4 && s1.len() >= n * 4 && y0.len() >= n && y1.len() >= n && u.len() >= n / 2 && v.len() >= n / 2);
        let (bytes, in_order) = (_mm256_set1_epi16(0xff), _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7));
        for x in (0..n).step_by(32) {
            let row = |s: &[u8]| {
                let s = s.as_ptr().add(x * 4).cast::<__m256i>();
                [_mm256_loadu_si256(s), _mm256_loadu_si256(s.add(1)), _mm256_loadu_si256(s.add(2)), _mm256_loadu_si256(s.add(3))]
            };
            let (a, b) = (row(s0), row(s1));
            for (p, y) in [(&a, y0.as_mut_ptr()), (&b, y1.as_mut_ptr())] {
                let l = _mm256_packus_epi16(_mm256_packs_epi32(luma(p[0]), luma(p[1])), _mm256_packs_epi32(luma(p[2]), luma(p[3])));
                let l = _mm256_add_epi8(_mm256_permutevar8x32_epi32(l, in_order), _mm256_set1_epi8(16));
                _mm256_storeu_si256(y.add(x).cast(), l);
            }
            for half in 0..2 {
                let (a0, a1, b0, b1) = (a[half * 2], a[half * 2 + 1], b[half * 2], b[half * 2 + 1]);
                // Each colour of four pixels added up: two rows, then neighbours, then a quarter of it.
                let four = |a0, a1, b0, b1| {
                    let (l, r) = (_mm256_add_epi16(a0, b0), _mm256_add_epi16(a1, b1));
                    let (l, r) = (_mm256_add_epi16(l, _mm256_srli_epi64(l, 32)), _mm256_add_epi16(r, _mm256_srli_epi64(r, 32)));
                    let both = _mm256_castps_si256(_mm256_shuffle_ps(_mm256_castsi256_ps(l), _mm256_castsi256_ps(r), 0x88));
                    _mm256_srli_epi16(_mm256_permute4x64_epi64(both, 0xd8), 2)
                };
                let low = |p| _mm256_and_si256(p, bytes);
                let high = |p| _mm256_and_si256(_mm256_srli_epi16(p, 8), bytes);
                let (rb, g) = (four(low(a0), low(a1), low(b0), low(b1)), four(high(a0), high(a1), high(b0), high(b1)));
                let part = |of_rb, of_g| {
                    let sum = _mm256_add_epi32(_mm256_madd_epi16(rb, of_rb), _mm256_madd_epi16(g, of_g));
                    _mm256_add_epi32(_mm256_srai_epi32(_mm256_add_epi32(sum, _mm256_set1_epi32(128)), 8), _mm256_set1_epi32(128))
                };
                let uv = _mm256_packs_epi32(part(pair(112, -26), pair(-86, 0)), part(pair(-10, 112), pair(-102, 0)));
                let uv = _mm256_permutevar8x32_epi32(_mm256_packus_epi16(uv, uv), in_order);
                let uv = _mm_min_epu8(_mm_max_epu8(_mm256_castsi256_si128(uv), _mm_set1_epi8(16)), _mm_set1_epi8(240u8 as i8));
                let at = x / 2 + half * 8;
                _mm_storel_epi64(u.as_mut_ptr().add(at).cast(), uv);
                _mm_storel_epi64(v.as_mut_ptr().add(at).cast(), _mm_unpackhi_epi64(uv, uv));
            }
        }
        n
    }
}

/// The scaler as it was until 0.2.72 (BGR, 3 bytes a pixel, no alpha): the reference the faster one must match.
#[cfg(test)]
pub fn scale_bgra_reference(src: &Bgra, dst_w: usize, dst_h: usize, out: &mut Vec<u8>) {
    out.resize(dst_w * dst_h * 3, 0);
    if src.width == dst_w && src.height == dst_h {
        for y in 0..dst_h {
            let row = &src.data[y * src.stride..y * src.stride + dst_w * 4];
            let o = &mut out[y * dst_w * 3..(y + 1) * dst_w * 3];
            for x in 0..dst_w { o[x * 3..x * 3 + 3].copy_from_slice(&row[x * 4..x * 4 + 3]); }
        }
        return;
    }
    let xt = taps(src.width, dst_w);
    let yt = taps(src.height, dst_h);
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 6);
    let rows_each = dst_h.div_ceil(threads).max(1);
    let sw = src.width;
    std::thread::scope(|scope| {
        for (band, chunk) in out.chunks_mut(rows_each * dst_w * 3).enumerate() {
            let (xt, yt) = (&xt, &yt);
            scope.spawn(move || {
                // Vertical first: the source rows an output row covers, weighted into one line (a straight run over
                // memory the compiler vectorises), then the line filtered across once. Filtering each source row
                // across and then combining them did the slow part once per source row, not once per output row:
                // 2560x1440 -> 1080p with the conversion went from 5.9 to 4.4 ms (Apple M1), the same bytes out.
                let mut line = vec![0u32; sw * 4];
                for (r, orow) in chunk.chunks_mut(dst_w * 3).enumerate() {
                    let ty = &yt[band * rows_each + r];
                    line.iter_mut().for_each(|v| *v = 0);
                    for (k, wy) in ty.weights.iter().enumerate() {
                        let srow = &src.data[(ty.start + k) * src.stride..(ty.start + k) * src.stride + sw * 4];
                        let wy = *wy as u32;
                        for (l, s) in line.iter_mut().zip(srow.iter()) { *l += *s as u32 * wy; }
                    }
                    // Vertical sums are ≤ 255·4096; keep 8 fractional bits before the horizontal weight.
                    line.iter_mut().for_each(|v| *v >>= 4);
                    for (x, tx) in xt.iter().enumerate() {
                        let (mut b, mut g, mut rr) = (0u32, 0u32, 0u32);
                        let px = &line[tx.start * 4..(tx.start + tx.weights.len()) * 4];
                        for (p, wx) in px.chunks_exact(4).zip(tx.weights.iter()) {
                            let w = *wx as u32;
                            b += p[0] * w;
                            g += p[1] * w;
                            rr += p[2] * w;
                        }
                        let o = &mut orow[x * 3..x * 3 + 3];
                        o[0] = ((b + (1 << 19)) >> 20).min(255) as u8;
                        o[1] = ((g + (1 << 19)) >> 20).min(255) as u8;
                        o[2] = ((rr + (1 << 19)) >> 20).min(255) as u8;
                    }
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pictures that change a little at a time, by the changed rows alone: the same as each converted whole.
    #[test]
    fn the_changed_rows_alone_make_the_same_picture() {
        let mut seed = 5u32;
        let mut rnd = move |n: usize| { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); (seed >> 8) as usize % n };
        for (sw, sh, w, h) in [(640, 361, 640, 361), (1920, 1080, 1920, 1080), (1920, 1080, 1280, 720), (2560, 1440, 1920, 1080), (1000, 700, 334, 234), (642, 362, 640, 360), (64, 48, 2, 2)] {
            let mut data: Vec<u8> = (0..sw * sh * 4).map(|_| rnd(256) as u8).collect();
            let (mut c, mut out) = (Converter::default(), I420::new(w, h));
            c.convert(&Bgra { width: sw, height: sh, stride: sw * 4, data: &data }, w, h, &mut out);
            for i in 0..12 {
                let rows: Vec<Range<usize>> = (0..rnd(4)).map(|_| { let a = rnd(sh); a..(a + 1 + rnd(if i % 3 == 0 { sh } else { 9 })).min(sh) }).collect();
                for r in &rows { for b in &mut data[r.start * sw * 4..r.end * sw * 4] { *b = b.wrapping_mul(29).wrapping_add(i as u8 + 1); } }
                let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &data };
                c.convert_changed(&src, w, h, &mut out, Some(&rows));
                let mut whole = I420::new(w, h);
                Converter::default().convert(&src, w, h, &mut whole);
                assert!(out.y == whole.y && out.u == whole.u && out.v == whole.v, "{sw}x{sh} to {w}x{h}, change {i}: {rows:?}");
            }
            // Somewhere else, nothing of the last picture is there: all of it is made.
            let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &data };
            let mut other = I420::new(w, h);
            c.convert_changed(&src, w, h, &mut other, Some(&[]));
            assert!(other.y == out.y && other.u == out.u && other.v == out.v);
        }
    }

    /// How long a small change takes against the whole: cargo test --release changed_rows_timings -- --ignored --nocapture
    #[test]
    #[ignore]
    fn changed_rows_timings() {
        for (sw, sh, w, h) in [(1920, 1080, 1920, 1080), (2560, 1440, 1920, 1080), (3840, 2160, 1920, 1080)] {
            let data: Vec<u8> = (0..sw * sh * 4).map(|i| (i * 31 % 251) as u8).collect();
            let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &data };
            let (mut c, mut out) = (Converter::default(), I420::new(w, h));
            c.convert(&src, w, h, &mut out);
            let mut time = |rows: Option<&[Range<usize>]>| {
                let mut t: Vec<f64> = (0..60).map(|_| { let t = std::time::Instant::now(); c.convert_changed(&src, w, h, &mut out, rows); t.elapsed().as_secs_f64() * 1000.0 }).collect();
                t.sort_by(f64::total_cmp);
                t[30]
            };
            println!("{sw}x{sh} to {w}x{h}: whole {:.2} ms, 40 rows of it {:.2}, a third {:.2}", time(None), time(Some(&[300..340])), time(Some(&[0..sh / 3])));
        }
    }

    #[test]
    fn the_faster_scaler_matches_the_reference_byte_for_byte() {
        for (sw, sh, w, h) in [(2560usize, 1440usize, 1920usize, 1080usize), (1920, 1080, 1280, 720), (3840, 2160, 1920, 1080), (3840, 2160, 1280, 720),
            (3840, 2160, 640, 360), (3840, 2160, 1600, 900), (2880, 1800, 1919, 1199), (37, 21, 20, 11), (37, 21, 36, 21), (9, 9, 3, 3), (5, 7, 8, 5), (3, 2, 1, 1), (40, 40, 3, 39)] {
            let stride = sw * 4 + 12;
            let mut data: Vec<u8> = (0..stride * sh).map(|i| ((i * 2654435761usize) >> 13) as u8).collect();
            // Some of it black and white, where rounding would go over.
            for (i, b) in data.iter_mut().enumerate() { if (i / 64) % 3 == 0 { *b = if (i / 8) % 2 == 0 { 255 } else { 0 }; } }
            let src = Bgra { width: sw, height: sh, stride, data: &data };
            let (mut bgr, mut plain, mut fast) = (Vec::new(), I420::new(w, h), I420::new(1, 1));
            scale_bgra_reference(&src, w, h, &mut bgr);
            bgr_to_i420(&bgr, w, h, &mut plain);
            Converter::default().convert(&src, w, h, &mut fast);
            let off = plain.y.iter().zip(&fast.y).chain(plain.u.iter().zip(&fast.u)).chain(plain.v.iter().zip(&fast.v)).filter(|(a, b)| a != b).count();
            assert_eq!(off, 0, "{sw}x{sh} -> {w}x{h}: bytes that differ");
        }
    }

    #[test]
    fn a_converter_follows_new_sizes() {
        let data: Vec<u8> = (0..64 * 48 * 4).map(|i| ((i * 2654435761usize) >> 13) as u8).collect();
        let src = Bgra { width: 64, height: 48, stride: 64 * 4, data: &data };
        let mut c = Converter::default();
        for (w, h) in [(30, 22), (64, 48), (48, 36), (30, 22)] {
            let (mut a, mut b) = (I420::new(1, 1), I420::new(1, 1));
            c.convert(&src, w, h, &mut a);
            Converter::default().convert(&src, w, h, &mut b);
            assert!(a.y == b.y && a.u == b.u && a.v == b.v, "{w}x{h}");
        }
    }

    fn solid(w: usize, h: usize, bgra: [u8; 4]) -> Vec<u8> { bgra.repeat(w * h) }

    #[test]
    fn taps_cover_the_source_exactly() {
        for (s, d) in [(3840, 1920), (2560, 1280), (1920, 1279), (5, 2), (7, 7)] {
            let t = taps(s, d);
            assert_eq!(t.len(), d);
            for x in &t { assert_eq!(x.weights.iter().map(|w| *w as u32).sum::<u32>(), 4096, "{s}->{d}"); }
            let last = t.last().unwrap();
            assert!(last.start + last.weights.len() <= s);
        }
    }

    #[test]
    fn flat_colours_stay_flat_through_scaling_and_conversion() {
        let data = solid(64, 48, [255, 255, 255, 255]);
        let src = Bgra { width: 64, height: 48, stride: 64 * 4, data: &data };
        let mut out = I420::new(2, 2);
        Converter::default().convert(&src, 30, 22, &mut out);
        assert!(out.y.iter().all(|v| *v == 235), "white is 235 in video range");
        assert!(out.u.iter().all(|v| *v == 128) && out.v.iter().all(|v| *v == 128));
        let data = solid(10, 10, [0, 0, 0, 255]);
        let src = Bgra { width: 10, height: 10, stride: 40, data: &data };
        Converter::default().convert(&src, 10, 10, &mut out);
        assert!(out.y.iter().all(|v| *v == 16));
    }

    #[test]
    fn the_fast_conversion_matches_the_plain_one_at_every_size() {
        for (w, h) in [(1, 1), (2, 2), (3, 5), (7, 4), (64, 48), (33, 17), (1920, 1080), (1279, 719)] {
            let mut bgra = vec![0u8; w * h * 4 + 8];
            let mut seed = (w * 31 + h) as u32;
            for b in bgra.iter_mut() { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); *b = (seed >> 24) as u8; }
            let bgr: Vec<u8> = bgra.chunks(4).take(w * h).flat_map(|p| [p[0], p[1], p[2]]).collect();
            let mut plain = I420::new(w, h);
            bgr_to_i420(&bgr, w, h, &mut plain);
            let mut fast = I420::new(1, 1);
            to_i420(&bgra, w * 4, w, h, &mut fast);
            assert!(plain.y == fast.y && plain.u == fast.u && plain.v == fast.v, "BGRA {w}x{h}");
        }
    }

    /// cargo test --release shrinking_timings -- --ignored --nocapture
    #[test]
    #[ignore]
    fn shrinking_timings() {
        for (sw, sh, w, h) in [(1920usize, 1080usize, 1280usize, 720usize), (1920, 1080, 1600, 900), (1920, 1080, 960, 540), (2560, 1440, 1920, 1080), (3840, 2160, 1280, 720)] {
            let data: Vec<u8> = (0..sw * sh * 4).map(|i| (i * 2654435761usize >> 13) as u8).collect();
            let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &data };
            let (fx, fy) = (Filter::new(sw, w), Filter::new(sh, h));
            let mut c = Converter::default();
            let mut out = I420::new(w, h);
            let mut best = |f: &mut dyn FnMut(&mut I420)| (0..80).map(|_| { let t = std::time::Instant::now(); f(&mut out); t.elapsed().as_secs_f64() * 1000.0 }).fold(f64::MAX, f64::min);
            let one = best(&mut |o| scaled_band(&src, &fx, &fy, w, h, 0, &mut o.y, &mut o.u, &mut o.v));
            let all = best(&mut |o| c.convert(&src, w, h, o));
            println!("SHRINK {sw}x{sh} -> {w}x{h} ({} across, {} down): {one:.2} ms on one thread, {all:.2} as Roost does it", fx.per, fy.per);
        }
    }

    /// cargo test --release conversion_timings -- --ignored --nocapture
    #[test]
    #[ignore]
    fn conversion_timings() {
        for (w, h) in [(1280usize, 720usize), (1920, 1080)] {
            let bgra: Vec<u8> = (0..w * h * 4).map(|i| (i * 2654435761usize >> 13) as u8).collect();
            let (mut y, mut u, mut v) = (vec![0u8; w * h], vec![0u8; w * h / 4], vec![0u8; w * h / 4]);
            let mut best = f64::MAX;
            for _ in 0..60 {
                let t = std::time::Instant::now();
                plain_band(&bgra, w * 4, w, h, 0, &mut y, &mut u, &mut v);
                best = best.min(t.elapsed().as_secs_f64() * 1000.0);
            }
            println!("CONVERT {w}x{h} on one thread: {best:.2} ms at best");
        }
    }

    #[test]
    fn a_red_picture_is_red() {
        let data = solid(8, 8, [0, 0, 255, 255]);
        let src = Bgra { width: 8, height: 8, stride: 32, data: &data };
        let mut out = I420::new(8, 8);
        Converter::default().convert(&src, 4, 4, &mut out);
        assert!((60..=66).contains(&out.y[0]), "BT.709 red luma is 63, got {}", out.y[0]);
        assert!(out.v[0] > 230, "strong red difference, got {}", out.v[0]);
    }
}
