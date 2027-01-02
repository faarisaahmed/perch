// Keyboard messages for the Mac: `{t:"k", c, k, d, m}` with the DOM `code` (which physical key, US layout positions),
// the DOM `key`, down or up, and a modifier bitmask (docs/PROTOCOL.md, "Input and pointer channels").
// Pure functions only, so they can be tested in Node; viewer/keyboard.js attaches them to the page.

export const SHIFT = 1, CTRL = 2, ALT = 4, META = 8;

export function modifierBits(e) {
  return (e.shiftKey ? SHIFT : 0) | (e.ctrlKey ? CTRL : 0) | (e.altKey ? ALT : 0) | (e.metaKey ? META : 0);
}

// Old Firefox versions call the ⌘/Windows key "OS".
const CODE_ALIASES = { OSLeft: 'MetaLeft', OSRight: 'MetaRight' };
export const ownCode = code => CODE_ALIASES[code] || code;
const SWAP_CODES = { ControlLeft: 'MetaLeft', ControlRight: 'MetaRight', MetaLeft: 'ControlLeft', MetaRight: 'ControlRight' };
const SWAP_KEYS = { Control: 'Meta', Meta: 'Control' };

const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock',
]);
export const isModifierCode = code => MODIFIER_CODES.has(code);

// Which modifier a key is on the Mac (its bit), or 0.
export function modifierBit(code) {
  const f = /^(Shift|Control|Alt|Meta)(Left|Right)$/.exec(code ?? '')?.[1];
  return f ? { Shift: SHIFT, Control: CTRL, Alt: ALT, Meta: META }[f] : 0;
}

// This keyboard's keys → the Mac's (DOM codes; '' turns a key off): "Ctrl acts as ⌘" first, then the person's own
// remaps, which win (ui/prefs.js keyRemap).
export function keyMap({ swapCtrlCmd = false, remap = {} } = {}) {
  return { ...(swapCtrlCmd ? SWAP_CODES : {}), ...remap };
}

// The DOM key a Mac keyboard gives for a code (unshifted), for a key remapped to it.
export function keyForCode(code) {
  const f = /^(Shift|Control|Alt|Meta)(Left|Right)$/.exec(code)?.[1];
  if (f) return f;
  let r;
  if ((r = /^Key([A-Z])$/.exec(code))) return r[1].toLowerCase();
  if ((r = /^Digit([0-9])$/.exec(code))) return r[1];
  if (code === 'Space') return ' ';
  const p = Object.entries(PUNCT).find(([ch, [c, shift]]) => c === code && !shift && ch.length === 1 && ch !== '\n' && ch !== '\t');
  return p ? p[0] : code; // Escape, Tab, Enter, arrows, F1…: the key is named like its code
}

const FAMILIES = [[SHIFT, 'shiftKey', 'Shift'], [CTRL, 'ctrlKey', 'Control'], [ALT, 'altKey', 'Alt'], [META, 'metaKey', 'Meta']];

// The modifiers the Mac should see down, through the map. `held`: this keyboard's keys down now (codes), to tell left
// from right and to count a key made into a modifier (Caps Lock as Control); without it, a modifier is its left one.
function mappedBits(e, map, held) {
  let m = 0;
  for (const [, flag, name] of FAMILIES) {
    if (!e[flag]) continue;
    const down = [`${name}Left`, `${name}Right`].filter(c => held?.has(c));
    for (const c of down.length ? down : [`${name}Left`]) m |= modifierBit(c in map ? map[c] : c);
  }
  if (held) for (const c of held) if (!modifierBit(c) && c in map) m |= modifierBit(map[c]);
  return m;
}

// Turns a keydown/keyup event (anything with code, key, type and the modifier flags) into a message, or null for
// events the Mac shouldn't get: keys typed into an input method (Japanese, Chinese, phone keyboards), whose result
// arrives as text instead, events with no physical key at all, and keys remapped to nothing.
// `swapCtrlCmd`: on Windows, Linux and ChromeOS keyboards Control sits where ⌘ is on a Mac and people expect Ctrl+C to
// copy, so Control and ⌘ trade places (on by default there, off for Apple devices; see ui/prefs.js).
// `map` (keyMap()) replaces that with the whole remapping; `held`: see mappedBits.
export function keyMessage(e, { swapCtrlCmd = false, map = null, held = null } = {}) {
  if (e.isComposing || e.keyCode === 229 || e.key === 'Process') return null;
  const own = ownCode(e.code);
  if (!own || own === 'Unidentified') return null;
  const codes = map ?? keyMap({ swapCtrlCmd });
  const code = own in codes ? codes[own] : own;
  if (!code) return null;
  let key = typeof e.key === 'string' ? e.key : '';
  if (code !== own) key = SWAP_CODES[own] === code ? (SWAP_KEYS[key] || key) : keyForCode(code);
  return { t: 'k', c: code, k: key, d: e.type === 'keydown', m: mappedBits(e, codes, held) };
}

// A character made with AltGr (the @ of a German keyboard: AltGr+Q), or null. Browsers name neither Ctrl nor Alt then, so the key
// alone arrived, a plain q: it goes as text. (With Alt or Ctrl named it is a shortcut; Firefox on a Mac says AltGraph for Option.)
export function altGrText(e) {
  if (e.type !== 'keydown' || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || !e.getModifierState?.('AltGraph')) return null;
  return typeof e.key === 'string' && [...e.key].length === 1 && e.key !== ' ' ? e.key : null;
}

