// Game controls (site/js/viewer/gamepad.js) and the shortcut ring's layout (site/js/viewer/ring.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stickDirections, stickSpeed, keyChanges, keyMessages, bindingName, bindingTitle, cleanBinding, cleanControl, cleanLayout,
  cleanLayouts, TEMPLATES, fromTemplate, duplicate, layoutCode, layoutFromCode, freeName, newControl, keySetOf, KEY_SETS,
  KEY_GROUPS, MAX_LAYOUTS, MAX_CONTROLS, DEAD,
} from '../../site/js/viewer/gamepad.js';
import { fan, aimed } from '../../site/js/viewer/ring.js';
import { ringOf, ringKeyLook, RING, RING_MAX, RING_CHOICES, ACTIONS, tilesOf } from '../../site/js/viewer/actions.js';
import { SHIFT, CTRL, META } from '../../site/js/viewer/keys.js';
import { exportCode, importCode } from '../../site/js/viewer/bindings.js';

const UP = 0, LEFT = 1, DOWN = 2, RIGHT = 3;
const sorted = a => [...a].sort();

test('a thumb trembling on the edge between two directions, or of the middle, keeps what it pressed', () => {
  const at = (deg, r = 1) => [Math.cos(deg * Math.PI / 180) * r, Math.sin(deg * Math.PI / 180) * r];
  let was = [], changes = 0;
  for (let i = 0; i < 40; i++) {
    const now = stickDirections(...at(-67.5 + (i % 2 ? 2 : -2)), DEAD, was);
    if (now.join() !== was.join()) changes++;
    was = now;
  }
  assert.equal(changes, 1, 'the first press only');
  assert.deepEqual(stickDirections(...at(-60), DEAD, [UP]), [UP, RIGHT].sort(), 'clearly past it: the next');
  assert.deepEqual(stickDirections(...at(178), DEAD, [LEFT]), [LEFT]);
  assert.deepEqual(stickDirections(...at(-178), DEAD, [LEFT]), [LEFT], 'where the angle starts again');
  assert.deepEqual(stickDirections(...at(0, DEAD * 0.9), DEAD, [RIGHT]), [RIGHT]);
  assert.deepEqual(stickDirections(...at(0, DEAD * 0.8), DEAD, [RIGHT]), []);
  assert.deepEqual(stickDirections(...at(90), DEAD, [RIGHT]), [DOWN], 'straight to another');
});

test('a stick presses the direction it leans, both keys on a diagonal, nothing in the middle', () => {
  assert.deepEqual(stickDirections(0, 0), []);
  assert.deepEqual(stickDirections(DEAD * 0.9, 0), [], 'a thumb resting near the middle presses nothing');
  assert.deepEqual(stickDirections(1, 0), [RIGHT]);
  assert.deepEqual(stickDirections(-1, 0), [LEFT]);
  assert.deepEqual(stickDirections(0, -1), [UP], 'y grows downwards: up is negative');
  assert.deepEqual(stickDirections(0, 1), [DOWN]);
  assert.deepEqual(sorted(stickDirections(0.7, -0.7)), sorted([UP, RIGHT]));
  assert.deepEqual(sorted(stickDirections(-0.7, -0.7)), sorted([UP, LEFT]));
  assert.deepEqual(sorted(stickDirections(-0.7, 0.7)), sorted([DOWN, LEFT]));
  assert.deepEqual(sorted(stickDirections(0.7, 0.7)), sorted([DOWN, RIGHT]));
  // Mostly up, a little to the side: still straight up (each of the eight slices is 45°).
  assert.deepEqual(stickDirections(0.3, -1), [UP]);
  // Every angle all the way round presses one or two neighbouring keys.
  for (let a = -Math.PI; a <= Math.PI; a += 0.01) {
    const d = stickDirections(Math.cos(a), Math.sin(a));
    assert.ok(d.length === 1 || d.length === 2, `angle ${a}`);
    if (d.length === 2) assert.ok(!(d.includes(UP) && d.includes(DOWN)) && !(d.includes(LEFT) && d.includes(RIGHT)), 'never opposite keys');
  }
});

