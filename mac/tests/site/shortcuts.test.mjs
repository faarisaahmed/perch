// The keys bar's choices and touchpad swipes (site/js/viewer/shortcuts.js), and reaching the Mac's very edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATALOG, DEFAULT_BAR, FUNCTION_KEYS, makeCustom, makeSnippet, saveCustom, cleanRemap, ownKeyName, cleanCustom, cleanBar, findShortcut, toggleOnBar, modLabel, SwipeDetector, SWIPE,
} from '../../site/js/viewer/shortcuts.js';
import { SHORTCUTS, SHIFT, CTRL, ALT, META } from '../../site/js/viewer/keys.js';
import { toDisplay, edgesFor, CHROMEBOOK_BOTTOM_PX } from '../../site/js/viewer/coords.js';

test('the catalog: unique ids, and the old bar keys press what they always pressed', () => {
  assert.equal(new Set(CATALOG.map(s => s.id)).size, CATALOG.length);
  for (const id of DEFAULT_BAR) {
    const s = findShortcut(id);
    assert.ok(s, id);
    if (SHORTCUTS[id]) assert.deepEqual({ code: s.code, key: s.key, m: s.m }, SHORTCUTS[id], id);
  }
  assert.deepEqual(FUNCTION_KEYS, Array.from({ length: 12 }, (_, i) => `f${i + 1}`));
  const fq = findShortcut('forceQuit');
  assert.deepEqual([fq.code, fq.m], ['Escape', META | ALT]);
});

test('homemade shortcuts: made from the editor, cleaned when loaded', () => {
  const c = makeCustom('KeyK', META | SHIFT);
  assert.equal(c.label, '⇧⌘K');
  assert.equal(c.id, 'c:⇧⌘KeyK');
  assert.equal(makeCustom('F5', 0, 'Present').title, 'Present (F5)');
  assert.equal(makeCustom('NoSuchKey', 0), null);
  assert.equal(makeCustom('KeyA', 99), null);
  const saved = [{ code: 'KeyK', m: META | SHIFT, name: '' }, { code: 'KeyK', m: META | SHIFT }, { code: 'Bad', m: 0 }, null, { code: 'F5', m: 0, name: 'Present' }];
  assert.deepEqual(cleanCustom(saved).map(s => s.label), ['⇧⌘K', 'Present']);
  assert.deepEqual(cleanCustom('junk'), []);
  assert.equal(modLabel(CTRL | ALT | SHIFT | META), '⌃⌥⇧⌘');
});

test('the bar: unknown ids and repeats dropped; turning a key on adds it at the end', () => {
  const own = cleanCustom([{ code: 'KeyK', m: META }]);
  assert.deepEqual(cleanBar(['esc', 'esc', 'nope', 'c:⌘KeyK', 42], own), ['esc', 'c:⌘KeyK']);
  assert.deepEqual(cleanBar(undefined), DEFAULT_BAR);
  assert.deepEqual(cleanBar([]), [], 'an empty bar is a choice');
  assert.deepEqual(toggleOnBar(['a', 'b'], 'a', true), ['b', 'a']);
  assert.deepEqual(toggleOnBar(['a', 'b'], 'a', false), ['b']);
});

test('touchpad: a clear sideways swipe fires once; up-and-down scrolling passes through', () => {
  const d = new SwipeDetector();
  assert.deepEqual(d.wheel(0, 30, 0), { pass: true });
  const r = [];
  for (let i = 0; i < 10; i++) r.push(d.wheel(40, 2, 1000 + i * 16));
  assert.equal(r.filter(x => x.swipe).length, 1, 'once');
  assert.equal(r.find(x => x.swipe).swipe, 1, 'scrolling right is "next"');
  assert.ok(r.every(x => !x.pass), 'swallowed');
  // After a pause, a new gesture.
  const t = 1000 + 10 * 16 + SWIPE.GAP_MS + 1;
  let left = null;
  for (let i = 0; i < 10 && !left; i++) left = d.wheel(-40, 0, t + i * 16).swipe || null;
  assert.equal(left, -1);
  assert.deepEqual(new SwipeDetector().wheel(10, 30, 0), { pass: true }, 'mostly down: scrolling');
});

