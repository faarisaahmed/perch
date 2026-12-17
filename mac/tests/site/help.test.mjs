// The first-run cards, the "Gestures and shortcuts" sheet and the one-time tips say what the controls do now
// (site/js/viewer/help.js), so they stay true after anything is changed in Settings > Controls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceKind, describeFor, helpSections, introCards, tipFor } from '../../site/js/viewer/help.js';
import { ACTIONS, TILES } from '../../site/js/viewer/actions.js';
import { HOTKEY_DEFAULTS, isBinding } from '../../site/js/viewer/bindings.js';

const base = { touchpad: false, apple: false, swapCtrlCmd: true, canCapture: true, gestures: {}, mouseButtons: {}, hotkeys: null, swipe: 'spaces', padSwipe: 'off' };
const phone = { ...base, kind: 'phone', touchpad: true };
const tablet = { ...base, kind: 'touch' };
const computer = { ...base, kind: 'computer' };
const rows = ctx => Object.fromEntries(helpSections(ctx).flatMap(s => s.rows));
const text = cards => cards.map(c => `${c.title} ${c.body}`).join(' ');

test('the kind of device: a phone with the bird, another touch screen, or a computer', () => {
  assert.equal(deviceKind({ touchFirst: true, phone: true }), 'phone');
  assert.equal(deviceKind({ touchFirst: true, phone: false }), 'touch');
  assert.equal(deviceKind({ touchFirst: false }), 'computer');
});

test('a swipe binding says what the swipe setting makes it', () => {
  assert.equal(describeFor('swipe:next', { swipe: 'spaces' }), 'The desktop to the right');
  assert.equal(describeFor('swipe:prev', { swipe: 'tabs' }), 'The browser tab before');
  assert.equal(describeFor('swipe:next', { swipe: 'off' }), 'Nothing');
  assert.equal(describeFor('click:right'), 'Right click');
});

test('the sheet on a touch screen: the fixed gestures, then each changeable one as it is now', () => {
  const r = rows(tablet);
  assert.equal(r.Tap, 'Click');
  assert.equal(r['Long press'], 'Right click');
  assert.equal(r['Three fingers to the left'], 'The desktop to the right');
  assert.ok(!('Two-finger tap' in r), 'a gesture that does nothing is left out');
  const changed = rows({ ...tablet, gestures: { twoTap: 'act:keys', longPress: 'none' }, swipe: 'apps' });
  assert.equal(changed['Two-finger tap'], 'Special keys bar');
  assert.ok(!('Long press' in changed));
  assert.equal(changed['Three fingers to the left'], 'The next app (⌘Tab)');
  // Touchpad mode: the finger is the pointer.
  assert.equal(rows(phone).Tap, 'Click where the pointer is');
});

test('the sheet on a computer: mouse buttons and Perch’s own shortcuts as they are, in this keyboard’s words', () => {
  const r = rows(computer);
  assert.equal(r['Back button'], 'Back');
  assert.equal(r['Ctrl+Alt+Shift+S'], 'Search actions and settings');
  assert.equal(r['Ctrl+Alt+Shift+/'], 'Gestures and shortcuts: what does what');
  assert.ok(r.Ctrl.includes('⌘'), 'Ctrl acting as ⌘ is said');
  assert.ok(!('Ctrl' in rows({ ...computer, apple: true })), 'not on a Mac or iPad keyboard');
  const mac = rows({ ...computer, apple: true, hotkeys: [{ combo: 'Alt+Meta+KeyH', to: 'act:sound' }], mouseButtons: { back: 'none' } });
  assert.equal(mac['⌥⌘H'], 'Sound on or off');
  assert.ok(!('⌃⌥⇧S' in mac), 'a removed shortcut is gone');
  assert.ok(!('Back button' in mac));
  assert.ok(!helpSections(computer).some(s => s.id === 'touch'));
  assert.ok(!Object.keys(rows(phone)).some(k => k.includes('+')), 'a phone gets no keyboard shortcuts');
});

test('the first cards follow the controls: a changed long press, no zoom-out gesture, the search shortcut', () => {
  assert.equal(introCards(phone).length, 3);
  assert.match(text(introCards(tablet)), /Long press: right click/);
  assert.match(text(introCards(tablet)), /two-finger double tap to see the whole screen again/);
  const changed = text(introCards({ ...tablet, gestures: { longPress: 'act:settings', twoDoubleTap: 'none' } }));
  assert.match(changed, /Long press: open Settings/);
  assert.doesNotMatch(changed, /whole screen again/);
  assert.match(text(introCards(phone)), /bird/);
  assert.match(text(introCards(phone)), /Your finger is the pointer/);
  assert.match(text(introCards(computer)), /Ctrl\+Alt\+Shift\+S/);
  assert.doesNotMatch(text(introCards({ ...computer, hotkeys: [] })), /Ctrl\+Alt/);
  for (const c of [...introCards(phone), ...introCards(tablet), ...introCards(computer)]) assert.ok(c.title && c.body && c.art);
});

test('tips: zooming says how to zoom back out, wherever that is now', () => {
  assert.match(tipFor('zoom', tablet).body, /Two-finger double tap/);
  assert.match(tipFor('zoom', { ...tablet, gestures: { twoDoubleTap: 'none', threeTap: 'view:reset' } }).body, /Three-finger tap/);
  assert.match(tipFor('zoom', { ...phone, gestures: { twoDoubleTap: 'none' } }).body, /bird/);
  assert.match(tipFor('swipe', tablet).body, /desktop to the right/);
  assert.ok(tipFor('keyboard', phone).title);
  assert.equal(tipFor('nope', phone), null);
});

test('help is an action, a tile, and has its own shortcut', () => {
  const help = ACTIONS.find(a => a.id === 'help');
  assert.equal(help.target, 'optHelp');
  assert.ok(TILES.includes('help'));
  assert.ok(isBinding('act:help'));
  assert.ok(HOTKEY_DEFAULTS.some(h => h.to === 'act:help'));
});