test('a mouse stick moves slowly near the middle and fastest at the edge, in the direction it leans', () => {
  assert.deepEqual(stickSpeed(0.05, 0), { x: 0, y: 0 });
  const half = stickSpeed(0.6, 0), full = stickSpeed(1, 0);
  assert.ok(half.x > 0 && half.x < full.x, `${half.x} < ${full.x}`);
  assert.ok(Math.abs(full.x - 14) < 1e-9, 'top speed at the edge');
  const diag = stickSpeed(-0.7, 0.7);
  assert.ok(diag.x < 0 && diag.y > 0 && Math.abs(diag.x + diag.y) < 1e-9);
  assert.ok(Math.hypot(stickSpeed(3, 4).x, stickSpeed(3, 4).y) <= 14 + 1e-9, 'leaning past the edge is the edge');
});

test('only the keys that change are sent', () => {
  assert.deepEqual(keyChanges([], ['KeyW']), { down: ['KeyW'], up: [] });
  assert.deepEqual(keyChanges(['KeyW'], ['KeyW', 'KeyD']), { down: ['KeyD'], up: [] });
  assert.deepEqual(keyChanges(['KeyW', 'KeyD'], ['KeyD']), { down: [], up: ['KeyW'] });
  assert.deepEqual(keyChanges(['KeyW'], []), { down: [], up: ['KeyW'] });
});

test('a key with modifiers: the modifiers go down first and come up last', () => {
  assert.deepEqual(keyMessages({ k: 'KeyW' }, true), [{ t: 'k', c: 'KeyW', k: 'w', d: true, m: 0 }]);
  assert.deepEqual(keyMessages({ k: 'Space' }, false), [{ t: 'k', c: 'Space', k: ' ', d: false, m: 0 }]);
  const down = keyMessages({ k: 'KeyZ', m: META | SHIFT }, true);
  assert.deepEqual(down.map(m => [m.c, m.d, m.m]), [['MetaLeft', true, META], ['ShiftLeft', true, META | SHIFT], ['KeyZ', true, META | SHIFT]]);
  const up = keyMessages({ k: 'KeyZ', m: META | SHIFT }, false);
  assert.deepEqual(up.map(m => [m.c, m.d, m.m]), [['KeyZ', false, META | SHIFT], ['ShiftLeft', false, META], ['MetaLeft', false, 0]]);
  assert.deepEqual(keyMessages({ b: 0 }, true), [], 'mouse buttons are sent by the page (they need the pointer’s place)');
});

test('what a control presses, named short on it and in full for a screen reader', () => {
  assert.equal(bindingName({ k: 'KeyW' }), 'W');
  assert.equal(bindingName({ k: 'Digit3' }), '3');
  assert.equal(bindingName({ k: 'Space' }), 'Space');
  assert.equal(bindingName({ k: 'ArrowLeft' }), '←');
  assert.equal(bindingName({ k: 'KeyC', m: CTRL }), 'Ctrl+C');
  assert.equal(bindingName({ k: 'MetaLeft' }), '⌘');
  assert.equal(bindingName({ k: 'MetaLeft' }, { win: true }), 'Win');
  assert.equal(bindingName({ b: 0 }), 'Click');
  assert.equal(bindingName({ b: 2 }), 'Right');
  assert.equal(bindingName({ w: 1 }), 'Wheel ↓');
  assert.equal(bindingTitle({ b: 2 }), 'Right click');
  assert.equal(bindingTitle({ w: -1 }), 'Scroll up one notch');
  // Every key offered in the chooser has a name that isn't its raw code (KeyQ, Digit1…).
  for (const g of KEY_GROUPS) for (const to of g.items) assert.doesNotMatch(bindingName(to), /^(Key|Digit)/, JSON.stringify(to));
});

