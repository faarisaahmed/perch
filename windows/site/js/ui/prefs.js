// Small viewer preferences remembered in this browser: picture quality, "⌘ is Ctrl", the last backup PC name, the
// volume, where the Dock sits, the Key deck. Nothing here is secret. Missing or blocked storage just means the
// defaults every time.
import { safeStorage } from './macs.js';
import { QUALITY, DEFAULT_QUALITY } from '../shared/proto.js';
import { isAnchor } from '../viewer/dock.js';

const pair = a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite); // two numbers (lastView)
export const PREFS_KEY = 'roost.prefs.v1';
const IDLE = ['stay', 'orb', 'hide'];

export function defaultPrefs({ apple = false } = {}) {
  return {
    // "⌘ is Ctrl": an Apple keyboard's ⌘ goes to the PC as Ctrl (so ⌘C copies there), and Control as the Windows key.
    quality: DEFAULT_QUALITY, swapCtrlCmd: apple, backupName: '', volume: 1, muted: false, stats: false,
    // The relay the PC named at the last backup sign-in, {name, relay}: where to find that PC first next time.
    backupRelay: null,
    // What this device's link carried last time, {kbps, via, at} (viewer.js _rememberLink): where the picture starts.
    linkRoom: null,
    lastView: null,
    // When this browser's network last looked blocked to direct connections (ms since 1970), or 0 (connection.js).
    netBlocked: 0,
    // When a direct attempt from this browser last heard nothing back (ms since 1970), or 0 (connection.js deadBefore).
    directDead: 0,
    captureOnClick: false, hideCursor: false,
    touchpad: null, // as chosen; until then on for a phone (viewer/touchpad.js)
    touchNoted: false, // that it is on has been said once
    updateNoted: '', // the newer Roost for the PC last offered over the picture ("1.2.3", "1.2.3 restart"): once each
    kbdNoted: false, // the phone's keyboard button has been pointed out, or used: not pointed out again
    autoReconnect: true, // a session whose connection dropped connects again by itself
    // The Dock: where it sits (one of dock.js ANCHORS), what it does when not in use ('stay', 'orb' or 'hide'), whether
    // the picture keeps clear of it, and whether it was shrunk to the orb by hand. null: the device decides (a mouse:
    // at the top, staying, picture clear of it; a touch screen: at the bottom, shrinking to the orb).
    dockAt: null, dockIdle: null, dockRoom: null, dockOrb: false, dockNoted: false,
    keysBar: null, customKeys: [], swipe: 'apps',
    clipSync: true, // what's copied on the PC lands on this device's clipboard by itself
    shape: 'fit', // the picture on this screen: 'fit' (whole, bars where the shapes differ), 'fill' or 'stretch'
    // The same on a phone held sideways, which is so much wider than a PC's screen that a whole picture leaves a good part
    // of the phone empty. null: it fills the phone, unless something other than 'fit' is chosen for every way of holding it.
    shapeWide: null,
    mouseSpeed: 1, // a captured mouse: how far it moves the PC's pointer (0.2 to 2, 1 = as on this screen)
  };
}

// Kept for this visit only, never saved: sound switched off stayed off on every visit after, without a word, and to
// the person it looked as if sound had stopped working (December 2026). Each visit starts with sound on.
export const VISIT_ONLY = ['muted'];

// A phone held sideways. (Wider than any phone held upright, so that one whose keyboard takes half of the screen isn't taken
// for it; a tablet is wider still.)
const SIDEWAYS = '(pointer: coarse) and (orientation: landscape) and (min-width: 560px) and (max-width: 1000px) and (max-height: 500px)';
export const sideways = () => !!globalThis.matchMedia?.(SIDEWAYS).matches;

