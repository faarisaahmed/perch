// Everything the viewer can do, by name, for the search at the top of the Settings panel: type "paste", "sharp" or
// "frozen" and the action comes up. Each one presses an existing control (target: its element's id) or sets the
// picture quality, so the search does exactly what the buttons do. Pure functions only (tested in Node);
// viewer/viewer.js decides which are available (a control that is hidden, for a guest or on this device, isn't).
//
// words: other words people use for it, so "frozen" finds Refresh the picture. short: its name on a tile in the
// phone's sheet (glyph: a character to show there instead of the control's icon).
import { findShortcut } from './shortcuts.js';

export const ACTIONS = [
  { id: 'keyboard', label: 'Open or close the keyboard', words: 'type typing soft on screen', target: 'tbKeyboard' },
  { id: 'game', label: 'Game controls on or off', short: 'Game', words: 'gaming play games joystick controller gamepad stick dpad buttons wasd layout preset touch controls', target: 'optGame' },
  { id: 'gameEdit', label: 'Game controls: layouts, and moving and changing controls', short: 'Game layouts', words: 'gaming games joystick controller gamepad layout preset edit customise customize buttons', target: 'optGameEdit' },
  { id: 'keys', label: 'Special keys bar', short: 'Keys', glyph: '⌘', words: 'command cmd option alt control ctrl shift esc escape tab arrows', target: 'tbKeys' },
  { id: 'smooth', label: 'Picture: Smooth', words: 'quality motion fps frames fluid fast video', quality: 'smooth' },
  { id: 'balanced', label: 'Picture: Balanced', words: 'quality auto default', quality: 'balanced' },
  { id: 'sharp', label: 'Picture: Sharp', words: 'quality detail crisp text clear resolution', quality: 'sharp' },
  { id: 'sound', label: 'Sound on or off', short: 'Sound', words: 'mute unmute audio volume', target: 'tbSound' },
  { id: 'fullscreen', label: 'Full screen', short: 'Full screen', words: 'whole screen maximise maximize', target: 'tbFull' },
  { id: 'capture', label: 'Capture the mouse', words: 'pointer lock game mouse', target: 'tbCapture' },
  { id: 'stats', label: 'Connection details', short: 'Details', words: 'stats ping latency delay speed network bitrate', target: 'tbStats' },
  { id: 'displays', label: 'How the displays are arranged', short: 'Displays', words: 'monitor screens map second display', target: 'tbDisplayMap' },
  { id: 'refresh', label: 'Refresh the picture', short: 'Refresh', words: 'keyframe blurry frozen stuck broken glitch', target: 'optKeyframe' },
  { id: 'zoom', label: 'Zoom back out', short: 'Zoom out', words: 'zoom whole screen pinch reset', target: 'optZoom' },
  { id: 'fit', label: 'Fit this window to my screen', words: 'window resize', target: 'optFit' },
  { id: 'paste', label: 'Paste this device’s clipboard on the Mac', short: 'Paste', words: 'clipboard text send', target: 'optPaste' },
  { id: 'copy', label: 'Copy the Mac’s clipboard to this device', short: 'Copy', words: 'clipboard text get', target: 'optCopy' },
  { id: 'mic', label: 'Talk through your Mac', short: 'Talk', words: 'microphone voice speak call', target: 'optMic' },
  { id: 'screenOff', label: 'Turn the Mac’s own screen off or on', short: 'Screen off', words: 'black blank dark privacy hide display monitor sound speakers', target: 'tbBlack' },
  { id: 'forceQuit', label: 'Force Quit an app', short: 'Force Quit', words: 'frozen stuck hung not responding kill close app', target: 'optForceQuit' },
  { id: 'controls', short: 'Controls', label: 'Controls: gestures, mouse buttons, shortcuts and bars', words: 'remap customise customize change gesture swipe long press tap button shortcut hotkey toolbar tiles setup', target: 'optControls' },
  { id: 'help', short: 'Help', glyph: '?', label: 'Gestures and shortcuts: what does what', words: 'help how tips guide gestures shortcuts keys taps swipes learn', target: 'optHelp' },
  { id: 'settings', label: 'Open Settings', words: 'preferences options menu more', target: 'tbMore' },
  { id: 'search', short: 'Search', label: 'Search actions and settings', words: 'find what', target: 'tbSearch' },
  { id: 'remap', short: 'Remap keys', label: 'Remap keys', words: 'keyboard ctrl command swap change key', target: 'optRemap' },
  { id: 'editKeys', short: 'Keys bar', label: 'Choose the keys bar’s keys', words: 'shortcuts buttons add own', target: 'optEditKeys' },
  { id: 'shrinkBar', short: 'Bird only', label: 'Shrink the toolbar to the bird', words: 'bar collapse small mini minimise minimize fold', target: 'optMini' },
  { id: 'hideBar', label: 'Hide the toolbar', words: 'bar tuck away', target: 'tbHide' },
  { id: 'disconnect', label: 'Disconnect', words: 'leave quit end bye exit stop close session', target: 'tbBye' },
];