// Remembers which keys the Mac currently thinks are held, to fix two things browsers get wrong:
// - on a Mac viewer, macOS never sends keyup for a key pressed while ⌘ is held (⌘C gives "C down" only), which would
//   leave C stuck down on the remote Mac; so letting go of ⌘ also lets go of everything pressed with it;
// - a keyup for a key the Mac never saw go down (pressed before the viewer had focus) is dropped.
export class HeldKeys {
  constructor() { this.held = new Map(); } // code -> key
  // Returns the messages to send for one key message.
  handle(msg) {
    if (msg.d) {
      this.held.set(msg.c, msg.k);
      return [msg];
    }
    if (!this.held.has(msg.c)) return [];
    this.held.delete(msg.c);
    const out = [msg];
    if (msg.c === 'MetaLeft' || msg.c === 'MetaRight') {
      for (const [code, key] of this.held) {
        if (isModifierCode(code)) continue;
        this.held.delete(code);
        out.push({ t: 'k', c: code, k: key, d: false, m: msg.m });
      }
    }
    return out;
  }
  // Forget everything (after sending {t:"rel"}, which makes the Mac let go of every key and button).
  clear() { this.held.clear(); }
  get size() { return this.held.size; }
}

// --- presses made by the keys bar and the phone keyboard ---

const MOD_KEYS = [
  [META, 'MetaLeft', 'Meta'],
  [CTRL, 'ControlLeft', 'Control'],
  [ALT, 'AltLeft', 'Alt'],
  [SHIFT, 'ShiftLeft', 'Shift'],
];

// A whole key press with modifiers held around it: modifiers down, key down, key up, modifiers up.
// `already`: modifiers something else holds down (the game controls): they go along, and stay down.
export function pressMessages(code, key, m = 0, already = 0) {
  const out = [];
  let held = already;
  m |= already;
  for (const [bit, c, k] of MOD_KEYS) {
    if (!(m & bit & ~already)) continue;
    held |= bit;
    out.push({ t: 'k', c, k, d: true, m: held });
  }
  // l: the letter is what counts, not where a US keyboard has it. (On a French Mac ⌘ and "a" from a phone was ⌘Q.)
  const l = /^[a-z]$/i.test(key) ? { l: 1 } : {};
  out.push({ t: 'k', c: code, k: key, d: true, m, ...l });
  out.push({ t: 'k', c: code, k: key, d: false, m, ...l });
  for (const [bit, c, k] of [...MOD_KEYS].reverse()) {
    if (!(m & bit & ~already)) continue;
    held &= ~bit;
    out.push({ t: 'k', c, k, d: false, m: held });
  }
  return out;
}

// The keys bar's special keys and shortcuts (always Mac keys: ⌘ is ⌘ whatever keyboard the viewer has).
export const SHORTCUTS = {
  esc: { code: 'Escape', key: 'Escape', m: 0 },
  tab: { code: 'Tab', key: 'Tab', m: 0 },
  left: { code: 'ArrowLeft', key: 'ArrowLeft', m: 0 },
  up: { code: 'ArrowUp', key: 'ArrowUp', m: 0 },
  down: { code: 'ArrowDown', key: 'ArrowDown', m: 0 },
  right: { code: 'ArrowRight', key: 'ArrowRight', m: 0 },
  delete: { code: 'Backspace', key: 'Backspace', m: 0 },
  enter: { code: 'Enter', key: 'Enter', m: 0 },
  cmdTab: { code: 'Tab', key: 'Tab', m: META },
  missionControl: { code: 'ArrowUp', key: 'ArrowUp', m: CTRL },
  spotlight: { code: 'Space', key: ' ', m: META },
  cmdQ: { code: 'KeyQ', key: 'q', m: META },
  cmdW: { code: 'KeyW', key: 'w', m: META },
};

// US-layout position of a typed character, for shortcuts made with the sticky modifiers (⌘ then "c" on a phone
// keyboard must press the C key, not type the letter). Returns {code, key, shift} or null.
const PUNCT = {
  ' ': ['Space', false], '-': ['Minus', false], '_': ['Minus', true], '=': ['Equal', false], '+': ['Equal', true],
  '[': ['BracketLeft', false], '{': ['BracketLeft', true], ']': ['BracketRight', false], '}': ['BracketRight', true],
  '\\': ['Backslash', false], '|': ['Backslash', true], ';': ['Semicolon', false], ':': ['Semicolon', true],
  "'": ['Quote', false], '"': ['Quote', true], ',': ['Comma', false], '<': ['Comma', true], '.': ['Period', false],
  '>': ['Period', true], '/': ['Slash', false], '?': ['Slash', true], '`': ['Backquote', false], '~': ['Backquote', true],
  '\n': ['Enter', false], '\t': ['Tab', false],
};
const SHIFTED_DIGITS = ')!@#$%^&*(';

export function charToKey(ch) {
  if (typeof ch !== 'string' || ch.length !== 1) return null;
  if (ch >= 'a' && ch <= 'z') return { code: 'Key' + ch.toUpperCase(), key: ch, shift: false };
  if (ch >= 'A' && ch <= 'Z') return { code: 'Key' + ch, key: ch, shift: true };
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch, shift: false };
  const d = SHIFTED_DIGITS.indexOf(ch);
  if (d >= 0) return { code: 'Digit' + d, key: ch, shift: true };
  const p = PUNCT[ch];
  if (!p) return null;
  const key = ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch;
  return { code: p[0], key, shift: p[1] };
}

// Typed text is sent in pieces of at most 256 characters (the protocol's limit), never splitting an emoji in two.
export function textMessages(s, max = 256) {
  const out = [];
  let cur = '';
  for (const ch of s) {
    if (cur.length + ch.length > max) { out.push({ t: 'txt', s: cur }); cur = ''; }
    cur += ch;
  }
  if (cur) out.push({ t: 'txt', s: cur });
  return out;
}
