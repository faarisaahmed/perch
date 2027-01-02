// Game controls: buttons, sticks, a D-pad and look pads laid over the picture, for playing games from a phone or tablet.
// Nothing about them is fixed: each person makes as many layouts as they like (one for each game), from a starting
// template or from nothing, moves and sizes every control, and says what each one presses. A layout can be copied as
// text and pasted on another device, or sent to a friend who plays the same game.
// Pure functions only (tested in Node); viewer/gamepad-ui.js draws the controls and runs them.
//
// A layout: {id, name, rest, look, alpha, controls}
//   rest   what a finger does on the picture where there is no control: 'touch' (what it always does) or 'look'
//          (drag to move the mouse, as a game's camera wants)
//   look   how far the mouse moves for a drag (0.2 to 4; 1 = the finger's own distance on this screen)
//   alpha  how see-through the controls are (0.15 to 1)
// A control: {id, kind, x, y, s, ...}: its centre (0..1 across and down the picture) and size (a fraction of the
// screen's shorter side). Each kind adds its own:
//   button  to: what it presses (a binding, below), label, toggle (a tap holds it down until the next tap)
//   stick   keys: the four keys [up, left, down, right] it holds as it leans, or mouse: true to move the mouse instead
//   dpad    keys, as a stick, but in four fixed directions (and the diagonals between)
//   look    a pad: dragging in it moves the mouse
// A binding is one of:
//   {k: code, m: modifiers}   a key (DOM code, US positions), with Shift/Ctrl/Alt/⌘ held around it (keys.js bits)
//   {b: 0 | 1 | 2}            a mouse button: left, middle, right
//   {w: 1 | -1}               the scroll wheel, one notch down or up
import { keyForCode, SHIFT, CTRL, ALT, META } from './keys.js';

export const MAX_LAYOUTS = 30, MAX_CONTROLS = 40, MAX_NAME = 40, MAX_LABEL = 12;
export const KINDS = ['button', 'stick', 'dpad', 'look'];
export const SIZE = [0.06, 0.6], LOOK = [0.2, 4], ALPHA = [0.15, 1];
// How far a stick must lean before it presses anything, as a part of its reach.
export const DEAD = 0.28, DPAD_DEAD = 0.18;

const clamp = (v, [lo, hi], def) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);
const CODE = /^[A-Za-z][A-Za-z0-9]{0,23}$/;

// --- what a button can press ---

// The keys and mouse buttons offered when choosing what a control presses, in groups.
export const KEY_GROUPS = [
  { label: 'Mouse', items: [{ b: 0 }, { b: 2 }, { b: 1 }, { w: -1 }, { w: 1 }] },
  { label: 'Keys', items: ['Space', 'Enter', 'Escape', 'Tab', 'Backspace', 'ShiftLeft', 'ControlLeft', 'AltLeft', 'MetaLeft', 'CapsLock'].map(k => ({ k })) },
  { label: 'Arrows', items: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].map(k => ({ k })) },
  { label: 'Letters', items: [...'QWERTYUIOPASDFGHJKLZXCVBNM'].map(c => ({ k: `Key${c}` })) },
  { label: 'Numbers', items: [...'1234567890'].map(c => ({ k: `Digit${c}` })) },
  { label: 'Function keys', items: Array.from({ length: 12 }, (_, i) => ({ k: `F${i + 1}` })) },
  { label: 'Symbols', items: ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backslash', 'Backquote'].map(k => ({ k })) },
];

// The usual sets of four keys for a stick or D-pad: [up, left, down, right].
export const KEY_SETS = {
  wasd: ['KeyW', 'KeyA', 'KeyS', 'KeyD'],
  arrows: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'],
  ijkl: ['KeyI', 'KeyJ', 'KeyK', 'KeyL'],
  esdf: ['KeyE', 'KeyS', 'KeyD', 'KeyF'],
};
export const KEY_SET_NAMES = { wasd: 'W A S D', arrows: 'Arrow keys', ijkl: 'I J K L', esdf: 'E S D F' };