// The phone's sheet: big buttons for the everyday things, in this order (those not available here are left out).
export const TILES = ['keys', 'game', 'sound', 'paste', 'zoom', 'refresh', 'displays', 'fullscreen', 'stats', 'copy', 'mic', 'screenOff', 'forceQuit', 'help'];
// …and what else can be put there (Settings > Controls > Bars).
export const TILE_CHOICES = [...TILES, 'gameEdit', 'controls', 'editKeys', 'remap', 'search'];

// The shortcut wheel (hold the bird, viewer/ring.js): the usual ones, at most RING_MAX, and what else can go there. A
// shortcut on the Mac can too, as 'mac:<id>' (viewer/shortcuts.js: the catalog's, or one of the person's own).
export const RING = ['game', 'keys', 'sound', 'paste', 'zoom', 'refresh', 'fullscreen', 'screenOff'];
export const RING_MAX = 8;
export const RING_CHOICES = [...new Set([...RING, ...TILE_CHOICES, 'smooth', 'balanced', 'sharp', 'capture', 'fit', 'settings', 'disconnect'])];
export function ringOf(v) {
  if (!Array.isArray(v)) return [...RING];
  return [...new Set(v.filter(id => RING_CHOICES.includes(id) || isRingKey(id)))].slice(0, RING_MAX);
}
// (One of the person's own may have been removed since: viewer.js leaves out what it can't find. The scroll buttons
// are for holding, which the wheel can't do.)
const isRingKey = id => {
  if (typeof id !== 'string' || !id.startsWith('mac:') || id.length > 60) return false;
  const s = findShortcut(id.slice(4));
  return s ? !s.scroll : /^mac:[ct]:./.test(id);
};

// A Mac shortcut on the wheel: what's written on the button (its keys, short), and its name under it.
export function ringKeyLook(s) {
  const keys = /\(([^)]+)\)$/.exec(s.title)?.[1];
  const mark = s.label.length > 5 && keys && s.group !== 'Yours' ? keys.replace(/\s/g, '') : s.label;
  return { mark, label: s.group === 'Yours' ? s.name || s.label : s.title.replace(/\s*\([^)]*\)$/, '') };
}

// The sheet's buttons as chosen (ids, in order), or the usual ones. Unknown or repeated ids are dropped.
export function tilesOf(v) {
  if (!Array.isArray(v)) return [...TILES];
  return [...new Set(v.filter(id => TILE_CHOICES.includes(id)))];
}

// The toolbar's buttons that can be taken off it (Settings > Controls > Bars), by element id. Settings and Disconnect
// always stay, so everything is still within reach.
export const BAR_BUTTONS = [
  ['tbKeyboard', 'Keyboard'], ['tbKeys', 'Special keys'], ['tbSound', 'Sound'], ['tbFull', 'Full screen'],
  ['tbCapture', 'Capture the mouse'], ['tbStats', 'Connection details'], ['tbBlack', 'Mac’s screen off'], ['tbShrink', 'Shrink to the bird'], ['tbHide', 'Hide the bar'], ['tbSearch', 'Search'],
];
export const barHideOf = v => (Array.isArray(v) ? [...new Set(v.filter(id => BAR_BUTTONS.some(([b]) => b === id)))] : []);

const words = s => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

// Every word typed starts some word of the text ("ref pic" finds "Refresh the picture"). Nothing typed matches all.
export function matches(query, text) {
  const want = words(query);
  if (!want.length) return true;
  const have = words(text);
  return want.every(w => have.some(h => h.startsWith(w)));
}

// The actions for what's typed, best first: a match in the label beats one only in the other words, and an earlier
// one beats a later one. available(action) says whether it can be used here and now.
export function searchActions(query, { available = () => true, list = ACTIONS, max = 6 } = {}) {
  if (!words(query).length) return [];
  const scored = [];
  list.forEach((a, i) => {
    if (!available(a) || !matches(query, `${a.label} ${a.words ?? ''}`)) return;
    scored.push({ a, inLabel: matches(query, a.label) ? 0 : 1, i });
  });
  scored.sort((x, y) => x.inLabel - y.inLabel || x.i - y.i);
  return scored.slice(0, max).map(s => s.a);
}
