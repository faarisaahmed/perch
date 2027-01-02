// Small viewer preferences remembered in this browser: picture quality, "Ctrl acts as ⌘", the last backup Mac name,
// the volume. Nothing here is secret. Missing or blocked storage just means the defaults every time.
// A few depend on the Mac (PER_MAC): each Mac remembers its own, and a Mac with none yet starts from the last choice.
import { safeStorage } from './macs.js';
import { QUALITY, DEFAULT_QUALITY } from '../shared/proto.js';

const pair = a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite); // two numbers (lastView)
export const PREFS_KEY = 'perch.prefs.v1';

// Remembered for each Mac: its picture quality and shape, and how far the mouse and scrolling go on it.
export const PER_MAC = ['quality', 'shape', 'shapeWide', 'mouseSpeed', 'scrollSpeed'];
const MAX_MACS = 30; // the Macs whose own choices are kept (the least recently changed go first)

// How far a captured mouse and scrolling go on the Mac, smallest and largest (1 = as on this screen).
export const MOUSE_SPEED = [0.2, 2], SCROLL_SPEED = [0.25, 3];

export function defaultPrefs({ apple = false } = {}) {
  return {
    quality: DEFAULT_QUALITY, swapCtrlCmd: !apple, backupName: '', volume: 1, muted: false, stats: false,
    // The relay the Mac named at the last backup sign-in, {name, relay}: where to find that Mac first next time.
    backupRelay: null,
    // What this device's link carried last time, {kbps, via, at} (viewer.js _rememberLink): where the picture starts.
    linkRoom: null,
    lastView: null,
    // When this browser's network last looked blocked to direct connections (ms since 1970), or 0 (connection.js).
    netBlocked: 0,
    // When a direct attempt from this browser last heard nothing back (ms since 1970), or 0 (connection.js deadBefore).
    directDead: 0,
    captureOnClick: false, hideCursor: false,
    updateNoted: '', // the newer Perch for the Mac last offered over the picture ("1.2.3", "1.2.3 restart"): once each
    kbdNoted: false, // the phone's keyboard button has been pointed out, or used: not pointed out again
    escToMac: true, // the Esc that lets go of a captured mouse goes on to the Mac too
    autoReconnect: true, // a session whose connection dropped connects again by itself
    // The toolbar: which edge it sits on, where along that edge (0..1), and whether it hides itself when not in use
    // (otherwise it stays put and the Mac's picture makes room for it).
    tbEdge: 'top', tbPos: 0.5, tbAutoHide: null, // null: hide on touch screens only
    // Shrunk to just its bird, and where along the edge the bird sits then.
    tbMini: false, tbBirdPos: 0.5,
    // On a phone: the bird button's side ('right' or 'left', or 'bar' for the bar instead) and height (0 top, 1 bottom).
    dock: 'right', dockY: 1,
    // Settings > Controls (viewer/bindings.js): what gestures and a mouse's extra buttons do ({id: binding}, only
    // those changed), Perch's own shortcuts ([{combo, to}], null: the usual ones), the phone sheet's buttons (null:
    // the usual ones) and the toolbar buttons taken off the bar. Each is cleaned where it's used.
    gestures: {}, mouseButtons: {}, hotkeys: null, tiles: null, barHide: [],
    keysBar: null, customKeys: [],
    // Game controls (viewer/gamepad.js): the layouts made, the one chosen, whether it's on screen, and the bird's
    // height while it is (out of the controls' way: the top). The shortcut ring's actions (null: the usual ones).
    pads: [], pad: '', padOn: false, padDockY: 0, ring: null,
    // The kinds of device ('phone', 'touch', 'computer') the first-run cards were shown for (they come up while there are
    // none), and the one-time tips seen (viewer/help.js).
    introSeen: [], tipsSeen: [],
    // Swiping sideways, as on a Mac: two fingers on a touchpad scroll; three on a touch screen switch desktops.
    padSwipe: 'off', swipe: 'spaces',
    clipSync: true, // what's copied on the Mac lands on this device's clipboard by itself
    shape: 'fit', // the picture on this screen: 'fit' (whole, bars where the shapes differ), 'fill' or 'stretch'
    // The same on a phone held sideways, which is so much wider than a Mac's screen that a whole picture leaves almost half
    // of the phone empty. null: it fills the phone, unless something other than 'fit' is chosen for every way of holding it.
    shapeWide: null,
    mouseSpeed: 1, // a captured mouse: how far it moves the Mac's pointer (0.2 to 2, 1 = as on this screen)
    scrollSpeed: 1, // how far scrolling goes on the Mac (0.25 to 3, 1 = as on this screen)
    keyRemap: {}, // keys on this keyboard that press others on the Mac: {code: code}, '' = the key does nothing
  };
}

