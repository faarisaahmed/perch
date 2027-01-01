//! The PC's mouse pointer, for a viewer that draws it itself. In the picture it follows a phone's finger a whole round trip
//! late; drawn by the viewer it moves with the finger, and the picture doesn't change for it. While a capture leaves the
//! pointer out (`"pointer": false`), this tells the host what it looks like and where it is:
//!   {"e":"pointer-shape","n":3,"w","h","hx","hy" (pixels),"sw","sh" (the shown part of the screen, pixels),"png":base64}
//!   {"e":"pointer-shape","n":0}                      hidden
//!   {"e":"pointer-at","x":0…1,"y":0…1}               where it is in the shown part
//! `png` comes only the first time a shape is seen; after that `n` names it.
use crate::capture::{Dragged, Shown, Sink};
use crate::planner::Rect;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

const EVERY: Duration = Duration::from_millis(33);
const MOST_SHAPES: usize = 64;
const MOST_BYTES: usize = 48_000;

pub struct Shape { pub w: usize, pub h: usize, pub hx: i32, pub hy: i32, pub rgba: Vec<u8> }

/// The pointer now, on the virtual desktop; `shape` only when it is another than at the last look.
pub struct Look { pub shown: bool, pub x: f64, pub y: f64, pub shape: Option<Shape> }

pub type Looker = Box<dyn FnMut() -> Look + Send>;
pub type LookerFactory = Arc<dyn Fn() -> Looker + Send + Sync>;

/// What has been told, and what is news.
#[derive(Default)]
struct Teller { seen: HashMap<Vec<u8>, u32>, last: u32, shape: Option<(u32, Shape)>, told: Value, at: Option<(f64, f64)> }

impl Teller {
    fn news(&mut self, look: Look, b: Rect) -> Vec<Value> {
        let mut out = vec![];
        if b.w <= 0.0 || b.h <= 0.0 { return out; }
        let mut png = None;
        if let Some(s) = look.shape {
            if let Some(n) = self.seen.get(&s.rgba) { self.shape = Some((*n, s)); }
            else if let Some(made) = encode(&s).filter(|p| p.len() <= MOST_BYTES) {
                if self.seen.len() >= MOST_SHAPES { self.seen.clear(); } // (numbers go on, so none is mistaken for another)
                self.last += 1;
                self.seen.insert(s.rgba.clone(), self.last);
                self.shape = Some((self.last, s));
                png = Some(made);
            }
        }
        let e = match &self.shape {
            _ if !look.shown => Some(json!({"e": "pointer-shape", "n": 0})),
            Some((n, s)) => Some(json!({"e": "pointer-shape", "n": n, "w": s.w, "h": s.h, "hx": s.hx, "hy": s.hy, "sw": b.w, "sh": b.h})),
            None => None,
        };
        if let Some(mut e) = e.filter(|e| *e != self.told) {
            self.told = e.clone();
            if let Some(p) = png { e["png"] = json!(base64::engine::general_purpose::STANDARD.encode(p)); }
            out.push(e);
        }
        if self.at != Some((look.x, look.y)) {
            self.at = Some((look.x, look.y));
            let part = |v: f64| (v * 10_000.0).round() / 10_000.0;
            out.push(json!({"e": "pointer-at", "x": part((look.x - b.x) / b.w), "y": part((look.y - b.y) / b.h)}));
        }
        out
    }
}

fn encode(s: &Shape) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut e = png::Encoder::new(&mut out, s.w as u32, s.h as u32);
    e.set_color(png::ColorType::Rgba);
    e.set_depth(png::BitDepth::Eight);
    e.write_header().ok()?.write_image_data(&s.rgba).ok()?;
    Some(out)
}

/// A picture with see-through parts from a pointer drawn on black and on white (BGR of each, 8 bytes a pixel). Where it turns
/// round what is under it (the text pointer often does), which a picture can't: black, with a white edge.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn see_through(both: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h * 4];
    let mut turns = vec![false; w * h];
    for (i, (d, s)) in out.chunks_exact_mut(4).zip(both.chunks_exact(8)).enumerate() {
        let through = (0..3).map(|c| s[c + 4] as i32 - s[c] as i32).sum::<i32>() / 3;
        if through < -64 { turns[i] = true; d[3] = 255; continue; }
        let a = 255 - through.clamp(0, 255);
        if a == 0 { continue; }
        for c in 0..3 { d[c] = (s[2 - c] as i32 * 255 / a).min(255) as u8; }
        d[3] = a as u8;
    }
    for i in (0..w * h).filter(|i| turns[*i]) {
        let (x, y) = (i % w, i / w);
        for ny in y.saturating_sub(1)..(y + 2).min(h) {
            for nx in x.saturating_sub(1)..(x + 2).min(w) {
                let n = ny * w + nx;
                if out[n * 4 + 3] == 0 { out[n * 4..n * 4 + 4].fill(255); }
            }
        }
    }
    out
}

