// What each touch gesture, mouse button and keyboard shortcut of the viewer's own does, and what they can be set to
// (Settings > Controls). Pure functions only (tested in Node); viewer/viewer.js runs what a binding names, and
// viewer/controls-editor.js shows them.
//
// A binding is a string naming what happens:
//   'none'                 nothing
//   'click:left|right|middle|double'   a click, where the finger is (or, in touchpad mode, where the pointer is)
//   'view:reset'           back to the whole screen (after zooming in)
//   'swipe:next|prev'      what the swipe setting says (switch desktops, apps, windows or tabs)
//   'act:<id>'             something Perch does (viewer/actions.js: the keys bar, sound, Settings, …)
//   'mac:<id>'             a shortcut on the Mac (viewer/shortcuts.js CATALOG: Mission Control, ⌘W, …)
import { ACTIONS } from './actions.js';
import { CATALOG } from './shortcuts.js';

// The gestures that can be changed. Tapping, dragging, scrolling with two fingers and pinching stay as they are:
// they're how anything gets done on a touch screen.
export const GESTURES = [
  { id: 'longPress', label: 'Long press', def: 'click:right' },
  { id: 'twoTap', label: 'Two-finger tap', def: 'none' },
  { id: 'twoDoubleTap', label: 'Two-finger double tap', def: 'view:reset' },
  { id: 'threeTap', label: 'Three-finger tap', def: 'none' },
  { id: 'swipeLeft', label: 'Three fingers to the left', def: 'swipe:next' },
  { id: 'swipeRight', label: 'Three fingers to the right', def: 'swipe:prev' },
  { id: 'swipeUp', label: 'Three fingers up', def: 'mac:missionControl' },
  { id: 'swipeDown', label: 'Three fingers down', def: 'mac:appWindows' },
];

// A mouse's extra buttons. (Left and right stay left and right.)
export const MOUSE_BUTTONS = [
  { id: 'middle', button: 1, label: 'Middle button (pressing the wheel)', def: 'click:middle' },
  { id: 'back', button: 3, label: 'Back button (at the side)', def: 'mac:back' },
  { id: 'forward', button: 4, label: 'Forward button (at the side)', def: 'mac:forward' },
];

// The viewer's own keyboard shortcuts, until changed: Ctrl+Alt+Shift+T reaches the toolbar, …+S the search, …+/ (?)
// the gestures and shortcuts.
export const HOTKEY_DEFAULTS = [
  { combo: 'Ctrl+Alt+Shift+KeyT', to: 'act:toolbar' },
  { combo: 'Ctrl+Alt+Shift+KeyS', to: 'act:search' },
  { combo: 'Ctrl+Alt+Shift+Slash', to: 'act:help' },
];
export const MAX_HOTKEYS = 24;

// Perch's own things a binding can do, by actions.js id, plus two only a shortcut needs.
const OWN = ['settings', 'search', 'help', 'keys', 'keyboard', 'sound', 'smooth', 'balanced', 'sharp', 'fullscreen', 'capture', 'stats',
  'displays', 'refresh', 'paste', 'copy', 'mic', 'forceQuit', 'disconnect'];
const EXTRA = { toolbar: 'Show the toolbar and go to it' };
const MAC_GROUPS = ['Switching', 'Editing', 'Browser', 'System', 'Mac controls'];

const ACTION_BY_ID = new Map(ACTIONS.map(a => [a.id, a]));
const MAC_BY_ID = new Map(CATALOG.filter(s => MAC_GROUPS.includes(s.group)).map(s => [s.id, s]));

// What a binding can be set to, in groups for a <select>. kind: 'gesture', 'mouse' or 'hotkey' (a shortcut can't
// click: there's no "where").
export function choices(kind) {
  const groups = [{ label: '', items: [['none', 'Nothing']] }];
  if (kind !== 'hotkey') {
    groups.push({ label: 'Click', items: [['click:left', 'Click'], ['click:right', 'Right click'], ['click:middle', 'Middle click'], ['click:double', 'Double click']] });
  }
  const own = [['view:reset', 'Zoom back out to the whole screen']];
  if (kind === 'hotkey') own.unshift(['act:toolbar', EXTRA.toolbar]);
  for (const id of OWN) {
    const a = ACTION_BY_ID.get(id);
    if (a && !(kind === 'gesture' && (id === 'keyboard' || id === 'capture'))) own.push([`act:${id}`, a.label]);
  }
  groups.push({ label: 'Perch', items: own });
  if (kind === 'gesture') groups.push({ label: 'Swipe setting', items: [['swipe:next', 'Next (as the swipe setting says)'], ['swipe:prev', 'Previous (as the swipe setting says)']] });
  for (const g of MAC_GROUPS) {
    const items = CATALOG.filter(s => s.group === g).map(s => [`mac:${s.id}`, s.title]);
    if (items.length) groups.push({ label: g === 'Mac controls' ? 'Mac controls' : `On the Mac: ${g.toLowerCase()}`, items });
  }
  return groups;
}

// A binding's name in plain words ("Right click", "Mission Control (⌃↑)").
export function describe(to) {
  if (!to || to === 'none') return 'Nothing';
  for (const g of [...choices('gesture'), ...choices('hotkey')]) for (const [v, label] of g.items) if (v === to) return label;
  return 'Nothing';
}

// Is this a binding we know? Anything else (an old or hand-edited value) counts as unset.
export function isBinding(to) {
  if (typeof to !== 'string') return false;
  if (to === 'none' || to === 'view:reset' || to === 'swipe:next' || to === 'swipe:prev') return true;
  const [kind, id] = to.split(':');
  if (kind === 'click') return ['left', 'right', 'middle', 'double'].includes(id);
  if (kind === 'act') return OWN.includes(id) || id in EXTRA;
  if (kind === 'mac') return MAC_BY_ID.has(id);
  return false;
}

