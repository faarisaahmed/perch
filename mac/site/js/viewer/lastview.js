// What this browser told the computer last time about its screen and its link, for the next sign-in to start with.
//
// The computer waits for the viewer to say how big the picture is on its screen ('view') before starting the
// picture, so that the first frame is already the right size. That message used to leave only once the viewer was on
// screen: a round trip and ~120 ms after the sign-in completed (tests/e2e/latency.bench.mjs, December 2026). With the
// same window as last time, the size is known before then, and rides on the message that completes the sign-in.

import { QUALITY, EDGE_LADDER } from '../shared/proto.js';
import { shownScale } from './coords.js';
import { touchpadOn } from './touchpad.js';

export const LINK_HINT_MS = 12 * 3600 * 1000; // a link remembered from longer ago than this says little about today's

// How the picture fits this window (Perch has a choice of its own for a phone held sideways).
const shapeOf = prefs => prefs.shapeNow?.() ?? prefs.get('shape') ?? 'fit';

// This window, as far as the size of the picture in it goes.
export function viewGeometry(prefs) {
  return `${innerWidth}x${innerHeight}@${globalThis.devicePixelRatio || 1}/${shapeOf(prefs)}`;
}

// The first 'view' of a session, to the computer named `name`: with the computer's picture (`pic`: [width, height]) and the
// room it had on the page (`room`), for a window of another size (sizedAnew).
export function rememberView(prefs, name, edge, pic = null, room = null) {
  if (!name || !Number.isFinite(edge)) return;
  prefs.set('lastView', { name, geo: viewGeometry(prefs), edge, ...(pic && room ? { pic, less: [innerWidth - room[0], innerHeight - room[1]] } : {}) });
}

// The same picture in this window: a phone turned round, its browser's bar gone, a window made larger. Null where that can't be
// told: nothing remembered to go by, too near where the computer picks another size (a wrong one is made twice), or a height
// that may be the on-screen keyboard's doing.
function sizedAnew(prefs, v) {
  if (!Array.isArray(v.pic) || !Array.isArray(v.less)) return null;
  const [pw, ph] = v.pic, w = innerWidth - v.less[0], h = innerHeight - v.less[1];
  if (!(pw > 0 && ph > 0 && w > 0 && h > 0)) return null;
  const at = high => Math.max(pw, ph) * Math.max(...shownScale(w, high, pw, ph, shapeOf(prefs))) * (globalThis.devicePixelRatio || 1);
  const edge = at(h), step = px => EDGE_LADDER.find(e => e >= px) ?? EDGE_LADDER.at(-1);
  if (step(edge * 0.96) !== step(edge * 1.04)) return null;
  const typing = /^(input|textarea)$/i.test(globalThis.document?.activeElement?.tagName ?? '') && globalThis.matchMedia?.('(pointer: coarse)').matches;
  if (typing && step(at(h * 2)) !== step(edge)) return null;
  return Math.round(edge);
}

// The rate to start no higher than, or null: only what was learned the same way ('webrtc' or 'relay') lately.
export function linkHint(prefs, via) {
  const r = prefs.get('linkRoom');
  if (!r || r.via !== via || !(Date.now() - r.at < LINK_HINT_MS)) return null;
  return r.kbps;
}

// What a sign-in message to the computer named `name` says: the size and link as last time, if known (earlyView), and
// the quality chosen in this browser. Said only after the sign-in, a quality other than the computer's own had the first
// picture made twice, the first time often in the wrong size (host.log, December 2026: a Chromebook on Smooth).
// `ownPointer` (touchFirst, for a computer that can leave its pointer out of the picture): whether this page draws the pointer
// itself (viewer.js _drawsPointer). Said only after the sign-in, the capture was started, stopped and started again at every
// sign-in from a phone, and the picture stood still for 0.12 s (host.log, 26 December 2026).
export function signInView(prefs, name, via, ownPointer = null) {
  const q = prefs.get('quality'), early = earlyView(prefs, name, via);
  const own = !!early && !!ownPointer && touchpadOn({ pref: prefs.get('touchpad'), touchFirst: ownPointer.touchFirst });
  return { ...early, ...(own ? { pointer: false } : {}), ...(q in QUALITY ? { quality: q === 'fast' ? 'smooth' : q } : {}) };
}

// Whether this page does anything when it hears that a click left the computer waiting for typing (viewer.js _textFocus): a
// touch screen's keyboard comes up by itself, but on an iPhone or iPad only ever at a tap, so there a hint is all, and only
// until the button is known. For the computer the question has a price (host controller.mjs focusWanted).
export const wantsFocusTold = (touchFirst, known, nav = navigator) => !!touchFirst && !(known && onlyAtATap(nav));
export const onlyAtATap = (nav = navigator) => /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
export const knowsKeyboard = prefs => !!(prefs.get('kbdNoted') || prefs.get('lastView'));

// {edge, kbps?} for a sign-in message to the computer named `name`, or null when this window isn't the one it was
// and what it would be in this one can't be told (sizedAnew).
export function earlyView(prefs, name, via) {
  const v = prefs.get('lastView');
  if (!name || !v || v.name !== name) return null;
  const edge = v.geo === viewGeometry(prefs) ? v.edge : sizedAnew(prefs, v);
  if (!edge) return null;
  const kbps = linkHint(prefs, via);
  return { edge, ...(kbps ? { kbps } : {}) };
}
