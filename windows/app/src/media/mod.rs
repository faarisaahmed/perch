pub mod h264;
pub mod opus;
pub mod synthetic;
pub mod yuv;

/// How long each step of a frame takes (cargo test --release frame_timings -- --ignored --nocapture): scaling and
/// converting a captured picture, and encoding it, at the sizes Roost sends.
#[cfg(test)]
mod timings {
    use super::h264::H264;
    use super::synthetic;
    use super::yuv::{Bgra, Converter, I420};
    use std::time::Instant;

    fn moving_bgra(w: usize, h: usize, i: usize) -> Vec<u8> {
        let mut v = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let p = (y * w + x) * 4;
                let band = (((x + y + i * 6) / 96) & 1) as u8;
                v[p] = 40 + band * 80; v[p + 1] = (y * 255 / h) as u8; v[p + 2] = ((x + i * 12) % 256) as u8; v[p + 3] = 255;
            }
        }
        v
    }

    #[test]
    #[ignore]
    fn slice_timings() {
        let (w, h) = (1920, 1080);
        let frames: Vec<Vec<u8>> = (0..4).map(|i| moving_bgra(w, h, i)).collect();
        for n in [1u32, 2, 3, 4] {
            let mut conv = Converter::default();
            let mut pic = I420::new(w, h);
            let mut enc = H264::with_slices(w, h, 60, 6000, None, n).unwrap();
            let (mut te, mut bytes) = (0f64, 0usize);
            let mut dec = openh264::decoder::Decoder::new().unwrap();
            let (mut mse, mut count) = (0f64, 0usize);
            for i in 1..61 {
                let src = Bgra { width: w, height: h, stride: w * 4, data: &frames[i % 4] };
                conv.convert(&src, w, h, &mut pic);
                let t = Instant::now();
                let out = enc.encode(&pic, false, (i * 16) as u64).unwrap();
                te += t.elapsed().as_secs_f64();
                if let Some(f) = out {
                    bytes += f.annex_b.len();
                    if let Ok(Some(yuv)) = dec.decode(&f.annex_b) {
                        use openh264::formats::YUVSource;
                        let (ys, _, _) = yuv.strides();
                        let dy = yuv.y();
                        let mut e = 0f64;
                        for r in 0..h { for c in 0..w { let d = dy[r * ys + c] as f64 - pic.y[r * w + c] as f64; e += d * d; } }
                        mse += e / (w * h) as f64; count += 1;
                    }
                }
            }
            let psnr = 10.0 * (255.0f64 * 255.0 / (mse / count as f64)).log10();
            println!("{n} slices: encode {:.1} ms a frame, {} kB in all, luma PSNR {:.2} dB over {count} frames", te * 1000.0 / 60.0, bytes / 1000, psnr);
        }
    }

    #[test]
    #[ignore]
    fn start_timings() {
        let (w, h) = (1920, 1080);
        let frame = moving_bgra(w, h, 0);
        for n in [1u32, 2, 4, 1, 2, 4] {
            let t = Instant::now();
            let mut enc = H264::with_slices(w, h, 60, 6000, None, n).unwrap();
            let made = t.elapsed().as_secs_f64() * 1000.0;
            let mut conv = Converter::default();
            let mut pic = I420::new(w, h);
            conv.convert(&Bgra { width: w, height: h, stride: w * 4, data: &frame }, w, h, &mut pic);
            let t = Instant::now();
            enc.encode(&pic, true, 0).unwrap();
            println!("{n} slices: made in {made:.1} ms, first keyframe {:.1} ms", t.elapsed().as_secs_f64() * 1000.0);
        }
    }

    #[test]
    #[ignore]
    fn scale_timings() {
        for (sw, sh, w, h) in [(2560, 1600, 1920, 1200), (2880, 1800, 1920, 1200), (3840, 2160, 1920, 1080), (2560, 1440, 1920, 1080), (1920, 1080, 1280, 720)] {
            let frames: Vec<Vec<u8>> = (0..2).map(|i| moving_bgra(sw, sh, i)).collect();
            let mut conv = Converter::default();
            let mut pic = I420::new(w, h);
            let t = Instant::now();
            for i in 0..30 { conv.convert(&Bgra { width: sw, height: sh, stride: sw * 4, data: &frames[i % 2] }, w, h, &mut pic); }
            println!("{sw}x{sh} -> {w}x{h}: {:.1} ms", t.elapsed().as_secs_f64() * 1000.0 / 30.0);
            let mut bgr = Vec::new();
            let t = Instant::now();
            for i in 0..30 { super::yuv::scale_bgra(&Bgra { width: sw, height: sh, stride: sw * 4, data: &frames[i % 2] }, w, h, &mut bgr); }
            let ts = t.elapsed().as_secs_f64() * 1000.0 / 30.0;
            let t = Instant::now();
            for _ in 0..30 { super::yuv::to_i420(&bgr, 3, w * 3, w, h, &mut pic); }
            println!("    scale {:.1} ms, to I420 {:.1} ms", ts, t.elapsed().as_secs_f64() * 1000.0 / 30.0);
        }
    }

    #[test]
    #[ignore]
    fn frame_timings() {
        for (sw, sh, w, h) in [(1920, 1080, 1920, 1080), (2560, 1440, 1920, 1080), (1920, 1080, 1280, 720)] {
            let frames: Vec<Vec<u8>> = (0..4).map(|i| moving_bgra(sw, sh, i)).collect();
            let mut conv = Converter::default();
            let mut pic = I420::new(w, h);
            let mut enc = H264::new(w, h, 60, 6000, None).unwrap();
            let (mut tc, mut te, n) = (0f64, 0f64, 60);
            for i in 0..n {
                let src = Bgra { width: sw, height: sh, stride: sw * 4, data: &frames[i % 4] };
                let t = Instant::now();
                conv.convert(&src, w, h, &mut pic);
                tc += t.elapsed().as_secs_f64();
                if i == 0 { synthetic::draw(&mut I420::new(16, 16), 0, None); }
                let t = Instant::now();
                let _ = enc.encode(&pic, i == 0, (i * 16) as u64).unwrap();
                te += t.elapsed().as_secs_f64();
            }
            println!("{sw}x{sh} -> {w}x{h}: convert {:.1} ms, encode {:.1} ms a frame", tc * 1000.0 / n as f64, te * 1000.0 / n as f64);
        }
    }
}
