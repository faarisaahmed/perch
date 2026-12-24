//! `roost --selftest`: quick checks that the parts work on this PC (the encoder, Opus, the key map, input planning,
//! and on Windows the displays, capture and sound), printed one per line. Exit 0 when all pass.
use crate::media::{h264::H264, opus::AudioPipeline, synthetic, yuv::I420};

/// Set in the second process that times the encoders.
const ENCODERS_ONLY: &str = "ROOST_SELFTEST_ENCODERS";

/// The PC's own video encoders: reported, never counted (Roost doesn't use them yet), and timed in a process of their
/// own, because a graphics driver can crash the one it is in.
#[cfg(windows)]
fn encoders() {
    let r = std::env::current_exe().and_then(|me| std::process::Command::new(me).arg("--selftest").env(ENCODERS_ONLY, "1").status());
    match r {
        Ok(s) if s.success() => {}
        Ok(s) => println!("info the encoder timing stopped early ({s})"),
        Err(e) => println!("info the encoder timing didn't start: {e}"),
    }
}

pub fn run() -> i32 {
    #[cfg(windows)]
    if std::env::var_os(ENCODERS_ONLY).is_some() { crate::sys::mf::selftest(|l| println!("info {l}")); return 0; }
    let failed = std::cell::Cell::new(0);
    let check = |name: &str, r: Result<String, String>| match r {
        Ok(detail) => println!("ok   {name}{}", if detail.is_empty() { String::new() } else { format!(" ({detail})") }),
        Err(e) => { failed.set(failed.get() + 1); println!("FAIL {name}: {e}"); }
    };
    check("key map covers every required key", {
        let missing: Vec<String> = crate::keymap::required().into_iter().filter(|c| crate::keymap::lookup(c).is_none()).collect();
        if missing.is_empty() { Ok(String::new()) } else { Err(missing.join(", ")) }
    });
    check("input planning", if crate::app::selftest_input() { Ok(String::new()) } else { Err("a click didn't plan a move and a press".into()) });
    check("H.264 encoder", (|| {
        let mut e = H264::new(1280, 720, 30, 3000, None)?;
        let mut pic = I420::new(1280, 720);
        synthetic::draw(&mut pic, 0, None);
        let t = std::time::Instant::now();
        let f = e.encode(&pic, true, 0)?.ok_or("no first frame")?;
        if !f.keyframe { return Err("the first frame isn't a keyframe".into()); }
        Ok(format!("{} bytes, {} ms", f.annex_b.len(), t.elapsed().as_millis()))
    })());
    // Reported, not judged: 1080p encode time in two slices and in four, and what this PC uses.
    check("1080p encode by slices", (|| {
        let (w, h) = (1920, 1080);
        let mut bgra = vec![0u8; w * h * 4];
        let mut conv = crate::media::yuv::Converter::default();
        let mut pic = I420::new(w, h);
        let mut out = Vec::new();
        for n in [2u32, 4] {
            let mut e = H264::with_slices(w, h, 60, 6000, None, n)?;
            let mut te = 0f64;
            for i in 0..30usize {
                for (k, b) in bgra.iter_mut().enumerate().step_by(97) { *b = (k / 97 + i * 7) as u8; }
                conv.convert(&crate::media::yuv::Bgra { width: w, height: h, stride: w * 4, data: &bgra }, w, h, &mut pic);
                let t = std::time::Instant::now();
                e.encode(&pic, false, (i * 16) as u64)?;
                te += t.elapsed().as_secs_f64();
            }
            out.push(format!("{n}: {:.1} ms", te * 1000.0 / 30.0));
        }
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        Ok(format!("{}; {} cores, using {}", out.join(", "), cores, H264::slices_for(cores)))
    })());
    // Reported, not judged: how long a 1080p frame takes to convert from the capture's BGRA and to encode, on this PC.
    check("1080p frame timings", (|| {
        let (w, h) = (1920, 1080);
        let mut bgra = vec![0u8; w * h * 4];
        let mut conv = crate::media::yuv::Converter::default();
        let mut pic = I420::new(w, h);
        let mut e = H264::new(w, h, 60, 6000, None)?;
        let (mut tc, mut te) = (0f64, 0f64);
        for i in 0..30usize {
            for (k, b) in bgra.iter_mut().enumerate().step_by(97) { *b = (k / 97 + i * 7) as u8; }
            let src = crate::media::yuv::Bgra { width: w, height: h, stride: w * 4, data: &bgra };
            let t = std::time::Instant::now();
            conv.convert(&src, w, h, &mut pic);
            tc += t.elapsed().as_secs_f64();
            let t = std::time::Instant::now();
            e.encode(&pic, i == 0, (i * 16) as u64)?;
            te += t.elapsed().as_secs_f64();
        }
        Ok(format!("convert {:.1} ms, encode {:.1} ms a frame", tc * 1000.0 / 30.0, te * 1000.0 / 30.0))
    })());
    // Reported, not judged: what the High profile costs this PC over Baseline, on fine detail that slides (many bits: where
    // CABAC takes the most time) after a first picture that is big. In turns, so that a busy moment falls on both.
    check("1080p encode, Baseline and High", (|| {
        let (w, h) = (1920usize, 1080usize);
        let mut encoders = [H264::for_viewers(w, h, 60, 6000, None, false)?, H264::for_viewers(w, h, 60, 6000, None, true)?];
        let (mut first, mut later, mut bytes) = ([0f64; 2], [0f64; 2], [0usize; 2]);
        let mut pic = I420::new(w, h);
        for i in 0..40usize {
            for r in 0..h { for c in 0..w {
                pic.y[r * w + c] = 40 + (((((c + i * 3) / 5).wrapping_mul(7919) ^ ((r + i * 2) / 7).wrapping_mul(6101)).wrapping_mul(2654435761) >> 11) % 90) as u8;
            } }
            for (k, e) in encoders.iter_mut().enumerate() {
                let t = std::time::Instant::now();
                let out = e.encode(&pic, i == 0, (i * 16) as u64)?;
                let ms = t.elapsed().as_secs_f64() * 1000.0;
                if i == 0 { first[k] = ms } else { later[k] += ms / 39.0 }
                bytes[k] += out.map_or(0, |f| f.annex_b.len());
            }
        }
        Ok(format!("first picture {:.1} and {:.1} ms, later ones {:.1} and {:.1} ms, {} and {} KB in all",
            first[0], first[1], later[0], later[1], bytes[0] / 1000, bytes[1] / 1000))
    })());
    check("Opus encoder", (|| {
        let mut p = AudioPipeline::new()?;
        let mut n = 0;
        p.feed(&synthetic::Tone::default().next(1920), 0, |_, _| n += 1);
        if n == 2 { Ok(String::new()) } else { Err(format!("{n} packets for 40 ms")) }
    })());
    // CI machines run without a desktop or sound card: there the PC-specific checks are reported, not counted.
    let lenient = std::env::var("ROOST_SELFTEST_LENIENT").as_deref() == Ok("1");
    let core_failed = failed.get();
    for (name, r) in crate::sys::selftest() { check(&name, r); }
    let failed = failed.get();
    let counted = if lenient { core_failed } else { failed };
    if counted == 0 { println!("all checks passed{}", if lenient && failed > core_failed { " (PC-specific failures ignored)" } else { "" }); }
    #[cfg(windows)]
    encoders();
    if counted == 0 { 0 } else { 1 }
}
