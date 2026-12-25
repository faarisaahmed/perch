//! How fine each picture may be, for a screen. OpenH264 gives a picture a quantizer a few steps from the last one's, so a
//! new page after a still one was as fine as can be: 280 KB, and nothing to see of it for 0.7 s on a link of 3 Mbit/s.
//! And what had come out coarse stayed that way: it leaves a block that stands still alone unless its quantizer is more
//! than five steps finer than the block's own, and it went finer by two or three a picture.
//!
//! So what would take the link long comes coarser first, and once the link has taken it the rest follows, six steps at a time.
//! lines.cpp asks here just before OpenH264 chooses.
use std::cell::RefCell;

/// What lines.cpp knows of a picture about to be encoded.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Picture {
    /// Its time, ms.
    at: i64,
    /// Bits a second to aim for, and those the last picture took.
    rate: i64,
    last_bits: i64,
    /// Blocks of 8 × 8 that are new (neither as they were nor scrolled), of all.
    moved: u32,
    blocks: u32,
    /// The quantizers it may have now (lower is finer).
    least: i32,
    most: i32,
    /// Only of a screen's, and not one that is encoded whole.
    part: bool,
    screen: bool,
}

/// A picture that takes the link longer than this, ms, comes coarser ...
const QUICK_MS: f64 = 150.0;
/// ... at most this coarse: text is easily read.
const COARSEST: i32 = 36;
/// Finer than this isn't worth sending a still screen again for (39 dB).
const ENOUGH: i32 = 28;
/// OpenH264 encodes a still block again only for more than five.
const STEP: i32 = 6;
/// What the link may still have to take, ms, when more is sent only to sharpen: keys and clicks come after it.
const FREE_MS: i64 = 60;
/// ... and how long the screen must have stood still, ms. In the pause between two turns of the wheel, the next one had to
/// wait behind it: on 3 Mbit/s one picture in twenty came after 0.21 s instead of 0.14.
const STILL_MS: i64 = 300;
/// A block of text takes about this many bits at 20, and one part in e less for every 22 steps.
const BLOCK_BITS: f64 = 120.0;
const STEPS: f64 = 22.0;

#[derive(Default)]
struct Sharp {
    /// The coarsest that anything on the screen was last encoded with.
    base: i32,
    at: i64,
    /// When more than a little last moved.
    moved_at: i64,
    /// Bits that a link of just the bitrate still had to take then.
    queued: i64,
}

impl Sharp {
    /// The finest and coarsest quantizer for `p`.
    fn limits(&mut self, p: &Picture) -> (i32, i32) {
        if p.at < self.at { *self = Self::default(); } else {
            self.queued = (self.queued + p.last_bits - (p.at - self.at).min(10_000) * p.rate / 1000).max(0);
        }
        self.at = p.at;
        // More than a little is moving: OpenH264 knows best.
        let much = p.moved * 50 >= p.blocks;
        if much { self.moved_at = p.at; }
        if !p.screen || !p.part || p.rate <= 0 { return (p.least, p.most); }
        let takes = p.moved as f64 * BLOCK_BITS * 1000.0 / p.rate as f64;
        if takes > QUICK_MS {
            let coarser = p.least + ((takes / QUICK_MS).ln() * STEPS) as i32;
            return (coarser.min(COARSEST).max(p.least).min(p.most), p.most);
        }
        if much { return (p.least, p.most); }
        if self.base > ENOUGH.max(p.least) {
            let free = self.queued * 1000 <= p.rate * FREE_MS && p.at - self.moved_at >= STILL_MS;
            if free { self.base = (self.base - STEP).max(p.least); }
            let q = self.base.min(p.most);
            return (q, q);
        }
        (p.least, p.most)
    }

    /// `p` gets the quantizer `q`.
    fn chosen(&mut self, p: &Picture, q: i32) {
        if !p.screen { self.base = 0; } else if !p.part { self.base = q; } else if p.moved > 0 { self.base = self.base.max(q); }
    }
}

thread_local! {
    /// The encoder this thread last encoded with (each has its own thread) and what is known of it.
    static OF: RefCell<(usize, Sharp)> = Default::default();
}

fn of<T>(encoder: *const (), then: impl FnOnce(&mut Sharp) -> T) -> T {
    OF.with_borrow_mut(|(whose, sharp)| {
        if *whose != encoder as usize { (*whose, *sharp) = (encoder as usize, Sharp::default()); }
        then(sharp)
    })
}

