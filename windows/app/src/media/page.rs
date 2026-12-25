//! Whether what moves on the screen is a page: the last picture's rows, where they were or all moved up or down by the
//! same. Only asked while the picture is encoded as a film (Content in h264.rs), for a page that scrolls costs as much
//! as a film does then, so being cheap can't tell: a page turned with the wheel after a video took 4.4 Mbit/s at 23 dB,
//! where it takes 1.2 at 39 dB as a screen (h264.rs, screens_compared), for as long as it was scrolled.
use std::collections::HashMap;

/// So many strips of the picture are looked at, each this wide: less than a third of a 1080p picture.
const STRIPS: usize = 8;
const WIDE: usize = 64;
/// This much of what isn't plain has to be found again, of 100.
const FOUND: usize = 80;

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Seen {
    /// Nothing changed (where it was looked at).
    Still,
    Page,
    Other,
}

#[derive(Default)]
pub struct Page {
    /// Each strip's rows as they were, one number each; 0 for a plain one.
    rows: Vec<u64>,
    now: Vec<u64>,
    size: (usize, usize),
}

impl Page {
    /// What the next picture is to the last one.
    pub fn look(&mut self, y: &[u8], w: usize, h: usize) -> Seen {
        if w < STRIPS * WIDE { return Seen::Other; }
        self.now.clear();
        for s in 0..STRIPS {
            let x = (w - WIDE) * s / (STRIPS - 1);
            self.now.extend((0..h).map(|r| row(&y[r * w + x..][..WIDE])));
        }
        std::mem::swap(&mut self.rows, &mut self.now); // (`now` is the last one from here on)
        if std::mem::replace(&mut self.size, (w, h)) != (w, h) || self.now.len() != self.rows.len() { return Seen::Other; }
        let (rows, last) = (&self.rows, &self.now);
        let all = rows.iter().filter(|v| **v != 0).count();
        let same = rows.iter().zip(last).filter(|(a, b)| a == b && **a != 0).count();
        if rows == last { return Seen::Still; }
        // Too little on it to say.
        if all < h / 4 { return Seen::Other; }
        // Where the rows that changed were: the place most of them say.
        let mut votes: HashMap<isize, usize> = HashMap::new();
        for (now, last) in rows.chunks_exact(h).zip(last.chunks_exact(h)) {
            // (Rows found more than once say nothing.)
            let mut at: HashMap<u64, Option<usize>> = HashMap::with_capacity(h);
            for (r, v) in last.iter().enumerate().filter(|(_, v)| **v != 0) { at.entry(*v).and_modify(|e| *e = None).or_insert(Some(r)); }
            for (r, v) in now.iter().enumerate().filter(|(r, v)| **v != 0 && **v != last[*r]) {
                if let Some(Some(from)) = at.get(v) { *votes.entry(*from as isize - r as isize).or_default() += 1; }
            }
        }
        let by = votes.into_iter().max_by_key(|(d, n)| (*n, -d.abs())).map_or(0, |v| v.0);
        let moved = rows.chunks_exact(h).zip(last.chunks_exact(h)).map(|(now, last)| now.iter().enumerate()
            .filter(|(r, v)| **v != 0 && **v != last[*r] && usize::try_from(*r as isize + by).is_ok_and(|f| last.get(f) == Some(v))).count()).sum::<usize>();
        if (same + moved) * 100 >= all * FOUND { Seen::Page } else { Seen::Other }
    }

    pub fn forget(&mut self) { *self = Self::default(); }
}

/// One number for a row's pixels, 0 if they are all alike.
fn row(p: &[u8]) -> u64 {
    let first = u64::from_ne_bytes([p[0]; 8]);
    let (mut h, mut differs) = (0xcbf2_9ce4_8422_2325u64, 0);
    for b in p.chunks_exact(8) {
        let v = u64::from_ne_bytes(b.try_into().unwrap());
        differs |= v ^ first;
        h = (h ^ v).wrapping_mul(0x9e37_79b9_7f4a_7c15).rotate_left(29);
    }
    if differs == 0 { 0 } else { h | 1 }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 1280;
    const H: usize = 720;

    // Lines of "text": every 24 rows 14 with something on them, different in each.
    fn page(rows: usize) -> Vec<u8> {
        let mut y = vec![235u8; W * rows];
        let mut x = 1u32;
        for r in (0..rows).filter(|r| r % 24 < 14) { for p in &mut y[r * W..][..W] { x ^= x << 13; x ^= x >> 17; x ^= x << 5; if x % 3 == 0 { *p = 40; } } }
        y
    }

    #[test]
    fn a_page_that_scrolls_is_known_and_a_film_is_not() {
        let long = page(H * 3);
        let at = |r: usize| long[r * W..][..W * H].to_vec();
        let look = |a: &[u8], b: &[u8]| { let mut p = Page::default(); assert_eq!(p.look(a, W, H), Seen::Other, "the first says nothing"); p.look(b, W, H) };
        assert_eq!(look(&at(0), &at(0)), Seen::Still);
        for by in [1, 9, 25, 120] { assert_eq!(look(&at(200), &at(200 + by)), Seen::Page, "down by {by}"); assert_eq!(look(&at(200), &at(200 - by)), Seen::Page, "up by {by}"); }
        assert_eq!(look(&at(0), &at(H + 7)), Seen::Other, "another page");
        // A key typed, and a bar at the top that stays while the rest scrolls.
        let mut typed = at(0); for r in 100..112 { typed[r * W + 30..][..9].fill(90); }
        assert_eq!(look(&at(0), &typed), Seen::Page);
        let bar = |r: usize| { let mut y = at(r); y[..W * 80].copy_from_slice(&long[W * 1500..][..W * 80]); y };
        assert_eq!(look(&bar(200), &bar(215)), Seen::Page);
        // All of it sideways, or a film in more than a quarter of it.
        let mut side = at(0); for r in 0..H { side[r * W..][..W].rotate_left(6); }
        assert_eq!(look(&at(0), &side), Seen::Other);
        let film = |k: u32| { let mut y = at(0); for r in 100..600 { for c in 200..1000 { y[r * W + c] = ((r as u32 * 31 + c as u32 * 17 + k * 7919).wrapping_mul(2654435761) >> 24) as u8; } } y };
        assert_eq!(look(&film(1), &film(2)), Seen::Other);
        // Another size says nothing, and hardly anything on it neither.
        let mut p = Page::default(); p.look(&at(0), W, H); assert_eq!(p.look(&at(0), W, H / 2), Seen::Other);
        let plain = vec![200u8; W * H]; let mut dot = plain.clone(); dot[W * 50 + 30] = 0;
        assert_eq!(look(&plain, &dot), Seen::Other);
    }

    /// `cargo test --release what_looking_costs -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn what_looking_costs() {
        let long = page(H * 2);
        for by in [9, 700] {
            let mut p = Page::default();
            let t = std::time::Instant::now();
            for i in 0..100 { p.look(&long[i % 2 * by * W..][..W * H], W, H); }
            println!("moved by {by}: {:.2} ms a picture", t.elapsed().as_secs_f64() * 10.0);
        }
    }
}