test('saved bindings, controls and layouts are cleaned: nothing odd from storage or a pasted code gets through', () => {
  assert.deepEqual(cleanBinding({ k: 'KeyW' }), { k: 'KeyW' });
  assert.deepEqual(cleanBinding({ k: 'KeyW', m: 0 }), { k: 'KeyW' });
  assert.deepEqual(cleanBinding({ k: 'KeyW', m: 1 | 64 }), { k: 'KeyW', m: 1 }, 'only the four modifier bits');
  assert.deepEqual(cleanBinding({ b: 2 }), { b: 2 });
  assert.equal(cleanBinding({ b: 5 }), null);
  assert.equal(cleanBinding({ k: '<script>' }), null);
  assert.equal(cleanBinding({ k: 'Key W' }), null);
  assert.equal(cleanBinding('KeyW'), null);
  assert.deepEqual(cleanBinding({ w: -1 }), { w: -1 });

  assert.equal(cleanControl({ kind: 'laser' }), null);
  const b = cleanControl({ kind: 'button', x: 2, y: -1, s: 9, to: { k: 'nope nope' }, label: '  A very long label indeed  ', toggle: 'yes' });
  assert.equal(b.x, 1);
  assert.equal(b.y, 0);
  assert.equal(b.s, 0.6);
  assert.deepEqual(b.to, { k: 'Space' }, 'a bad binding becomes Space rather than nothing');
  assert.equal(b.label, 'A very long ');
  assert.equal(b.toggle, undefined, 'only true turns a toggle on');
  const st = cleanControl({ kind: 'stick', keys: ['KeyW', 'KeyA'] });
  assert.deepEqual(st.keys, KEY_SETS.wasd, 'four keys, or the usual ones');
  assert.deepEqual(cleanControl({ kind: 'stick', keys: ['KeyI', '', 'KeyK', 'KeyL'] }).keys, ['KeyI', '', 'KeyK', 'KeyL'], 'a direction may press nothing');
  assert.equal(cleanControl({ kind: 'stick', mouse: true, keys: KEY_SETS.wasd }).keys, undefined);
  assert.deepEqual(cleanControl({ kind: 'dpad' }).keys, KEY_SETS.arrows);

  const l = cleanLayout({ name: '', rest: 'fly', look: 99, alpha: -1, controls: [{ kind: 'button', id: 'a' }, { kind: 'button', id: 'a' }, null, { kind: 'x' }] });
  assert.equal(l.name, 'My controls');
  assert.equal(l.rest, 'touch');
  assert.equal(l.look, 4);
  assert.equal(l.alpha, 0.15);
  assert.equal(l.controls.length, 2);
  assert.notEqual(l.controls[0].id, l.controls[1].id, 'no two controls share an id');
  assert.equal(cleanLayout({ controls: Array.from({ length: 99 }, () => ({ kind: 'button' })) }).controls.length, MAX_CONTROLS);
  assert.deepEqual(cleanLayouts('nope'), []);
  assert.equal(cleanLayouts(Array.from({ length: 50 }, () => ({}))).length, MAX_LAYOUTS);
  const two = cleanLayouts([{ id: 'x' }, { id: 'x' }]);
  assert.notEqual(two[0].id, two[1].id);
});

test('every template makes a clean layout with every control on screen, and none under the bird at the top right', () => {
  for (const t of TEMPLATES) {
    const l = fromTemplate(t.id);
    assert.deepEqual(cleanLayout(l), l, `${t.id} is already clean`);
    for (const c of l.controls) {
      assert.ok(c.x > 0 && c.x < 1 && c.y > 0 && c.y < 1, `${t.id}: ${JSON.stringify(c)}`);
      // The bird and the keyboard button under it go to the top of the right edge while the controls are on.
      assert.ok(!(c.x > 0.86 && c.y < 0.4), `${t.id}: a control under the bird: ${JSON.stringify(c)}`);
    }
    assert.ok(t.about.length > 20, 'says what it is for');
  }
  assert.equal(fromTemplate('firstPerson').rest, 'look', 'first-person: drag anywhere to look');
  assert.equal(fromTemplate('nope').controls.length, 0, 'an unknown template is the empty one');
});