// Which of KEY_SETS four keys are, or 'custom'.
export function keySetOf(keys) {
  for (const [id, set] of Object.entries(KEY_SETS)) if (set.every((k, i) => keys?.[i] === k)) return id;
  return 'custom';
}

export function cleanBinding(v) {
  if (!v || typeof v !== 'object') return null;
  if ([0, 1, 2].includes(v.b)) return { b: v.b };
  if (v.w === 1 || v.w === -1) return { w: v.w };
  if (typeof v.k === 'string' && CODE.test(v.k)) {
    const m = Number.isInteger(v.m) ? v.m & (SHIFT | CTRL | ALT | META) : 0;
    return m ? { k: v.k, m } : { k: v.k };
  }
  return null;
}

export const sameBinding = (a, b) => !!a && !!b && a.k === b.k && (a.m || 0) === (b.m || 0) && a.b === b.b && a.w === b.w;

const KEY_NAMES = {
  Space: 'Space', Enter: 'Enter', Escape: 'Esc', Tab: 'Tab', Backspace: 'Delete', CapsLock: 'Caps',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', ControlRight: 'Ctrl', AltLeft: 'Alt', AltRight: 'Alt',
  MetaLeft: '⌘', MetaRight: '⌘', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';',
  Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`',
};
const MOD_NAMES = [[CTRL, 'Ctrl'], [ALT, 'Alt'], [SHIFT, 'Shift'], [META, '⌘']];

// A key's short name on a control: "W", "Space", "↑", "F5". `win`: on a PC, ⌘ is the Windows key.
export function keyName(code, { win = false } = {}) {
  if (win && /^Meta/.test(code)) return 'Win';
  if (KEY_NAMES[code]) return KEY_NAMES[code];
  const r = /^(?:Key|Digit|Numpad)(.+)$/.exec(code);
  if (r) return r[1];
  return code;
}

// What a binding presses, in a few characters (the label a control shows until it's given its own).
export function bindingName(v, opts = {}) {
  if (!v) return '?';
  if (v.b !== undefined) return ['Click', 'Middle', 'Right'][v.b];
  if (v.w !== undefined) return v.w > 0 ? 'Wheel ↓' : 'Wheel ↑';
  const mods = MOD_NAMES.filter(([bit]) => v.m & bit).map(([bit, n]) => (bit === META && opts.win ? 'Win' : n));
  return [...mods, keyName(v.k, opts)].join('+');
}

// The same, said in full (for a screen reader, and the list of choices).
export function bindingTitle(v, opts = {}) {
  if (!v) return 'nothing';
  if (v.b !== undefined) return ['Left click', 'Middle click', 'Right click'][v.b];
  if (v.w !== undefined) return v.w > 0 ? 'Scroll down one notch' : 'Scroll up one notch';
  return bindingName(v, opts);
}

// The key messages for a binding pressed (down: true) or let go: modifiers go down before the key and up after it.
// Mouse buttons and the wheel are the UI's to send (they need the pointer's place).
export function keyMessages(v, down) {
  if (!v || v.k === undefined) return [];
  const mods = [[META, 'MetaLeft'], [CTRL, 'ControlLeft'], [ALT, 'AltLeft'], [SHIFT, 'ShiftLeft']].filter(([bit]) => v.m & bit);
  const msg = (c, d, m) => ({ t: 'k', c, k: keyForCode(c), d, m });
  const all = mods.reduce((m, [bit]) => m | bit, 0);
  if (down) {
    let m = 0;
    const out = mods.map(([bit, c]) => msg(c, true, (m |= bit)));
    return [...out, msg(v.k, true, all)];
  }
  let m = all;
  return [msg(v.k, false, all), ...[...mods].reverse().map(([bit, c]) => msg(c, false, (m &= ~bit)))];
}

// --- sticks ---

// The directions a stick leaning by (dx, dy) presses (each -1..1 of its reach; y grows downwards), as indexes into its
// keys [up, left, down, right]. Eight equal slices: straight up presses up alone, up and to the right presses both.
// `was`: those it pressed just before. They stay until it is clearly past their edge: a thumb trembling right on one tapped the
// second key again and again.
const SLICE = Math.PI / 4, PAST_EDGE = Math.PI / 36, STILL_LEANS = 0.85;
const BY_SLICE = [[3], [3, 2], [2], [2, 1], [1], [1, 0], [0], [0, 3]]; // from the right, clockwise
export function stickDirections(dx, dy, dead = DEAD, was = []) {
  const r = Math.hypot(dx, dy), before = was.length ? BY_SLICE.findIndex(s => s.join() === was.join()) : -1;
  if (!(r >= (before < 0 ? dead : dead * STILL_LEANS))) return [];
  const angle = Math.atan2(dy, dx);
  if (before >= 0 && Math.abs(turn(angle - before * SLICE)) <= SLICE / 2 + PAST_EDGE) return BY_SLICE[before];
  return BY_SLICE[(Math.round(angle / SLICE) + 8) % 8];
}
const turn = a => a - 2 * Math.PI * Math.round(a / (2 * Math.PI)); // the same angle, between -180 and 180 degrees

// How far a stick that moves the mouse moves it in one screen refresh (a sixtieth of a second), in this screen's pixels: slowly near the middle,
// quickly at the edge (squared), at most `top` px.
export function stickSpeed(dx, dy, { dead = DEAD * 0.6, top = 14 } = {}) {
  const len = Math.hypot(dx, dy), r = Math.min(1, len);
  if (r < dead) return { x: 0, y: 0 };
  const k = ((r - dead) / (1 - dead)) ** 2 * top / len;
  return { x: dx * k, y: dy * k };
}

// What changed between the keys held before and those to hold now: {down: [...], up: [...]}.
export function keyChanges(before, after) {
  const a = new Set(before), b = new Set(after);
  return { down: [...b].filter(k => !a.has(k)), up: [...a].filter(k => !b.has(k)) };
}

// --- layouts ---

let seq = 0;
export const newId = (prefix = 'c') => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function cleanControl(c) {
  if (!c || typeof c !== 'object' || !KINDS.includes(c.kind)) return null;
  const out = {
    id: typeof c.id === 'string' && c.id ? c.id.slice(0, 32) : newId(),
    kind: c.kind,
    x: clamp(c.x, [0, 1], 0.5), y: clamp(c.y, [0, 1], 0.5),
    s: clamp(c.s, SIZE, c.kind === 'button' ? 0.14 : 0.3),
  };
  if (typeof c.label === 'string' && c.label.trim()) out.label = c.label.trim().slice(0, MAX_LABEL);
  if (c.kind === 'button') {
    out.to = cleanBinding(c.to) ?? { k: 'Space' };
    if (c.toggle === true) out.toggle = true;
  } else if (c.kind === 'stick' || c.kind === 'dpad') {
    if (c.kind === 'stick' && c.mouse === true) out.mouse = true;
    else {
      const keys = Array.isArray(c.keys) && c.keys.length === 4 ? c.keys : null;
      out.keys = keys && keys.every(k => typeof k === 'string' && (k === '' || CODE.test(k))) ? [...keys] : [...(c.kind === 'dpad' ? KEY_SETS.arrows : KEY_SETS.wasd)];
    }
  }
  return out;
}

export function cleanLayout(l) {
  if (!l || typeof l !== 'object') return null;
  const name = typeof l.name === 'string' && l.name.trim() ? l.name.trim().slice(0, MAX_NAME) : 'My controls';
  const ids = new Set();
  const controls = (Array.isArray(l.controls) ? l.controls : []).map(cleanControl).filter(Boolean).slice(0, MAX_CONTROLS)
    .map(c => { while (ids.has(c.id)) c.id = newId(); ids.add(c.id); return c; });
  return {
    id: typeof l.id === 'string' && l.id ? l.id.slice(0, 32) : newId('l'),
    name,
    rest: l.rest === 'look' ? 'look' : 'touch',
    look: clamp(l.look, LOOK, 1),
    alpha: clamp(l.alpha, ALPHA, 0.6),
    controls,
  };
}

// Saved layouts as they may be used: bad ones dropped, at most MAX_LAYOUTS, no two with one id.
export function cleanLayouts(v) {
  if (!Array.isArray(v)) return [];
  const ids = new Set();
  const out = [];
  for (const l of v) {
    const c = cleanLayout(l);
    if (!c) continue;
    while (ids.has(c.id)) c.id = newId('l');
    ids.add(c.id);
    out.push(c);
    if (out.length >= MAX_LAYOUTS) break;
  }
  return out;
}

// A name not yet taken: "Racing", then "Racing 2", "Racing 3", …
export function freeName(name, layouts) {
  const taken = new Set(layouts.map(l => l.name));
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name} ${i}`)) return `${name} ${i}`;
}

