// Settings > Controls: what gestures, mouse buttons and Perch's own shortcuts can do (site/js/viewer/bindings.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { GESTURES, MOUSE_BUTTONS, HOTKEY_DEFAULTS, choices, describe, isBinding, bindingOf, cleanBindings, sameAs, clicksFor,
  comboOf, comboLabel, comboProblem, comboWarning, cleanHotkeys, hotkeysOf, exportCode, importCode, SHARED } from '../../site/js/viewer/bindings.js';
import { tilesOf, TILES, barHideOf } from '../../site/js/viewer/actions.js';

test('every default is something a binding can be, and is offered in its list', () => {
  for (const [list, kind] of [[GESTURES, 'gesture'], [MOUSE_BUTTONS, 'mouse']]) {
    const offered = new Set(choices(kind).flatMap(g => g.items.map(([v]) => v)));
    for (const x of list) {
      assert.ok(isBinding(x.def), `${x.id}: ${x.def}`);
      assert.ok(offered.has(x.def), `${x.id}'s default ${x.def} is in the list`);
    }
  }
  for (const h of HOTKEY_DEFAULTS) assert.ok(choices('hotkey').flatMap(g => g.items.map(([v]) => v)).includes(h.to));
});

test('a shortcut can’t be a click (there’s no "where"), and a gesture can’t open the keyboard (iPhones need a real tap)', () => {
  const hot = choices('hotkey').flatMap(g => g.items.map(([v]) => v));
  assert.ok(!hot.some(v => v.startsWith('click:')));
  const ges = choices('gesture').flatMap(g => g.items.map(([v]) => v));
  assert.ok(!ges.includes('act:keyboard') && ges.includes('mac:missionControl') && ges.includes('swipe:next'));
});

test('bindings: unknown values count as unset, and only changes from the default are kept', () => {
  assert.equal(bindingOf(GESTURES, {}, 'longPress'), 'click:right');
  assert.equal(bindingOf(GESTURES, { longPress: 'mac:nope' }, 'longPress'), 'click:right');
  assert.equal(bindingOf(GESTURES, { longPress: 'act:settings' }, 'longPress'), 'act:settings');
  assert.deepEqual(cleanBindings(GESTURES, { longPress: 'click:right', twoTap: 'click:right', bogus: 'none', threeTap: 'x' }), { twoTap: 'click:right' });
  assert.deepEqual(cleanBindings(GESTURES, null), {});
  assert.equal(describe('mac:missionControl'), 'Mission Control (⌃↑)');
  assert.equal(describe('click:right'), 'Right click');
  assert.equal(describe('whatever'), 'Nothing');
});

test('the editor can say when two gestures do the same thing', () => {
  const chosen = { twoTap: 'click:right' };
  assert.deepEqual(sameAs(GESTURES, chosen, 'twoTap'), ['longPress']);
  assert.deepEqual(sameAs(GESTURES, chosen, 'longPress'), ['twoTap']);
  assert.deepEqual(sameAs(GESTURES, {}, 'twoTap'), [], '"nothing" twice is no clash');
});

test('a click binding as touch actions: a double click is two clicks in the same place', () => {
  assert.deepEqual(clicksFor('click:right', 5, 6), [{ a: 'click', b: 2, n: 1, x: 5, y: 6 }]);
  assert.deepEqual(clicksFor('click:middle', 5, 6), [{ a: 'click', b: 1, n: 1, x: 5, y: 6 }]);
  assert.deepEqual(clicksFor('click:double', 5, 6).map(c => c.n), [1, 2]);
});

test('shortcuts: a key with its modifiers, written as this keyboard writes it, and never one that would eat typing', () => {
  assert.equal(comboOf({ code: 'KeyT', ctrlKey: true, altKey: true, shiftKey: true }), 'Ctrl+Alt+Shift+KeyT');
  assert.equal(comboOf({ code: 'ShiftLeft', shiftKey: true }), null);
  assert.equal(comboLabel('Ctrl+Alt+Shift+KeyT', { apple: true }), '⌃⌥⇧T');
  assert.equal(comboLabel('Ctrl+Alt+Shift+KeyT'), 'Ctrl+Alt+Shift+T');
  assert.equal(comboLabel('Meta+Digit1'), 'Win+1');
  assert.ok(comboProblem('KeyA'));
  assert.ok(comboProblem('Shift+KeyA'));
  assert.equal(comboProblem('Ctrl+KeyA'), null);
  assert.ok(comboWarning('Meta+KeyC'), 'one modifier: probably the Mac’s own shortcut too');
  assert.equal(comboWarning('Ctrl+Alt+KeyC'), null);
});

test('saved shortcuts: each combo once, no clicks, nothing that eats typing; none saved means the usual two', () => {
  assert.deepEqual(hotkeysOf(null), HOTKEY_DEFAULTS);
  assert.deepEqual(hotkeysOf([]), [], 'all removed stays removed');
  assert.deepEqual(cleanHotkeys([
    { combo: 'Ctrl+Alt+KeyF', to: 'act:fullscreen' }, { combo: 'Ctrl+Alt+KeyF', to: 'act:sound' },
    { combo: 'KeyQ', to: 'act:sound' }, { combo: 'Ctrl+Alt+KeyR', to: 'click:right' }, { combo: 'Ctrl+Alt+KeyM', to: 'mac:missionControl' },
  ]), [{ combo: 'Ctrl+Alt+KeyF', to: 'act:fullscreen' }, { combo: 'Ctrl+Alt+KeyM', to: 'mac:missionControl' }]);
});

test('the phone sheet’s buttons and the toolbar’s: as chosen, cleaned, or the usual ones', () => {
  assert.deepEqual(tilesOf(null), TILES);
  assert.deepEqual(tilesOf(['paste', 'keys', 'paste', 'nope', 'controls']), ['paste', 'keys', 'controls']);
  assert.deepEqual(barHideOf(['tbStats', 'tbBye', 'tbStats']), ['tbStats'], 'Disconnect always stays');
});

test('a setup copied to another device comes back the same, and anything else is refused', () => {
  const values = { gestures: { twoTap: 'click:right' }, hotkeys: [{ combo: 'Ctrl+Alt+KeyF', to: 'act:fullscreen' }], tiles: ['paste'],
    keysBar: ['esc'], swipe: 'tabs', quality: 'sharp', backupName: 'secret-ish', tbEdge: 'left' };
  const code = exportCode(values);
  assert.match(code, /^perch-controls-1:[A-Za-z0-9_-]+$/);
  const back = importCode(`  here you go: ${code}\n`);
  assert.deepEqual(back, { gestures: values.gestures, hotkeys: values.hotkeys, tiles: values.tiles, keysBar: values.keysBar, swipe: 'tabs' });
  assert.ok(Object.keys(back).every(k => SHARED.includes(k)), 'only controls travel, nothing else from this device');
  assert.equal(importCode('hello'), null);
  assert.equal(importCode('perch-controls-1:%%%'), null);
  assert.equal(importCode(`perch-controls-1:${Buffer.from('[1,2]').toString('base64url')}`), null);
});
