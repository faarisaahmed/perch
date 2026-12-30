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
    /// The last picture, scrolled.
    scrolled: bool,
}

/// A picture that takes the link longer than this, ms, comes coarser ...
const QUICK_MS: f64 = 150.0;
/// ... at most this coarse: text is easily read.
const COARSEST: i32 = 36;
/// Finer than this isn't worth sending a still screen again for (39 dB).
const ENOUGH: i32 = 28;
/// OpenH264 encodes a still block again only for more than five.
const STEP: i32 = 6;
/// A page that comes while another scrolls, or no longer after it than this, ms, may be coarser: it would hold up what
/// follows (at 3 Mbit/s one in twenty pictures came 0.3 s late, now 0.1), and it is made finer as it goes on.
const GOING_MS: i64 = 100;
const COARSEST_GOING: i32 = 44;
/// What comes into view while a page scrolls may take the link this long, ms, a picture ...
const FLOW_MS: f64 = 20.0;
/// ... and with more than FREE_MS before it, but no more than this, it comes as coarse as a new page.
const BEHIND_MS: i64 = 200;
/// A page that scrolls faster, with more than a little new a picture, may take the link this long a picture, or this long while
/// more than FREE_MS is before it: the first one after somebody read was as fine as can be, 50 to 150 ms of the link, and all that
/// came after it was as late.
/// (Only for the first one and while behind: 143 -> 88 ms late at 3 Mbit/s, for all of them 73, as sharp.)
const FAST_MS: f64 = 33.0;
const FAST_BEHIND_MS: f64 = 20.0;
/// All of a page that goes on scrolling is made finer a step at a time, this long apart, ms, and so many times what the last
/// step took the link: no more than an eighth of it goes there.
const STEP_EVERY_MS: i64 = 300;
const STEP_SHARE: i64 = 8;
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
    /// When it last scrolled.
    scrolled_at: i64,
    /// When a page last came, or was last made finer as it scrolled, and how long that took the link, ms.
    stepped_at: i64,
    took: i64,
    /// The last picture was such a step.
    stepped: bool,
}

impl Sharp {
    /// The finest and coarsest quantizer for `p`.
    fn limits(&mut self, p: &Picture) -> (i32, i32) {
        if p.at < self.at { *self = Self::default(); } else {
            self.queued = (self.queued + p.last_bits - (p.at - self.at).min(10_000) * p.rate / 1000).max(0);
        }
        self.at = p.at;
        if std::mem::take(&mut self.stepped) && p.rate > 0 { self.took = p.last_bits * 1000 / p.rate; }
        // More than a little is moving.
        let much = p.moved * 50 >= p.blocks;
        let coarsest = if self.scrolled_at > 0 && p.at - self.scrolled_at <= GOING_MS { COARSEST_GOING } else { COARSEST };
        if p.scrolled { self.scrolled_at = p.at; }
        if much { self.moved_at = p.at; }
        if !p.screen || !p.part || p.rate <= 0 { return (p.least, p.most); }
        let takes = p.moved as f64 * BLOCK_BITS * 1000.0 / p.rate as f64;
        if takes > QUICK_MS {
            let coarser = p.least + ((takes / QUICK_MS).ln() * STEPS) as i32;
            return (coarser.min(coarsest).max(p.least).min(p.most), p.most);
        }
        if p.scrolled && !much { if let Some(l) = self.scrolling(p, takes) { return l; } }
        if much {
            if !p.scrolled { return (p.least, p.most); }
            let flow = if self.queued * 1000 > p.rate * FREE_MS { FAST_BEHIND_MS } else { FAST_MS };
            let coarser = p.least + ((takes / flow).max(1.0).ln() * STEPS) as i32;
            return (coarser.min(COARSEST).max(p.least).min(p.most), p.most);
        }
        if self.base > ENOUGH.max(p.least) {
            let free = self.queued * 1000 <= p.rate * FREE_MS && p.at - self.moved_at >= STILL_MS;
            if free { self.base = (self.base - STEP).max(p.least); }
            let q = self.base.min(p.most);
            return (q, q);
        }
        (p.least, p.most)
    }

    /// The same for a picture with a little new on it, while the link keeps up. Left to OpenH264 a page of real text stood at 48
    /// to 51, the coarsest there is, for as long as it scrolled, at a third of the bitrate: what comes into view is a
    /// hundredth of the picture, and it goes by the whole. 18.9 dB at 3 Mbit/s, now 26.8; at 6, 23.7 and 41.5.
    fn scrolling(&mut self, p: &Picture, takes: f64) -> Option<(i32, i32)> {
        let wait = self.queued * 1000 / p.rate;
        if wait > BEHIND_MS { return None; }
        // (Any finer, and OpenH264 encodes all the rest again as well.)
        let alone = if self.base > 0 { self.base - STEP + 1 } else { 0 };
        let most = if wait > FREE_MS { COARSEST } else {
            if self.base > ENOUGH.max(p.least) && p.at - self.stepped_at >= STEP_EVERY_MS.max(self.took * STEP_SHARE) {
                (self.stepped_at, self.stepped) = (p.at, true);
                self.base = (self.base - STEP).max(p.least);
                let q = self.base.min(p.most);
                return Some((q, q));
            }
            (p.least + ((takes / FLOW_MS).max(1.0).ln() * STEPS) as i32).max(ENOUGH)
        };
        let most = most.max(alone).max(p.least).min(p.most);
        Some((alone.max(p.least).min(most), most))
    }