/// The pretend PC's pointer: an arrow of sorts, resting in the middle.
pub fn synthetic() -> Looker {
    let (w, h) = (12, 19);
    let mut rgba = vec![0u8; w * h * 4];
    for y in 0..h { for x in 0..w.min(y + 1) { rgba[(y * w + x) * 4..(y * w + x) * 4 + 4].copy_from_slice(&[255, 255, 255, 255]); } }
    let mut shape = Some(Shape { w, h, hx: 0, hy: 0, rgba });
    let mid = crate::system::synthetic_display().rect.mid();
    Box::new(move || Look { shown: true, x: mid.0, y: mid.1, shape: shape.take() })
}

/// Looks and tells until dropped. A new one starts afresh: the viewer may be a new one too, and know no shape yet.
pub struct PointerWatch { stop: Option<mpsc::Sender<()>>, thread: Option<std::thread::JoinHandle<()>> }

impl PointerWatch {
    pub fn start(mut looker: Looker, shown: Arc<Mutex<Option<Shown>>>, dragged: Dragged, sink: Arc<dyn Sink>) -> Self {
        let (stop, stopped) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new().name("roost-pointer".into()).spawn(move || {
            let mut teller = Teller::default();
            loop {
                let bounds = shown.lock().unwrap().as_ref().map(|s| s.bounds_in(&dragged));
                if let Some(b) = bounds { for e in teller.news(looker(), b) { sink.event(e); } }
                if !matches!(stopped.recv_timeout(EVERY), Err(mpsc::RecvTimeoutError::Timeout)) { return; }
            }
        }).ok();
        Self { stop: Some(stop), thread }
    }
}

impl Drop for PointerWatch {
    /// Nothing more is told once it is gone.
    fn drop(&mut self) {
        self.stop = None;
        if let Some(t) = self.thread.take() { let _ = t.join(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(v: u8) -> Option<Shape> { Some(Shape { w: 2, h: 1, hx: 1, hy: 0, rgba: vec![v; 8] }) }

    #[test]
    fn tells_each_picture_once_and_only_what_changed() {
        let mut t = Teller::default();
        let b = Rect::new(100.0, 0.0, 400.0, 200.0);
        let look = |shown, x, shape| Look { shown, x, y: 50.0, shape };
        let first = t.news(look(true, 200.0, shape(1)), b);
        assert_eq!(first.len(), 2);
        assert_eq!((&first[0]["n"], &first[0]["w"], &first[0]["hx"], &first[0]["sw"]), (&json!(1), &json!(2), &json!(1), &json!(400.0)));
        assert!(first[0]["png"].as_str().unwrap().starts_with("iVBOR"));
        assert_eq!(first[1], json!({"e": "pointer-at", "x": 0.25, "y": 0.25}));
        assert!(t.news(look(true, 200.0, None), b).is_empty(), "nothing new");
        assert_eq!(t.news(look(true, 300.0, None), b), vec![json!({"e": "pointer-at", "x": 0.5, "y": 0.25})]);
        let other = t.news(look(true, 300.0, shape(9)), b);
        assert!(other.len() == 1 && other[0]["n"] == 2 && other[0]["png"].is_string());
        let back = t.news(look(true, 300.0, shape(1)), b);
        assert!(back.len() == 1 && back[0]["n"] == 1 && back[0].get("png").is_none(), "known by its number");
        assert_eq!(t.news(look(false, 300.0, None), b), vec![json!({"e": "pointer-shape", "n": 0})]);
        assert_eq!(t.news(look(true, 300.0, None), b)[0]["n"], 1, "shown again");
    }

    #[test]
    fn a_pointer_drawn_on_black_and_on_white_becomes_a_picture() {
        // Nothing, solid red (BGR 0 0 255), a half-dark shadow, and one that turns round what is under it.
        let both = [[0, 0, 0, 0, 255, 255, 255, 0], [0, 0, 255, 0, 0, 0, 255, 0], [0, 0, 0, 0, 128, 128, 128, 0], [255, 255, 255, 0, 0, 0, 0, 0]].concat();
        assert_eq!(see_through(&both, 4, 1), [[0, 0, 0, 0], [255, 0, 0, 255], [0, 0, 0, 127], [0, 0, 0, 255]].concat());
        // Next to one that turns, a white edge, so it shows on black too.
        let both = [[0, 0, 0, 0, 255, 255, 255, 0], [255, 255, 255, 0, 0, 0, 0, 0]].concat();
        assert_eq!(see_through(&both, 2, 1), [[255u8; 4], [0, 0, 0, 255]].concat());
    }
}