const bool = v => (typeof v === 'boolean' ? v : undefined);
const range = (lo, hi) => v => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined);
// What a saved value may be: each check gives the value to use, or undefined for "keep the default".
const CHECKS = {
  quality: v => (typeof v === 'string' && v in QUALITY ? v : undefined),
  swapCtrlCmd: bool,
  backupName: v => (typeof v === 'string' ? v.slice(0, 40) : undefined),
  lastView: v => (v && typeof v.name === 'string' && typeof v.geo === 'string' && Number.isFinite(v.edge) ? { name: v.name.slice(0, 64), geo: v.geo.slice(0, 64), edge: v.edge, ...(pair(v.pic) && pair(v.less) ? { pic: v.pic, less: v.less } : {}) } : undefined),
  linkRoom: v => (v && Number.isFinite(v.kbps) && v.kbps > 0 && typeof v.via === 'string' && Number.isFinite(v.at) ? { kbps: v.kbps, via: v.via, at: v.at } : undefined),
  netBlocked: v => (Number.isFinite(v) && v >= 0 ? v : undefined),
  directDead: v => (Number.isFinite(v) && v >= 0 ? v : undefined),
  backupRelay: v => (v && typeof v === 'object' && typeof v.name === 'string' && typeof v.relay === 'string' ? { name: v.name.slice(0, 40), relay: v.relay.slice(0, 200) } : undefined),
  volume: range(0, 1),
  muted: bool, stats: bool, captureOnClick: bool, escToMac: bool, autoReconnect: bool, hideCursor: bool, tbAutoHide: bool,
  clipSync: bool, tbHideNoted: bool, kbdNoted: bool,
  updateNoted: v => (typeof v === 'string' ? v.slice(0, 48) : undefined),
  tbEdge: v => (['top', 'bottom', 'left', 'right'].includes(v) ? v : undefined),
  tbPos: range(0, 1),
  tbMini: bool,
  tbBirdPos: range(0, 1),
  dock: v => (['right', 'left', 'bar'].includes(v) ? v : undefined),
  dockY: range(0, 1),
  gestures: v => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined),
  mouseButtons: v => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined),
  hotkeys: v => (Array.isArray(v) ? v.slice(0, 40) : undefined),
  tiles: v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 40) : undefined),
  barHide: v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 40) : undefined),
  keysBar: v => (Array.isArray(v) ? v.slice(0, 80) : undefined),
  pads: v => (Array.isArray(v) ? v.slice(0, 30) : undefined), // cleaned where they're used (cleanLayouts)
  pad: v => (typeof v === 'string' ? v.slice(0, 32) : undefined),
  padOn: bool,
  padDockY: range(0, 1),
  ring: v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 20) : undefined),
  introSeen: v => (Array.isArray(v) ? v.filter(x => ['phone', 'touch', 'computer'].includes(x)) : undefined),
  tipsSeen: v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 20) : undefined),
  customKeys: v => (Array.isArray(v) ? v.slice(0, 40) : undefined),
  swipe: v => (typeof v === 'string' ? v : undefined),
  padSwipe: v => (typeof v === 'string' ? v : undefined),
  shape: v => (['fit', 'fill', 'stretch'].includes(v) ? v : undefined),
  shapeWide: v => (['fit', 'fill', 'stretch'].includes(v) ? v : undefined),
  mouseSpeed: range(...MOUSE_SPEED),
  scrollSpeed: range(...SCROLL_SPEED),
  keyRemap: v => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined), // cleaned where it's used (cleanRemap)
};

// Kept for this visit only, never saved: sound switched off stayed off on every visit after, without a word, and to
// the person it looked as if sound had stopped working (December 2026). Each visit starts with sound on.
export const VISIT_ONLY = ['muted'];