test('the last page pixels at the picture edge reach the Mac\'s very edge (for the Dock)', () => {
  const box = { left: 0, top: 0, width: 1366, height: 768 };
  // A 1920×1080 Mac shown 1366×768: the page's last row is 767.
  assert.ok(toDisplay(683, 767, box, 1920, 1080).y < 1);
  assert.equal(toDisplay(683, 767, box, 1920, 1080, undefined, 2).y, 1);
  assert.equal(toDisplay(0.5, 400, box, 1920, 1080, undefined, 2).x, 0);
  assert.equal(toDisplay(683, 400, box, 1920, 1080, undefined, 2).y, toDisplay(683, 400, box, 1920, 1080).y, 'the middle is unchanged');
});

test('a Chromebook: the Mac\'s bottom edge starts 18 page pixels up, so its Dock comes before the Chromebook\'s shelf', () => {
  const box = { left: 0, top: 0, width: 1366, height: 768 };
  const cros = edgesFor('Mozilla/5.0 (X11; CrOS x86_64 15917.71.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36');
  assert.deepEqual(cros, { left: 2, right: 2, top: 2, bottom: CHROMEBOOK_BOTTOM_PX });
  assert.equal(toDisplay(683, 768 - 17, box, 1920, 1080, undefined, cros).y, 1, '17 pixels above the bottom is the Mac\'s bottom');
  assert.ok(toDisplay(683, 768 - 30, box, 1920, 1080, undefined, cros).y < 1, 'higher up is not');
  assert.ok(toDisplay(683, 5, box, 1920, 1080, undefined, cros).y > 0, 'the top edge is as before');
  assert.ok(toDisplay(10, 400, box, 1920, 1080, undefined, cros).x > 0, 'and so are the sides');
  assert.equal(toDisplay(1, 400, box, 1920, 1080, undefined, cros).x, 0);
  // Anywhere else, as before: 2 pixels on every side.
  assert.equal(edgesFor('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'), 2);
  assert.ok(toDisplay(683, 768 - 17, box, 1920, 1080, undefined, edgesFor('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36')).y < 1);
});

test('text buttons: a steady id from the text, a short label, saved and cleaned with the homemade keys', () => {
  assert.equal(makeSnippet('   '), null);
  assert.equal(makeSnippet(42), null);
  const a = makeSnippet('me@example.com'), b = makeSnippet('me@example.com', 'Email');
  assert.equal(a.id, b.id);
  assert.match(a.id, /^t:[0-9a-f]{8}$/);
  assert.equal(a.label, 'me@example.…');
  assert.equal(b.label, 'Email');
  assert.equal(makeSnippet('a\r\nb').text, 'a\nb');
  const k = makeCustom('KeyK', META, 'Kill');
  const saved = saveCustom([k, b]);
  assert.deepEqual(saved, [{ code: 'KeyK', m: META, name: 'Kill' }, { text: 'me@example.com', name: 'Email' }]);
  const back = cleanCustom([...saved, { text: '' }, { text: 'me@example.com' }]);
  assert.deepEqual(back.map(s => s.id), [k.id, b.id]);
  assert.equal(findShortcut(b.id, back).text, 'me@example.com');
});

test('remapping: saved maps are cleaned; keys are named as on this keyboard', () => {
  assert.deepEqual(cleanRemap({ AltLeft: 'ControlLeft', CapsLock: '', KeyA: 'NotAKey', 'bad code!': 'KeyB', F1: 7 }), { AltLeft: 'ControlLeft', CapsLock: '' });
  assert.deepEqual(cleanRemap([1, 2]), {});
  assert.equal(ownKeyName('MetaLeft'), 'Search / Windows key');
  assert.equal(ownKeyName('MetaLeft', { apple: true }), '\u2318 Command');
  assert.equal(ownKeyName('AltRight'), 'Alt (right)');
  assert.equal(ownKeyName('KeyQ'), 'Q');
});
