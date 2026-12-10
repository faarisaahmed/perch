//! Pictures: BGRA (what Windows captures) scaled with an area filter and converted to I420 (what H.264 encodes),
//! in BT.709 video range, which the encoder also writes into the stream's VUI so browsers show the right colours.
use openh264::formats::YUVSource;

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

/// Scales `src` to `dst_w × dst_h` BGR (3 bytes a pixel, no alpha), splitting the work across a few threads.
pub fn scale_bgra(src: &Bgra, dst_w: usize, dst_h: usize, out: &mut Vec<u8>) {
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

/// BGR (3 bytes a pixel) → I420, BT.709 video range. Chroma is the average of each 2×2 block. The plain statement of
/// the conversion: to_i420 below does the same, faster, and its test holds it to this.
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
pub struct Converter { bgr: Vec<u8> }

impl Default for Converter { fn default() -> Self { Self { bgr: Vec::new() } } }

impl Converter {
    pub fn convert(&mut self, src: &Bgra, w: usize, h: usize, out: &mut I420) {
        // Not scaled (the usual case on a 1080p screen): straight from the capture, without a BGR copy in between.
        if src.width == w && src.height == h { return to_i420(src.data, 4, src.stride, w, h, out); }
        scale_bgra(src, w, h, &mut self.bgr);
        to_i420(&self.bgr, 3, w * 3, w, h, out);
    }
}

/// Pixels `px` bytes each (3: B, G, R; 4: B, G, R, A), rows `stride` bytes apart → I420, exactly as bgr_to_i420, in one
/// pass over each pair of rows and split across a few threads. A 1080p frame took 9.7 ms on one thread by way of a BGR
/// copy (Apple M1), as long as encoding it: together they held Roost under 50 frames a second.
pub fn to_i420(src: &[u8], px: usize, stride: usize, w: usize, h: usize, out: &mut I420) {
    if out.width != w || out.height != h { *out = I420::new(w, h); }
    const YR: i32 = 47; const YG: i32 = 157; const YB: i32 = 16;
    const UR: i32 = -26; const UG: i32 = -86; const UB: i32 = 112;
    const VR: i32 = 112; const VG: i32 = -102; const VB: i32 = -10;
    let cw = out.chroma_width();
    let ch = h.div_ceil(2);
    if w == 0 || ch == 0 { return; }
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 6);
    let pairs_each = ch.div_ceil(threads).max(1);
    let I420 { y, u, v, .. } = out;
    let luma = |b: i32, g: i32, r: i32| (((YR * r + YG * g + YB * b + 128) >> 8) + 16) as u8;
    std::thread::scope(|scope| {
        let bands = y.chunks_mut(pairs_each * 2 * w).zip(u.chunks_mut(pairs_each * cw)).zip(v.chunks_mut(pairs_each * cw));
        for (band, ((yb, ub), vb)) in bands.enumerate() {
            scope.spawn(move || {
                for (p, (uo, vo)) in ub.chunks_mut(cw).zip(vb.chunks_mut(cw)).enumerate() {
                    let r0 = (band * pairs_each + p) * 2;
                    let two = r0 + 1 < h;
                    let (y0, rest) = yb[p * 2 * w..].split_at_mut(w);
                    let y1 = if two { &mut rest[..w] } else { &mut [][..] };
                    let s0 = &src[r0 * stride..r0 * stride + w * px];
                    let s1 = if two { &src[(r0 + 1) * stride..(r0 + 1) * stride + w * px] } else { s0 };
                    for cx in 0..cw {
                        let (mut sb, mut sg, mut sr, mut n) = (0i32, 0i32, 0i32, 0i32);
                        for x in [cx * 2, cx * 2 + 1] {
                            if x >= w { continue; }
                            let q = x * px;
                            let (b, g, r) = (s0[q] as i32, s0[q + 1] as i32, s0[q + 2] as i32);
                            y0[x] = luma(b, g, r);
                            sb += b; sg += g; sr += r; n += 1;
                            if two {
                                let (b, g, r) = (s1[q] as i32, s1[q + 1] as i32, s1[q + 2] as i32);
                                y1[x] = luma(b, g, r);
                                sb += b; sg += g; sr += r; n += 1;
                            }
                        }
                        let (r, g, b) = (sr / n, sg / n, sb / n);
                        uo[cx] = (((UR * r + UG * g + UB * b + 128) >> 8) + 128).clamp(16, 240) as u8;
                        vo[cx] = (((VR * r + VG * g + VB * b + 128) >> 8) + 128).clamp(16, 240) as u8;
                    }
                }
            });
        }
    });
}

/// The scaler as it was (each source row across, then the rows combined): the reference the faster one must match.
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
    std::thread::scope(|scope| {
        for (band, chunk) in out.chunks_mut(rows_each * dst_w * 3).enumerate() {
            let (xt, yt) = (&xt, &yt);
            scope.spawn(move || {
                let mut line = vec![0u32; dst_w * 3];
                for (r, orow) in chunk.chunks_mut(dst_w * 3).enumerate() {
                    let ty = &yt[band * rows_each + r];
                    line.iter_mut().for_each(|v| *v = 0);
                    for (k, wy) in ty.weights.iter().enumerate() {
                        let srow = &src.data[(ty.start + k) * src.stride..];
                        for (x, tx) in xt.iter().enumerate() {
                            let (mut b, mut g, mut rr) = (0u32, 0u32, 0u32);
                            for (j, wx) in tx.weights.iter().enumerate() {
                                let p = (tx.start + j) * 4;
                                let w = *wx as u32;
                                b += srow[p] as u32 * w;
                                g += srow[p + 1] as u32 * w;
                                rr += srow[p + 2] as u32 * w;
                            }
                            let wy = *wy as u32;
                            // Horizontal sums are ≤ 255·4096; keep 8 fractional bits before the vertical weight.
                            line[x * 3] += (b >> 4) * wy;
                            line[x * 3 + 1] += (g >> 4) * wy;
                            line[x * 3 + 2] += (rr >> 4) * wy;
                        }
                    }
                    for (o, v) in orow.iter_mut().zip(line.iter()) { *o = ((v + (1 << 19)) >> 20).min(255) as u8; }
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_faster_scaler_matches_the_reference_byte_for_byte() {
        for (sw, sh, w, h) in [(2560usize, 1440usize, 1920usize, 1080usize), (1920, 1080, 1280, 720), (3840, 2160, 1280, 720), (37, 21, 20, 11)] {
            let data: Vec<u8> = (0..sw * sh * 4).map(|i| ((i * 2654435761usize) >> 13) as u8).collect();
            let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &data };
            let (mut a, mut b) = (Vec::new(), Vec::new());
            scale_bgra(&src, w, h, &mut a); scale_bgra_reference(&src, w, h, &mut b);
            let worst = a.iter().zip(&b).map(|(x, y)| (*x as i32 - *y as i32).abs()).max().unwrap();
            assert_eq!(worst, 0, "{sw}x{sh} -> {w}x{h}");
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
            to_i420(&bgra, 4, w * 4, w, h, &mut fast);
            assert!(plain.y == fast.y && plain.u == fast.u && plain.v == fast.v, "BGRA {w}x{h}");
            let mut fast3 = I420::new(w, h);
            to_i420(&bgr, 3, w * 3, w, h, &mut fast3);
            assert!(plain.y == fast3.y && plain.u == fast3.u && plain.v == fast3.v, "BGR {w}x{h}");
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