// What a gesture or mouse button does now: what was chosen, or its default.
export function bindingOf(list, chosen, id) {
  const v = chosen?.[id];
  if (isBinding(v)) return v;
  return list.find(x => x.id === id)?.def ?? 'none';
}

// The saved choices, cleaned: only known ids with known bindings, and only those that differ from the default.
export function cleanBindings(list, v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out = {};
  for (const x of list) if (isBinding(v[x.id]) && v[x.id] !== x.def) out[x.id] = v[x.id];
  return out;
}

// Other gestures (or buttons) that do the same thing, so the editor can say so: "Also: Long press".
export function sameAs(list, chosen, id) {
  const to = bindingOf(list, chosen, id);
  if (to === 'none') return [];
  return list.filter(x => x.id !== id && bindingOf(list, chosen, x.id) === to).map(x => x.id);
}

// A click binding as the touch actions that make it, at x, y (page pixels): a double click is two clicks.
export function clicksFor(to, x, y) {
  const b = { left: 0, right: 2, middle: 1, double: 0 }[to.slice(6)] ?? 0;
  if (to === 'click:double') return [{ a: 'click', b, n: 1, x, y }, { a: 'click', b, n: 2, x, y }];
  return [{ a: 'click', b, n: 1, x, y }];
}

// --- keyboard shortcuts ---

const MODS = [['ctrlKey', 'Ctrl'], ['altKey', 'Alt'], ['shiftKey', 'Shift'], ['metaKey', 'Meta']];
const MOD_KEYS = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);

// A key press as a combo string ("Ctrl+Alt+Shift+KeyT"), or null for a modifier on its own.
export function comboOf(e) {
  if (!e?.code || MOD_KEYS.has(e.code)) return null;
  return [...MODS.filter(([k]) => e[k]).map(([, name]) => name), e.code].join('+');
}

// A combo as this keyboard writes it: ⌃⌥⇧⌘T on a Mac or iPad, Ctrl+Alt+Shift+T elsewhere.
export function comboLabel(combo, { apple = false } = {}) {
  const parts = String(combo).split('+');
  const code = parts.pop();
  const key = code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '')
    .replace('Backquote', '`').replace('Comma', ',').replace('Period', '.').replace('Slash', '/').replace('Semicolon', ';')
    .replace('BracketLeft', '[').replace('BracketRight', ']').replace('Minus', '-').replace('Equal', '=').replace('Quote', "'");
  const sym = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  const word = { Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: apple ? 'Cmd' : 'Win' };
  return apple ? `${parts.map(p => sym[p]).join('')}${key}` : [...parts.map(p => word[p]), key].join('+');
}

// Why a combo can't be a shortcut of the viewer's own, or null if it can. One with no Ctrl, Alt or Cmd would take
// over ordinary typing.
export function comboProblem(combo) {
  if (!combo) return 'Press a key together with Ctrl, Alt or Cmd.';
  const parts = combo.split('+');
  if (!parts.some(p => p === 'Ctrl' || p === 'Alt' || p === 'Meta')) return 'Press a key together with Ctrl, Alt or Cmd, so typing still works.';
  return null;
}

// A heads-up for a combo that works but takes something from the Mac: with only one of Ctrl, Alt or Cmd it's
// likely one of the Mac's own shortcuts too (⌘C, ⌃A…), and it won't reach the Mac any more.
export function comboWarning(combo) {
  const parts = combo.split('+');
  const mods = parts.filter(p => p === 'Ctrl' || p === 'Alt' || p === 'Meta').length;
  return mods < 2 ? 'This shortcut no longer reaches the Mac while Perch has it.' : null;
}

// The saved shortcuts, cleaned: [{combo, to}], each combo once, no clicks, at most MAX_HOTKEYS.
export function cleanHotkeys(v) {
  if (!Array.isArray(v)) return null;
  const seen = new Set(), out = [];
  for (const h of v) {
    if (!h || typeof h.combo !== 'string' || comboProblem(h.combo) || seen.has(h.combo)) continue;
    if (!isBinding(h.to) || h.to.startsWith('click:')) continue;
    seen.add(h.combo);
    out.push({ combo: h.combo, to: h.to });
    if (out.length >= MAX_HOTKEYS) break;
  }
  return out;
}

export const hotkeysOf = v => cleanHotkeys(v) ?? HOTKEY_DEFAULTS.map(h => ({ ...h }));

// --- moving a setup to another device ---

// The controls that travel together (Settings > Controls > Share).
export const SHARED = ['gestures', 'mouseButtons', 'hotkeys', 'tiles', 'barHide', 'keysBar', 'customKeys', 'keyRemap', 'swapCtrlCmd', 'swipe', 'padSwipe', 'ring', 'pads'];
const PREFIX = 'perch-controls-1:';

const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

// A setup as text to copy: what was chosen for each shared control (nothing for one left as it was).
export function exportCode(values) {
  const out = {};
  for (const k of SHARED) if (values[k] !== undefined && values[k] !== null) out[k] = values[k];
  return PREFIX + b64(JSON.stringify(out));
}

// The controls in a copied setup, or null when the text isn't one. (Each value is still cleaned where it's used.)
export function importCode(text) {
  const s = String(text ?? '').trim();
  const at = s.indexOf(PREFIX);
  if (at < 0) return null;
  try {
    const v = JSON.parse(unb64(s.slice(at + PREFIX.length).split(/\s/)[0]));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out = {};
    for (const k of SHARED) if (k in v) out[k] = v[k];
    return out;
  } catch {
    return null;
  }
}