/// # Safety
/// From lines.cpp, with a picture of its own.
#[no_mangle]
unsafe extern "C" fn roost_limits(encoder: *const (), picture: *mut Picture) {
    let p = &mut *picture;
    (p.least, p.most) = of(encoder, |s| s.limits(p));
}

/// # Safety
/// As above, after OpenH264 chose `q`.
#[no_mangle]
unsafe extern "C" fn roost_chosen(encoder: *const (), picture: *const Picture, q: i32) { of(encoder, |s| s.chosen(&*picture, q)); }

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: u32 = 32_640; // of 1920 × 1088

    fn picture(at: i64, kbps: i64, moved: u32, last_kb: i64) -> Picture {
        Picture { at, rate: kbps * 1000, last_bits: last_kb * 8000, moved, blocks: ALL, least: 20, most: 51, part: true, screen: true }
    }

    #[test]
    fn a_new_page_comes_coarse_and_is_sharpened_once_the_link_has_taken_it() {
        let mut s = Sharp::default();
        let page = picture(1000, 3000, 18_000, 0);
        assert_eq!(s.limits(&page), (COARSEST, 51));
        s.chosen(&page, 36);
        // 132 KB are 352 ms at 3 Mbit/s.
        let mut went = vec![];
        for i in 1..30 {
            let p = picture(1000 + i * 33, 3000, 0, if i == 1 { 132 } else if went.len() == 1 && went[0] == (i - 1, 30) { 60 } else { 0 });
            let (least, most) = s.limits(&p);
            if least == most && least < 36 && went.last().is_none_or(|(_, q)| *q != least) { went.push((i, least)); }
            s.chosen(&p, least);
        }
        assert_eq!(went.iter().map(|w| w.1).collect::<Vec<_>>(), [30, 24]);
        assert!((8..=10).contains(&went[0].0), "after the page: {went:?}");
        assert!(went[1].0 >= went[0].0 + 4, "after the first step: {went:?}");
        assert_eq!(s.limits(&picture(3000, 3000, 0, 0)), (20, 51), "sharp: left alone");
    }

    /// 100 pixels in 0.15 s, and again after 0.4: nothing is sent only to sharpen in between, and all is once it stops.
    #[test]
    fn nothing_gets_in_the_way_of_the_next_turn_of_the_wheel() {
        let (mut s, mut sharpened) = (Sharp::default(), vec![]);
        for i in 0..90i64 {
            let turning = i < 60 && i % 12 < 5;
            let p = picture(i * 33, 3000, if turning { 4000 } else { 0 }, if i > 0 && i <= 60 && (i - 1) % 12 < 5 { 6 } else { 0 });
            let (least, most) = s.limits(&p);
            if least == most && s.base < 36 && sharpened.last().is_none_or(|(_, q)| *q != least) { sharpened.push((i, least)); }
            s.chosen(&p, if turning { 36 } else { least });
        }
        assert!(sharpened[0].0 >= 60 && sharpened.last().unwrap().1 <= ENOUGH, "{sharpened:?}");
    }

    #[test]
    fn a_fast_link_is_left_alone_and_a_small_change_is_sharpened_as_well() {
        let mut s = Sharp::default();
        assert_eq!(s.limits(&picture(0, 20_000, 18_000, 0)), (20, 51));
        // A key typed while pictures are coarse, as after a big one.
        let key = picture(33, 1500, 40, 0);
        assert_eq!(s.limits(&key), (20, 51));
        s.chosen(&key, 40);
        assert_eq!(s.limits(&picture(100, 1500, 0, 1)), (40, 40), "not at once");
        assert_eq!(s.limits(&picture(400, 1500, 0, 0)), (34, 34));
        assert_eq!(s.limits(&picture(500, 1500, 0, 0)), (28, 28));
        assert_eq!(s.limits(&picture(5000, 20_000, 2000, 0)), (20, 51));
    }

    #[test]
    fn the_viewers_own_limit_and_films_are_left_as_they_are() {
        let mut s = Sharp::default();
        let sharp = Picture { most: 30, ..picture(0, 1500, 30_000, 0) };
        assert_eq!(s.limits(&sharp), (30, 30));
        let film = Picture { screen: false, ..picture(33, 1500, 30_000, 0) };
        assert_eq!(s.limits(&film), (20, 51));
        s.chosen(&film, 45);
        assert_eq!(s.base, 0);
        let whole = Picture { part: false, ..picture(66, 1500, 0, 0) };
        assert_eq!(s.limits(&whole), (20, 51));
        s.chosen(&whole, 34);
        assert_eq!(s.limits(&picture(5000, 1500, 0, 20)), (28, 28), "a whole picture is sharpened too");
    }
}