test('names are never taken twice; a copy is a new layout with new ids', () => {
  const a = fromTemplate('racing');
  const b = fromTemplate('racing', [a]);
  assert.equal(a.name, 'Racing');
  assert.equal(b.name, 'Racing 2');
  assert.equal(freeName('Racing', [a, b]), 'Racing 3');
  const d = duplicate(a, [a, b]);
  assert.equal(d.name, 'Racing copy');
  assert.notEqual(d.id, a.id);
  assert.ok(d.controls.every((c, i) => c.id !== a.controls[i].id && c.x === a.controls[i].x));
  d.controls[0].x = 0.42;
  assert.notEqual(a.controls[0].x, 0.42, 'changing the copy leaves the first alone');
});

test('a new control lands near the middle, not on top of the last one', () => {
  const l = fromTemplate('blank');
  for (let i = 0; i < 5; i++) l.controls.push(newControl('button', l));
  const spots = new Set(l.controls.map(c => `${c.x},${c.y}`));
  assert.equal(spots.size, 5);
  assert.equal(newControl('mouse', l).mouse, true);
  assert.equal(newControl('nope', l), null);
});

test('a layout copied as a code comes back the same on the other device, with fresh ids', () => {
  const l = fromTemplate('firstPerson');
  l.controls[0].label = 'Walk';
  const code = layoutCode(l);
  assert.match(code, /^perch-game-1:[A-Za-z0-9_-]+$/);
  const back = layoutFromCode(`here you go: ${code} have fun`, []);
  const strip = x => ({ ...x, id: '', controls: x.controls.map(c => ({ ...c, id: '' })) });
  assert.deepEqual(strip(back), strip(l));
  assert.notEqual(back.id, l.id);
  assert.equal(layoutFromCode(code, [l]).name, 'Move and look 2', 'pasted twice: two layouts');
  assert.equal(layoutFromCode('perch-game-1:!!!'), null);
  assert.equal(layoutFromCode('hello'), null);
  assert.equal(layoutFromCode(`perch-game-1:${btoa('[1,2]')}`), null);
});

test('the four keys of a stick are named by their set', () => {
  assert.equal(keySetOf(KEY_SETS.wasd), 'wasd');
  assert.equal(keySetOf(KEY_SETS.arrows), 'arrows');
  assert.equal(keySetOf(['KeyW', 'KeyA', 'KeyS', 'KeyF']), 'custom');
  assert.equal(keySetOf(undefined), 'custom');
});

test('game layouts and the ring travel in the controls code with the rest', () => {
  const pads = [fromTemplate('racing')];
  const back = importCode(exportCode({ pads, ring: ['game', 'sound'] }));
  assert.deepEqual(back.pads, pads);
  assert.deepEqual(back.ring, ['game', 'sound']);
});

test('the shortcut ring: the usual ones, at most eight, only real actions', () => {
  assert.deepEqual(ringOf(null), RING);
  assert.ok(RING.length <= RING_MAX);
  assert.deepEqual(ringOf(['sound', 'sound', 'nope', 'game']), ['sound', 'game']);
  assert.equal(ringOf(RING_CHOICES).length, RING_MAX);
  const ids = new Set(ACTIONS.map(a => a.id));
  for (const id of RING_CHOICES) assert.ok(ids.has(id), id);
  assert.ok(tilesOf(null).includes('game'), 'the phone sheet has the game controls');
});