    /// `p` gets the quantizer `q`.
    fn chosen(&mut self, p: &Picture, q: i32) {
        if !p.screen { self.base = 0; } else if !p.part { self.base = q; } else if p.moved > 0 { self.base = self.base.max(q); }
        if !p.part || p.moved * 4 > p.blocks { self.stepped_at = p.at; }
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
        Picture { at, rate: kbps * 1000, last_bits: last_kb * 8000, moved, blocks: ALL, least: 20, most: 51, part: true, screen: true, scrolled: false }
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

    /// As `picture`s of a page that scrolls: what each gets, once OpenH264 has taken the coarsest it may.
    fn scroll(s: &mut Sharp, from: i64, n: i64, kbps: i64, step_kb: i64) -> Vec<i32> {
        let mut last = 0;
        (0..n).map(|i| {
            let p = Picture { scrolled: true, ..picture(from + i * 33, kbps, 500, last) };
            let (least, most) = s.limits(&p);
            assert!(least <= most, "{least} to {most}");
            last = if s.stepped { step_kb } else { 8 };
            s.chosen(&p, most);
            most
        }).collect()
    }

    #[test]
    fn a_page_that_scrolls_gets_sharp_as_it_goes_and_not_ever_coarser() {
        let mut s = Sharp::default();
        let page = picture(0, 6000, 30_000, 0);
        assert_eq!(s.limits(&page).0, 36);
        s.chosen(&page, 36);
        // The page itself, 216 KB, is still going out at first: no finer than it, nor coarser. (With more of it new, left to OpenH264.)
        let mut first = Picture { scrolled: true, ..picture(33, 6000, 500, 216) };
        assert_eq!(s.limits(&first), (36, 36));
        s.chosen(&first, 36);
        first = Picture { scrolled: true, ..picture(200, 6000, 500, 2) };
        assert_eq!(s.limits(&first), (31, 36));
        s.chosen(&first, 36);
        let went = scroll(&mut s, 233, 120, 6000, 30);
        assert!(went.iter().all(|q| *q <= 36) && went.windows(2).all(|w| w[1] <= w[0].max(ENOUGH)), "{went:?}");
        assert_eq!(*went.last().unwrap(), ENOUGH, "{went:?}");
        assert!(went[..2].iter().all(|q| *q >= 31), "not at once: {went:?}");
    }

    #[test]
    fn a_page_that_comes_while_another_scrolls_may_be_coarser() {
        let mut s = Sharp::default();
        scroll(&mut s, 1000, 10, 3000, 30);
        assert_eq!(s.limits(&picture(1330, 3000, 30_000, 2)).0, COARSEST_GOING);
        // Not once it has stood still.
        assert_eq!(s.limits(&picture(5000, 3000, 30_000, 0)).0, COARSEST);
    }

    /// Somebody read, and scrolls fast: 4% of the picture new each time.
    #[test]
    fn the_first_pictures_of_a_fast_scroll_do_not_fill_the_link() {
        let fast = |at, kbps, last_kb| Picture { scrolled: true, ..picture(at, kbps, ALL / 25, last_kb) };
        let least = |kbps| Sharp::default().limits(&fast(5000, kbps, 0));
        assert_eq!(least(20_000), (20, 51), "a fast link takes it as it is");
        assert_eq!(least(2200), (36, 51), "{COARSEST} at most");
        let (first, _) = least(3000);
        assert!((27..COARSEST).contains(&first), "{first}");
        // More than 60 ms still to go: a little less, so that it catches up.
        let mut s = Sharp::default();
        s.limits(&fast(5000, 3000, 0));
        let behind = s.limits(&fast(5033, 3000, 60)).0;
        assert!(behind > first && behind <= COARSEST, "{first}, then {behind}");
        // Something else that moves as much is left to OpenH264, as before.
        assert_eq!(Sharp::default().limits(&picture(5000, 3000, ALL / 25, 0)), (20, 51));
    }

    /// A clock, a caret or a spinner on a page that stands still: that is sharpened as if nothing moved.
    #[test]
    fn something_small_that_moves_does_not_keep_a_page_coarse() {
        let mut s = Sharp::default();
        s.chosen(&picture(0, 6000, 18_000, 0), 44);
        let went: Vec<i32> = (1..30).map(|i| {
            let p = picture(i * 33, 6000, 60, match i { 1 => 90, 10 | 14 | 18 => 60, _ => 0 });
            let q = s.limits(&p).0;
            s.chosen(&p, q);
            q
        }).collect();
        assert!(went.iter().position(|q| *q <= ENOUGH).is_some_and(|i| i < 25), "{went:?}");
    }

    #[test]
    fn steps_that_take_the_link_long_come_seldom() {
        let steps = |kb: i64| {
            let mut s = Sharp { base: 51, ..Default::default() };
            let mut last = 0;
            (0..270).filter(|i| {
                let p = Picture { scrolled: true, ..picture(1000 + i * 33, 1500, 300, last) };
                let (least, most) = s.limits(&p);
                last = if s.stepped { kb } else { 2 };
                s.chosen(&p, most);
                s.stepped && least == most
            }).count()
        };
        assert_eq!((steps(10), steps(75)), (4, 3)); // (51 to 28 in steps of six; 75 KB are 0.4 s)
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