// A control added to a layout: somewhere near the middle, not right on top of another.
export function newControl(kind, layout) {
  const base = {
    button: { kind, s: 0.15, to: { k: 'Space' } },
    stick: { kind, s: 0.34, keys: [...KEY_SETS.wasd] },
    mouse: { kind: 'stick', s: 0.34, mouse: true },
    dpad: { kind, s: 0.34, keys: [...KEY_SETS.arrows] },
    look: { kind, s: 0.4 },
  }[kind];
  if (!base) return null;
  const spots = [[0.5, 0.5], [0.4, 0.4], [0.6, 0.4], [0.4, 0.6], [0.6, 0.6], [0.3, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7]];
  const free = spots.find(([x, y]) => !layout?.controls?.some(c => Math.hypot(c.x - x, c.y - y) < 0.06)) ?? spots[0];
  return cleanControl({ ...base, id: newId(), x: free[0], y: free[1] });
}

// --- starting points ---

const btn = (x, y, s, to, label, more = {}) => ({ kind: 'button', x, y, s, to, ...(label ? { label } : {}), ...more });
const key = k => ({ k });

// Where a new layout can start from. They're made for a phone held sideways, as games are played; every control can
// be moved, resized, changed or taken away, and any can be added.
export const TEMPLATES = [
  { id: 'blank', name: 'Empty', about: 'Nothing on it yet: add the controls your game needs.', make: () => ({ rest: 'touch', controls: [] }) },
  {
    id: 'firstPerson', name: 'Move and look', about: 'First-person and 3D games: a stick for W A S D, drag anywhere else to look around, and buttons to shoot, aim and jump.',
    make: () => ({
      rest: 'look', look: 1.2,
      controls: [
        { kind: 'stick', x: 0.15, y: 0.68, s: 0.42, keys: [...KEY_SETS.wasd] },
        btn(0.15, 0.3, 0.12, key('ShiftLeft'), 'Run', { toggle: true }),
        btn(0.87, 0.56, 0.2, { b: 0 }, 'Fire'),
        btn(0.73, 0.4, 0.13, { b: 2 }, 'Aim'),
        btn(0.93, 0.84, 0.14, key('Space'), 'Jump'),
        btn(0.79, 0.86, 0.13, key('KeyC'), 'Crouch'),
        btn(0.65, 0.86, 0.12, key('KeyR'), 'Reload'),
        btn(0.82, 0.2, 0.12, key('KeyE'), 'Use'),
        btn(0.05, 0.1, 0.09, key('Escape')),
        btn(0.66, 0.62, 0.1, { w: 1 }, 'Next'),
      ],
    }),
  },
  {
    id: 'sideScroller', name: 'Arrows and buttons', about: 'Platformers, metroidvanias and other 2D games: a D-pad for the arrow keys and four buttons.',
    make: () => ({
      rest: 'touch',
      controls: [
        { kind: 'dpad', x: 0.15, y: 0.68, s: 0.42, keys: [...KEY_SETS.arrows] },
        btn(0.78, 0.74, 0.15, key('KeyZ')),
        btn(0.87, 0.55, 0.15, key('KeyX')),
        btn(0.95, 0.74, 0.15, key('KeyC')),
        btn(0.87, 0.92, 0.15, key('KeyA')),
        btn(0.05, 0.1, 0.09, key('Escape')),
        btn(0.8, 0.1, 0.09, key('Enter')),
      ],
    }),
  },
  {
    id: 'twinStick', name: 'Two sticks', about: 'Third-person and top-down games: one stick walks (W A S D), the other moves the mouse.',
    make: () => ({
      rest: 'touch',
      controls: [
        { kind: 'stick', x: 0.15, y: 0.68, s: 0.42, keys: [...KEY_SETS.wasd] },
        { kind: 'stick', x: 0.82, y: 0.62, s: 0.42, mouse: true },
        btn(0.62, 0.86, 0.13, { b: 0 }, 'Click'),
        btn(0.62, 0.62, 0.11, { b: 2 }, 'Right'),
        btn(0.38, 0.86, 0.12, key('Space'), 'Jump'),
        btn(0.05, 0.1, 0.09, key('Escape')),
      ],
    }),
  },
  {
    id: 'racing', name: 'Racing', about: 'Steer with the left thumb, gas and brake with the right (the arrow keys).',
    make: () => ({
      rest: 'touch',
      controls: [
        btn(0.1, 0.72, 0.3, key('ArrowLeft'), '◀'),
        btn(0.29, 0.72, 0.3, key('ArrowRight'), '▶'),
        btn(0.88, 0.66, 0.32, key('ArrowUp'), 'Gas'),
        btn(0.69, 0.8, 0.24, key('ArrowDown'), 'Brake'),
        btn(0.7, 0.4, 0.14, key('Space'), 'Brake 2'),
        btn(0.05, 0.1, 0.09, key('Escape')),
      ],
    }),
  },
  {
    id: 'mouseGames', name: 'Mouse games', about: 'Strategy, point-and-click and card games: tap the screen as usual, with buttons for right click, the wheel and keys held down.',
    make: () => ({
      rest: 'touch',
      controls: [
        btn(0.93, 0.62, 0.14, { b: 2 }, 'Right'),
        btn(0.8, 0.45, 0.12, { w: -1 }),
        btn(0.8, 0.8, 0.12, { w: 1 }),
        btn(0.06, 0.6, 0.12, key('ShiftLeft'), 'Shift', { toggle: true }),
        btn(0.06, 0.82, 0.12, key('ControlLeft'), 'Ctrl', { toggle: true }),
        btn(0.06, 0.1, 0.09, key('Escape')),
        btn(0.06, 0.36, 0.12, key('Space')),
      ],
    }),
  },
];