test('the ring fans out toward the middle of the screen, every item on screen and none touching another', () => {
  const W = 844, H = 390, item = 56;
  const cases = [[W - 40, H / 2], [W - 40, H - 40], [W - 40, 40], [40, H / 2], [40, H - 40], [W / 2, H - 40]];
  for (const [x, y] of cases) {
    for (const n of [1, 3, 5, 8]) {
      const s = fan(n, x, y, W, H, { item });
      assert.equal(s.length, n);
      for (const p of s) {
        assert.ok(p.x >= item / 2 && p.x <= W - item / 2 && p.y >= item / 2 && p.y <= H - item / 2, `on screen: ${n} at ${x},${y}: ${JSON.stringify(p)}`);
        assert.ok(Math.hypot(p.x - x, p.y - y) >= item, 'clear of the bird');
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const d = Math.hypot(s[i].x - s[j].x, s[i].y - s[j].y);
        assert.ok(d >= item * 0.9, `${n} at ${x},${y}: items ${i} and ${j} are ${d.toFixed(0)} px apart`);
      }
    }
  }
  // At the right edge, the fan opens to the left.
  assert.ok(fan(5, W - 40, H / 2, W, H).every(p => p.x < W - 40));
  assert.deepEqual(fan(0, 0, 0, W, H), []);
});

test('sliding toward an item picks it; near the bird, or far from every item, picks none', () => {
  const spots = [{ x: 100, y: 0 }, { x: 0, y: 100 }];
  assert.equal(aimed(spots, 0, 0, 10, 5), -1, 'still on the bird');
  assert.equal(aimed(spots, 0, 0, 90, 10), 0);
  assert.equal(aimed(spots, 0, 0, 10, 90), 1);
  assert.equal(aimed(spots, 0, 0, 400, 400), -1, 'far from both');
});

test('the wheel: Mac shortcuts can go on it, and changing it keeps each button once', async () => {
  const { place, swap, layout } = await import('../../site/js/viewer/ring-editor.js');
  const { findShortcut, CATALOG } = await import('../../site/js/viewer/shortcuts.js');
  assert.deepEqual(ringOf(['mac:copy', 'mac:nope', 'mac:scrollUp', 'mac:c:⌘KeyK', 'mac:', 7, 'game', 'mac:copy']), ['mac:copy', 'mac:c:⌘KeyK', 'game']);
  assert.deepEqual(ringKeyLook(findShortcut('missionControl')), { mark: '⌃↑', label: 'Mission Control' });
  assert.deepEqual(ringKeyLook(findShortcut('copy')), { mark: '⌘C', label: 'Copy' });
  for (const s of CATALOG) assert.ok(ringKeyLook(s).mark && ringKeyLook(s).label, s.id);
  assert.deepEqual(place(['a', 'b', 'c'], 1, 'x', 8), ['a', 'x', 'c']);
  assert.deepEqual(place(['a', 'b', 'c'], 0, 'c', 8), ['c', 'b', 'a'], 'already on it: they change places');
  assert.deepEqual(place(['a', 'b'], 2, 'x', 8), ['a', 'b', 'x'], 'added');
  assert.deepEqual(place(['a', 'b'], 2, 'x', 2), ['a', 'b'], 'full');
  assert.deepEqual(place(['a', 'b'], 2, 'a', 8), ['a', 'b'], 'once');
  assert.deepEqual(swap(['a', 'b', 'c'], 0, 2), ['c', 'b', 'a']);
  // The panel: on screen, clear of the wheel, and big enough to use, wherever the bird is, on small and large phones.
  for (const [w, h] of [[390, 844], [844, 390], [375, 667], [667, 375], [430, 932]]) {
    for (const x of [40, w - 40]) for (const y of [40, h / 2, h - 110]) for (const n of [1, 6, 8]) {
      const { y: at, spots, rect: r } = layout(n, x, y, w, h);
      if (h > 800) assert.equal(at, y, 'around the bird itself where there is room');
      const where = `${w}x${h}, bird ${x},${y}, ${n} buttons: ${JSON.stringify(r)}`;
      assert.ok(r.left >= 0 && r.top >= 0 && r.left + r.width <= w && r.top + r.height <= h, where);
      assert.ok(r.width >= 180 && r.height >= 130, where);
      for (const s of spots) assert.ok(s.x + 28 <= r.left || s.x - 28 >= r.left + r.width || s.y + 28 <= r.top || s.y - 28 >= r.top + r.height, where);
    }
  }
});