// Shown once, whichever tab it was in. A tab opened before that knows nothing of it, and wrote its own list over the saved one
// with the next thing it remembered (a running session does by itself): the first-run cards came back (January 2027). So
// these are read again each time, and only ever added to.
const ONCE = ['introSeen', 'tipsSeen'];

// A phone held sideways. (Wider than any phone held upright, so that one whose keyboard takes half of the screen isn't taken
// for it; a tablet is wider still.)
const SIDEWAYS = '(pointer: coarse) and (orientation: landscape) and (min-width: 560px) and (max-width: 1000px) and (max-height: 500px)';
export const sideways = () => !!globalThis.matchMedia?.(SIDEWAYS).matches;

// Whether what is saved here is gone by the next visit: storage that can't be used, or a page with no address of its own around this
// one (a blob: tab made by a launcher that is a local file), for which the browser makes up new, empty storage each time.
export function forgets(storage, above = globalThis.location?.ancestorOrigins) {
  return !!storage?.memoryOnly || (above?.length > 0 && above[above.length - 1] === 'null');
}

export class Prefs {
  constructor({ storage = safeStorage(), apple = false } = {}) {
    this.storage = storage;
    this.values = defaultPrefs({ apple });
    // Only what the person chose is saved, so a default (like the Ctrl/⌘ swap, which depends on the keyboard) is
    // worked out afresh each time rather than frozen by an unrelated change such as the quality.
    this.chosen = {};
    this.mac = null;
    try {
      const saved = JSON.parse(storage.getItem(PREFS_KEY) || '{}');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        this.chosen = { ...saved };
        for (const [k, check] of Object.entries(CHECKS)) {
          const v = k in saved ? check(saved[k]) : undefined;
          if (v !== undefined) this.values[k] = v;
        }
      }
    } catch { /* keep the defaults */ }
    for (const k of VISIT_ONLY) { delete this.chosen[k]; this.values[k] = defaultPrefs({ apple })[k]; }
    // The Mac-dependent ones before any Mac is chosen: what a Mac with no choices of its own starts from.
    this.base = Object.fromEntries(PER_MAC.map(k => [k, this.values[k]]));
  }

  get(k) { return ONCE.includes(k) ? this._once(k) : this.values[k]; }

  // What this tab has seen, and what any other has.
  _once(k) {
    let saved;
    try { saved = JSON.parse(this.storage.getItem(PREFS_KEY) || '{}')?.[k]; } catch { /* this tab's, then */ }
    return [...new Set([...(CHECKS[k](saved) ?? []), ...this.values[k]])];
  }

  // The picture's shape the way this screen is held now, and choosing it for that way.
  shapeNow() { return !sideways() ? this.values.shape : this.values.shapeWide ?? (this.values.shape === 'fit' ? 'fill' : this.values.shape); }
  setShapeNow(v) { this.set(sideways() ? 'shapeWide' : 'shape', v); }

  // What is written to storage: everything chosen but VISIT_ONLY.
  _saved() {
    const out = { ...this.chosen };
    for (const k of VISIT_ONLY) delete out[k];
    for (const k of ONCE) { const seen = this._once(k); if (seen.length) out[k] = seen; }
    return out;
  }

  set(k, v) {
    this.values[k] = v;
    this.chosen[k] = v;
    if (PER_MAC.includes(k)) {
      this.base[k] = v;
      if (this.mac) {
        const macs = this._macs();
        macs[this.mac] = { ...macs[this.mac], [k]: v, at: Date.now() };
        const old = Object.keys(macs).sort((a, b) => (macs[b].at || 0) - (macs[a].at || 0)).slice(MAX_MACS);
        for (const id of old) delete macs[id];
      }
    }
    try { this.storage.setItem(PREFS_KEY, JSON.stringify(this._saved())); } catch { /* not remembered, that's all */ }
  }

  // The Mac this viewer is on (an id that stays the same for it), or null: its own choices come in for PER_MAC.
  useMac(id) {
    this.mac = id ? String(id) : null;
    const own = (this.mac && this._macs()[this.mac]) || {};
    for (const k of PER_MAC) {
      const v = k in own ? CHECKS[k](own[k]) : undefined;
      this.values[k] = v !== undefined ? v : this.base[k];
    }
  }

  _macs() {
    const m = this.chosen.macs;
    if (!m || typeof m !== 'object' || Array.isArray(m)) this.chosen.macs = {};
    return this.chosen.macs;
  }
}