// A new layout from a template, named so it isn't taken.
export function fromTemplate(id, layouts = []) {
  const t = TEMPLATES.find(x => x.id === id) ?? TEMPLATES[0];
  const name = freeName(t.id === 'blank' ? 'My controls' : t.name, layouts);
  return cleanLayout({ ...t.make(), id: newId('l'), name });
}

export function duplicate(layout, layouts = []) {
  return cleanLayout({ ...structuredClone(layout), id: newId('l'), name: freeName(`${layout.name} copy`, layouts),
    controls: layout.controls.map(c => ({ ...structuredClone(c), id: newId() })) });
}

// --- sharing ---

const PREFIX = 'perch-game-1:';
const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

// A layout as text to copy and paste on another device (or send to a friend), and back. The ids are made afresh on the
// other side, so pasting the same code twice gives two layouts.
export function layoutCode(layout) {
  const { id, ...rest } = layout;
  return PREFIX + b64(JSON.stringify({ ...rest, controls: rest.controls.map(({ id: _, ...c }) => c) }));
}

export function layoutFromCode(text, layouts = []) {
  const s = String(text ?? '').trim();
  const at = s.indexOf(PREFIX);
  if (at < 0) return null;
  try {
    const v = JSON.parse(unb64(s.slice(at + PREFIX.length).split(/\s/)[0]));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const l = cleanLayout({ ...v, id: newId('l'), controls: (v.controls ?? []).map(c => ({ ...c, id: undefined })) });
    if (l) l.name = freeName(l.name, layouts);
    return l;
  } catch {
    return null;
  }
}