export class Prefs {
  constructor({ storage = safeStorage(), apple = false } = {}) {
    this.storage = storage;
    this.values = defaultPrefs({ apple });
    // Only what the person chose is saved, so a default (like "⌘ is Ctrl", which depends on the keyboard) is worked out
    // afresh each time rather than frozen by an unrelated change such as the quality.
    this.chosen = {};
    try {
      const saved = JSON.parse(storage.getItem(PREFS_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        this.chosen = { ...saved };
        if (saved.quality in QUALITY) this.values.quality = saved.quality;
        if (typeof saved.backupName === 'string') this.values.backupName = saved.backupName.slice(0, 40);
        const lv = saved.lastView;
        if (lv && typeof lv.name === 'string' && typeof lv.geo === 'string' && Number.isFinite(lv.edge)) this.values.lastView = { name: lv.name.slice(0, 64), geo: lv.geo.slice(0, 64), edge: lv.edge, ...(pair(lv.pic) && pair(lv.less) ? { pic: lv.pic, less: lv.less } : {}) };
        const lr = saved.linkRoom;
        if (lr && Number.isFinite(lr.kbps) && lr.kbps > 0 && typeof lr.via === 'string' && Number.isFinite(lr.at)) this.values.linkRoom = { kbps: lr.kbps, via: lr.via, at: lr.at };
        if (Number.isFinite(saved.netBlocked) && saved.netBlocked >= 0) this.values.netBlocked = saved.netBlocked;
        if (Number.isFinite(saved.directDead) && saved.directDead >= 0) this.values.directDead = saved.directDead;
        const br = saved.backupRelay;
        if (br && typeof br.name === 'string' && typeof br.relay === 'string') this.values.backupRelay = { name: br.name.slice(0, 40), relay: br.relay.slice(0, 200) };
        if (typeof saved.updateNoted === 'string') this.values.updateNoted = saved.updateNoted.slice(0, 48);
        if (typeof saved.kbdNoted === 'boolean') this.values.kbdNoted = saved.kbdNoted;
        if (Number.isFinite(saved.volume)) this.values.volume = Math.min(1, Math.max(0, saved.volume));
        for (const k of ['swapCtrlCmd', 'muted', 'stats', 'captureOnClick', 'hideCursor', 'touchpad', 'touchNoted', 'clipSync', 'dockRoom',
          'dockOrb', 'dockNoted', 'autoReconnect']) if (typeof saved[k] === 'boolean') this.values[k] = saved[k];
        if (isAnchor(saved.dockAt)) this.values.dockAt = saved.dockAt;
        if (IDLE.includes(saved.dockIdle)) this.values.dockIdle = saved.dockIdle;
        if (Array.isArray(saved.keysBar)) this.values.keysBar = saved.keysBar.slice(0, 80);
        if (Array.isArray(saved.customKeys)) this.values.customKeys = saved.customKeys.slice(0, 40);
        if (typeof saved.swipe === 'string') this.values.swipe = saved.swipe;
        for (const k of ['shape', 'shapeWide']) if (['fit', 'fill', 'stretch'].includes(saved[k])) this.values[k] = saved[k];
        if (Number.isFinite(saved.mouseSpeed)) this.values.mouseSpeed = Math.min(2, Math.max(0.2, saved.mouseSpeed));
      }
    } catch { /* keep the defaults */ }
    for (const k of VISIT_ONLY) { delete this.chosen[k]; this.values[k] = defaultPrefs({ apple })[k]; }
  }
  get(k) { return this.values[k]; }

  // The picture's shape the way this screen is held now, and choosing it for that way.
  shapeNow() { return !sideways() ? this.values.shape : this.values.shapeWide ?? (this.values.shape === 'fit' ? 'fill' : this.values.shape); }
  setShapeNow(v) { this.set(sideways() ? 'shapeWide' : 'shape', v); }

  // What is written to storage: everything chosen but VISIT_ONLY.
  _saved() {
    const out = { ...this.chosen };
    for (const k of VISIT_ONLY) delete out[k];
    return out;
  }
  set(k, v) {
    this.values[k] = v;
    this.chosen[k] = v;
    try { this.storage.setItem(PREFS_KEY, JSON.stringify(this._saved())); } catch { /* not remembered, that's all */ }
  }
}
