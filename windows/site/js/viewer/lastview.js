// What this browser told the computer last time about its screen and its link, for the next sign-in to start with.
//
// The computer waits for the viewer to say how big the picture is on its screen ('view') before starting the
// picture, so that the first frame is already the right size. That message used to leave only once the viewer was on
// screen: a round trip and ~120 ms after the sign-in completed (tests/e2e/latency.bench.mjs, December 2026). With the
// same window as last time, the size is known before then, and rides on the message that completes the sign-in.

import { QUALITY } from '../shared/proto.js';

export const LINK_HINT_MS = 12 * 3600 * 1000; // a link remembered from longer ago than this says little about today's

// This window, as far as the size of the picture in it goes.
export function viewGeometry(prefs) {
  return `${innerWidth}x${innerHeight}@${globalThis.devicePixelRatio || 1}/${prefs.get('shape') ?? 'fit'}`;
}

// The first 'view' of a session, to the computer named `name`.
export function rememberView(prefs, name, edge) {
  if (name && Number.isFinite(edge)) prefs.set('lastView', { name, geo: viewGeometry(prefs), edge });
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
export function signInView(prefs, name, via) {
  const q = prefs.get('quality');
  return { ...earlyView(prefs, name, via), ...(q in QUALITY ? { quality: q === 'fast' ? 'smooth' : q } : {}) };
}

// {edge, kbps?} for a sign-in message to the computer named `name`, or null when this window isn't the one it was.
export function earlyView(prefs, name, via) {
  const v = prefs.get('lastView');
  if (!name || !v || v.name !== name || v.geo !== viewGeometry(prefs)) return null;
  const kbps = linkHint(prefs, via);
  return { edge: v.edge, ...(kbps ? { kbps } : {}) };
}
