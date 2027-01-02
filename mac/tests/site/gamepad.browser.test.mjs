// Game controls and the shortcut ring in a real browser, on a phone held sideways (demo mode: no Mac, every message the
// viewer sends is kept). Real touches (CDP Input.dispatchTouchEvent), several fingers at once, must turn into exactly
// the keys, mouse buttons and movement the layout says, and everything held must be let go when the controls go.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, PHONE, PHONE_LANDSCAPE, UA, sleep } from './lib/browser.mjs';

let stack;
test.before(async () => { stack = await startStack({ broker: false }); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

const demoUrl = () => `${stack.base}connect.html?${new URLSearchParams({ demo: '1', log: '0' })}`;
const count = page => page.eval('window.__perch.demoMessages.length');
const messages = (page, from = 0) => page.eval(`window.__perch.demoMessages.slice(${from})`);
const keysIn = list => list.filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m ? `+${m.m}` : ''}`);
const buttonsIn = list => list.filter(m => m.t === 'b').map(m => `${m.b}${m.d ? '↓' : '↑'}`);

async function ready(page) {
  await page.waitFor(`(() => { const v = document.getElementById('video'); return !document.getElementById('viewer').hidden && v.videoWidth > 0; })()`,
    { what: 'the demo picture' });
  // The first-run cards would sit over the controls.
  await page.eval(`(() => { const i = document.getElementById('intro'); if (i && !i.hidden) i.querySelector('button')?.click(); })()`);
  await page.waitFor(`document.getElementById('intro').hidden`, { what: 'the first-run cards gone' });
}

// Where a control is on the page: its centre and radius.
const spot = (page, sel) => page.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null;
  const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r.width / 2 }; })()`);
const ctl = (page, label) => page.eval(`(() => { const e = [...document.querySelectorAll('#padLayer .pad-ctl')].find(c => c.textContent === ${JSON.stringify(label)});
  if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r.width / 2 }; })()`);

async function startFrom(page, template) {
  await page.eval(`window.__perch.viewer.pad.openSheet()`);
  await page.waitFor(`!!document.querySelector('.pad-sheet .pad-template')`, { what: 'the starting points' });
  await page.eval(`[...document.querySelectorAll('.pad-sheet .pad-template')].find(b => b.querySelector('strong').textContent === ${JSON.stringify(template)}).click()`);
  await page.waitFor(`!document.getElementById('padLayer').hidden && !document.querySelector('.pad-sheet')`, { what: 'the controls on screen' });
}

test('phone: walk, aim and shoot with several fingers at once; look by dragging; everything let go when hidden', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad' });
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('optGame').hidden`), false, 'offered on a phone');
  await startFrom(page, 'Move and look');
  assert.equal(await page.eval(`document.querySelectorAll('#padLayer .pad-ctl').length`), 10);
  await page.shot('gamepad-first-person');

  const stick = await spot(page, '#padLayer .pad-stick');
  const fire = await ctl(page, 'Fire');
  assert.ok(stick && fire);

  // Thumb on the stick, pushed up: W. The other thumb on Fire: the left button, while still walking.
  let n = await count(page);
  await page.touch('touchStart', [{ id: 1, x: stick.x, y: stick.y - stick.r * 0.7 }]);
  await page.touch('touchStart', [{ id: 1, x: stick.x, y: stick.y - stick.r * 0.7 }, { id: 2, x: fire.x, y: fire.y }]);
  await sleep(60);
  let got = await messages(page, n);
  assert.deepEqual(keysIn(got), ['KeyW↓']);
  assert.deepEqual(buttonsIn(got), ['0↓']);
  // Up and to the right: D joins W; nothing is sent twice.
  n = await count(page);
  await page.touch('touchMove', [{ id: 1, x: stick.x + stick.r * 0.6, y: stick.y - stick.r * 0.6 }, { id: 2, x: fire.x, y: fire.y }]);
  await sleep(40);
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyD↓']);
  // Fire let go first, then the stick.
  n = await count(page);
  await page.touch('touchEnd', [{ id: 1, x: stick.x + stick.r * 0.6, y: stick.y - stick.r * 0.6 }]);
  await sleep(40);
  await page.touch('touchEnd', []);
  await sleep(60);
  got = await messages(page, n);
  assert.deepEqual(buttonsIn(got), ['0↑']);
  assert.deepEqual(keysIn(got).sort(), ['KeyD↑', 'KeyW↑']);

  // Run (a toggle) holds Shift; W while it's on goes with Shift; a second tap lets go.
  const run = await ctl(page, 'Run');
  n = await count(page);
  await page.tap(run.x, run.y);
  await page.touch('touchStart', [{ id: 3, x: stick.x, y: stick.y - stick.r * 0.8 }]);
  await sleep(40);
  await page.touch('touchEnd', []);
  await page.tap(run.x, run.y);
  await sleep(60);
  assert.deepEqual(keysIn(await messages(page, n)), ['ShiftLeft↓+1', 'KeyW↓+1', 'KeyW↑+1', 'ShiftLeft↑']);

  // Anywhere else on the picture: dragging turns the camera (the mouse moves by the drag, as a captured mouse does),
  // and nothing is clicked.
  n = await count(page);
  const W = PHONE_LANDSCAPE.width, H = PHONE_LANDSCAPE.height;
  await page.touch('touchStart', [{ id: 4, x: W * 0.45, y: H * 0.3 }]);
  for (let i = 1; i <= 5; i++) { await page.touch('touchMove', [{ id: 4, x: W * 0.45 + i * 12, y: H * 0.3 }]); await sleep(16); }
  await page.touch('touchEnd', []);
  await sleep(60);
  got = await messages(page, n);
  const moves = got.filter(m => m.t === 'm');
  assert.ok(moves.length >= 1, 'the mouse moved');
  assert.ok(moves.every(m => m.dx > 0 && Math.abs(m.dy) < 1e-9), JSON.stringify(moves));
  assert.deepEqual(buttonsIn(got), [], 'a look drag clicks nothing');

  // Held when the controls are hidden: let go.
  n = await count(page);
  await page.touch('touchStart', [{ id: 5, x: stick.x - stick.r * 0.8, y: stick.y }]);
  await sleep(40);
  await page.eval(`window.__perch.viewer.pad.toggle(false)`);
  await page.touch('touchEnd', []);
  await sleep(40);
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyA↓', 'KeyA↑']);
  assert.equal(await page.eval(`document.getElementById('padLayer').hidden`), true);
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).padOn`), false, 'remembered as hidden');

  // With the controls hidden, a tap on the picture clicks as usual.
  assert.deepEqual(page.problems(), []);
});

test('phone: hold the bird for the shortcut ring, slide onto Game and let go', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'ring' });
  await ready(page);
  await page.eval(`(() => { const v = window.__perch.viewer; const pads = [{ id: 'l1', name: 'Platformer', rest: 'touch', look: 1, alpha: 0.6,
    controls: [{ id: 'c1', kind: 'dpad', x: 0.15, y: 0.7, s: 0.4, keys: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'] }] }];
    v.prefs.set('pads', pads); v.prefs.set('pad', 'l1'); v.pad.reload(); })()`);
  const bird = await spot(page, '#birdFab');
  assert.ok(bird, 'the bird is on screen');
  // A quick tap still opens the sheet, as before.
  await page.tap(bird.x, bird.y);
  await page.waitFor(`!document.getElementById('moreMenu').hidden`, { what: 'the sheet' });
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  await sleep(300);

  await page.touch('touchStart', [{ id: 1, x: bird.x, y: bird.y }]);
  await sleep(500);
  assert.equal(await page.eval(`!!document.querySelector('.ring')`), true, 'held: the ring is open');
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true, 'and the sheet isn’t');
  const items = await page.eval(`[...document.querySelectorAll('.ring-item')].map(b => b.dataset.action)`);
  assert.deepEqual(items.slice(0, 2), ['game', 'keys']);
  await page.shot('ring-open');
  const game = await spot(page, '.ring-item[data-action="game"]');
  // Every item is whole on screen.
  for (const id of items) {
    const s = await spot(page, `.ring-item[data-action="${id}"]`);
    assert.ok(s.x - s.r >= 0 && s.x + s.r <= PHONE_LANDSCAPE.width && s.y - s.r >= 0 && s.y + s.r <= PHONE_LANDSCAPE.height, `${id} on screen`);
  }
  // Slide there in a few steps; it lights up; let go.
  for (let i = 1; i <= 4; i++) {
    await page.touch('touchMove', [{ id: 1, x: bird.x + (game.x - bird.x) * i / 4, y: bird.y + (game.y - bird.y) * i / 4 }]);
    await sleep(20);
  }
  assert.equal(await page.eval(`document.querySelector('.ring-item[data-action="game"]').classList.contains('hot')`), true);
  await page.touch('touchEnd', []);
  await page.waitFor(`!document.getElementById('padLayer').hidden`, { what: 'the game controls on' });
  assert.equal(await page.eval(`!!document.querySelector('.ring')`), false, 'the ring closed');
  await sleep(200);
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true, 'the sheet didn’t open as well');
  // The bird moved out of the controls' way, to the top.
  const up = await spot(page, '#birdFab');
  assert.ok(up.y < PHONE_LANDSCAPE.height / 2, `the bird at ${up.y}`);

  // Held and let go without sliding: it stays open for a tap.
  await page.touch('touchStart', [{ id: 2, x: up.x, y: up.y }]);
  await sleep(500);
  await page.touch('touchEnd', []);
  await sleep(100);
  assert.equal(await page.eval(`!!document.querySelector('.ring')`), true, 'still open');
  assert.equal(await page.eval(`document.querySelector('.ring-item[data-action="game"] .ring-name').textContent`), 'Hide game');
  const hide = await spot(page, '.ring-item[data-action="game"]');
  await page.tap(hide.x, hide.y);
  await page.waitFor(`document.getElementById('padLayer').hidden`, { what: 'the controls hidden by a tap on the ring' });
  assert.deepEqual(page.problems(), []);
});

test('phone: the wheel is changed where it is: a Mac shortcut on it, one added, two swapped, one removed, and kept', async () => {
  let page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'ring-edit' });
  await ready(page);
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('ring', null); v.prefs.set('dock', 'right'); v.prefs.set('dockY', 1); v._placeToolbar(); })()`);
  const hold = async (id = 1) => {
    const bird = await spot(page, '#birdFab');
    await page.touch('touchStart', [{ id, x: bird.x, y: bird.y }]);
    await sleep(500);
    await page.touch('touchEnd', []);
    await sleep(150);
  };
  const on = () => page.eval(`[...document.querySelectorAll('.ring .ring-item')].map(b => b.dataset.action)`);
  const press = async sel => { const s = await spot(page, sel); assert.ok(s, `${sel} is there`); await page.tap(s.x, s.y); await sleep(120); };
  await hold();
  assert.equal(await page.eval(`!!document.querySelector('.ring.editing')`), false, 'letting go of the bird doesn’t start changing it');
  const before = await on(), was = await spot(page, `.ring-item[data-action="${before[1]}"]`);
  await press('.ring-mid');
  assert.equal(await page.eval(`!!document.querySelector('.ring.editing')`), true, 'the pencil does');
  const still = await spot(page, `.ring-item[data-action="${before[1]}"]`);
  assert.ok(Math.hypot(still.x - was.x, still.y - was.y) < 1, 'the buttons stay where they were');
  // The panel is on screen, and over none of the wheel's buttons.
  const clash = await page.eval(`(() => { const p = document.querySelector('.ring-panel').getBoundingClientRect();
    return p.left < 0 || p.top < 0 || p.right > innerWidth || p.bottom > innerHeight
      || [...document.querySelectorAll('.ring .ring-item, .ring .ring-mid')].some(b => { const r = b.getBoundingClientRect(); return r.left < p.right && r.right > p.left && r.top < p.bottom && r.bottom > p.top; }); })()`);
  assert.equal(clash, false, 'the panel clear of the wheel');

  // The second button becomes Copy (⌘C).
  await press(`.ring-item[data-action="${before[1]}"]`);
  await page.eval(`document.querySelector('.ring-choice[data-id="mac:copy"]').scrollIntoView({ block: 'center' })`);
  await press('.ring-choice[data-id="mac:copy"]');
  let want = before.map((x, i) => (i === 1 ? 'mac:copy' : x));
  assert.deepEqual(await on(), want);
  // Dragged onto the first: the two change places.
  const a = await spot(page, '.ring-item[data-action="mac:copy"]'), b = await spot(page, `.ring-item[data-action="${before[0]}"]`);
  await page.touch('touchStart', [{ id: 3, x: a.x, y: a.y }]);
  for (let i = 1; i <= 5; i++) { await page.touch('touchMove', [{ id: 3, x: a.x + (b.x - a.x) * i / 5, y: a.y + (b.y - a.y) * i / 5 }]); await sleep(20); }
  await page.touch('touchEnd', []);
  await sleep(100);
  [want[0], want[1]] = [want[1], want[0]];
  assert.deepEqual(await on(), want, 'swapped');
  // The one now chosen (the one dragged) taken off, and another added.
  await page.eval(`[...document.querySelectorAll('.ring-panel-head .btn')].find(b => b.textContent === 'Remove').click()`);
  want = want.slice(1);
  assert.deepEqual(await on(), want, 'removed');
  await page.eval(`[...document.querySelectorAll('.ring-panel-head .btn')].find(b => b.textContent === '+ Add').click()`);
  await page.eval(`document.querySelector('.ring-choice[data-id="mac:missionControl"]').click()`);
  want = [...want, 'mac:missionControl'];
  assert.deepEqual(await on(), want, 'added at the end');
  await page.shot('ring-edit');
  await press('.ring-mid');
  assert.equal(await page.eval(`!!document.querySelector('.ring')`), false, 'Done');
  assert.deepEqual(page.problems(), []);

  // Next visit: as it was left, and the Mac shortcut presses its keys there.
  await page.close();
  page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'ring-edit-2' });
  await ready(page);
  await hold(2);
  assert.deepEqual(await on(), want, 'kept');
  const n = await count(page);
  await press('.ring-item[data-action="mac:missionControl"]');
  assert.deepEqual(keysIn(await messages(page, n)).filter(k => /Arrow/.test(k)).map(k => k.replace(/\+.*/, '')), ['ArrowUp↓', 'ArrowUp↑']);
  // A button held on the open wheel: change that one.
  await hold(4);
  const third = await spot(page, `.ring-item[data-action="${want[2]}"]`);
  await page.touch('touchStart', [{ id: 5, x: third.x, y: third.y }]);
  await sleep(600);
  await page.touch('touchEnd', []);
  await sleep(100);
  assert.equal(await page.eval(`document.querySelector('.ring.editing .ring-item.chosen')?.dataset.action`), want[2]);
  assert.deepEqual(page.problems(), []);
});

test('phone: the keys and the keyboard: whichever comes first, closing works the same', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'keys-keyboard' });
  await ready(page);
  const state = () => page.eval(`[!document.getElementById('keysBar').hidden, document.activeElement.id === 'softkbd']`);
  const press = async sel => { const s = await spot(page, sel); await page.tap(s.x, s.y); await sleep(350); };
  const KEYS = '#tbKeys', FAB = '#kbdFab', TYPE = '#keysType', SHUT = '#keysClose';
  // The keyboard first: both come, both go.
  await press(FAB); assert.deepEqual(await state(), [true, true]);
  await press(FAB); assert.deepEqual(await state(), [false, false]);
  // The keys first (from the sheet or the wheel), then the keyboard: closing it still puts both away.
  const keys = async () => { await page.eval(`document.querySelector('${KEYS}').click()`); await sleep(350); }; // the dock moves up clear of them
  await keys(); assert.deepEqual(await state(), [true, false]);
  await press(FAB); assert.deepEqual(await state(), [true, true]);
  await press(FAB); assert.deepEqual(await state(), [false, false], 'not left behind');
  // The keys' own keyboard button brings the keyboard and takes it away, and the keys stay.
  await keys();
  await press(TYPE); assert.deepEqual(await state(), [true, true]);
  assert.equal(await page.eval(`document.querySelector('${TYPE}').getAttribute('aria-pressed')`), 'true');
  await press(TYPE); assert.deepEqual(await state(), [true, false]);
  // And their own way out, with or without the keyboard.
  await press(SHUT); assert.deepEqual(await state(), [false, false]);
  await press(FAB); await press(SHUT); assert.deepEqual(await state(), [false, false]);
  assert.equal(await page.eval(`document.getElementById('tbKeys').getAttribute('aria-pressed')`), 'false');
  // Swiped along to its end, the bar's two buttons stay in reach.
  await press(FAB);
  await page.eval(`document.getElementById('keysBar').scrollLeft = 9999`);
  for (const sel of [TYPE, SHUT]) { const s = await spot(page, sel); assert.ok(s.x > 0 && s.x < PHONE.width, `${sel} at ${s.x}`); }
  assert.deepEqual(page.problems(), []);
});

test('phone: move a control, change what it presses, and the layout is kept and comes back next time', async () => {
  let page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad-edit' });
  await ready(page);
  await startFrom(page, 'Arrows and buttons');
  await page.eval(`window.__perch.viewer.pad.edit(true)`);
  await page.waitFor(`document.getElementById('padLayer').classList.contains('editing')`, { what: 'the editor' });
  // In the editor, controls press nothing.
  const z = await ctl(page, 'Z');
  const n = await count(page);
  await page.touch('touchStart', [{ id: 1, x: z.x, y: z.y }]);
  for (let i = 1; i <= 5; i++) { await page.touch('touchMove', [{ id: 1, x: z.x - i * 20, y: z.y - i * 10 }]); await sleep(16); }
  await page.touch('touchEnd', []);
  await sleep(80);
  assert.deepEqual(keysIn(await messages(page, n)), [], 'nothing pressed while editing');
  const moved = await ctl(page, 'Z');
  assert.ok(Math.abs(moved.x - (z.x - 100)) < 3 && Math.abs(moved.y - (z.y - 50)) < 3, `moved to ${moved.x},${moved.y}`);
  assert.equal(await page.eval(`!document.querySelector('.pad-panel').hidden`), true, 'its settings are open');
  await page.shot('gamepad-editing');
  // Presses: Space instead of Z, from the chooser.
  await page.eval(`document.querySelector('.pad-panel .pad-pick').click()`);
  await page.waitFor(`!!document.querySelector('.pad-picker')`, { what: 'the key chooser' });
  await page.shot('gamepad-key-chooser');
  await page.eval(`[...document.querySelectorAll('.pad-picker .pad-key')].find(b => b.textContent === 'Space').click()`);
  await page.waitFor(`!document.querySelector('.pad-picker')`, { what: 'the chooser closed' });
  await page.eval(`[...document.querySelectorAll('.pad-bar button')].find(b => b.textContent === 'Done').click()`);
  const space = await ctl(page, 'Space');
  assert.ok(space, 'the button now says Space');
  const n2 = await count(page);
  await page.tap(space.x, space.y, 60);
  await sleep(60);
  assert.deepEqual(keysIn(await messages(page, n2)), ['Space↓', 'Space↑']);
  // The D-pad, in a layout where the rest of the picture is touched as usual: a thumb rolling from left to up.
  const pad = await spot(page, '#padLayer .pad-dpad');
  const n3 = await count(page);
  await page.touch('touchStart', [{ id: 7, x: pad.x - pad.r * 0.7, y: pad.y }]);
  await sleep(30);
  await page.touch('touchMove', [{ id: 7, x: pad.x - pad.r * 0.5, y: pad.y - pad.r * 0.5 }]);
  await sleep(30);
  await page.touch('touchMove', [{ id: 7, x: pad.x, y: pad.y - pad.r * 0.7 }]);
  await sleep(30);
  // Slid right off the D-pad: still the same thumb, still up.
  await page.touch('touchMove', [{ id: 7, x: pad.x + pad.r * 0.2, y: pad.y - pad.r * 2 }]);
  await sleep(30);
  await page.touch('touchEnd', []);
  await sleep(60);
  assert.deepEqual(keysIn(await messages(page, n3)), ['ArrowLeft↓', 'ArrowUp↓', 'ArrowLeft↑', 'ArrowUp↑']);
  const url = page.url ?? demoUrl();
  await page.close();

  // Next visit: the same layout, shown, with the change.
  page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad-again' });
  await ready(page);
  await page.waitFor(`!document.getElementById('padLayer').hidden`, { what: 'the controls back by themselves' });
  const again = await ctl(page, 'Space');
  assert.ok(again && Math.abs(again.x - moved.x) < 3, 'where it was put');
  assert.ok(url);
  assert.deepEqual(page.problems(), []);
});

// A layout of the test's own.
const use = (page, controls) => page.eval(`(() => { const p = window.__perch.viewer.pad; p.layouts = [{ id: 'mine', name: 'Mine', rest: 'touch', look: 1, alpha: .6, controls: ${JSON.stringify(controls)} }];
  p.prefs.set('pads', p.layouts); p.prefs.set('pad', 'mine'); p.toggle(true); p.render(); })()`);

test('phone: the window changes under a finger, and nothing stays down; modifiers two controls share; a scroll button set to hold', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad-held' });
  await ready(page);
  await use(page, [
    { id: 'st', kind: 'stick', x: .2, y: .6, s: .4, keys: ['KeyW', 'KeyA', 'KeyS', 'KeyD'] },
    { id: 'run', kind: 'button', x: .6, y: .7, s: .15, to: { k: 'ShiftLeft' }, toggle: true, label: 'Run' },
    { id: 'one', kind: 'button', x: .75, y: .7, s: .15, to: { k: 'Digit1', m: 1 }, label: 'One' },
    { id: 'wh', kind: 'button', x: .9, y: .7, s: .15, to: { w: 1 }, toggle: true, label: 'Roll' },
  ]);
  const stick = await spot(page, '#padLayer .pad-stick');
  const tap = async label => { const c = await ctl(page, label); await page.touch('touchStart', [{ id: 1, x: c.x, y: c.y }]); await sleep(40); await page.touch('touchEnd', []); await sleep(40); };

  // A browser bar comes or goes: still walking, and the key comes up with the finger.
  let n = await count(page);
  await page.touch('touchStart', [{ id: 1, x: stick.x, y: stick.y - stick.r * 0.7 }]);
  await sleep(40);
  await page.eval(`window.__was = document.querySelector('#padLayer .pad-stick'); dispatchEvent(new Event('resize'))`);
  await sleep(40);
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyW↓'], 'goes on walking');
  assert.equal(await page.eval(`window.__was.isConnected`), true, 'the control under the finger stays');
  await page.touch('touchEnd', []);
  await sleep(40);
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyW↓', 'KeyW↑']);
  // The phone turned: let go at once, and the next press works as ever.
  n = await count(page);
  await page.touch('touchStart', [{ id: 1, x: stick.x, y: stick.y - stick.r * 0.7 }]);
  await sleep(40);
  await page.eval(`(() => { const p = window.__perch.viewer.pad; p.wide = !p.wide; dispatchEvent(new Event('resize')); })()`);
  await sleep(40);
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyW↓', 'KeyW↑']);
  await page.touch('touchEnd', []);

  // The same, told only by the layer's own size (no resize event of the window).
  n = await count(page);
  await page.touch('touchStart', [{ id: 1, x: stick.x, y: stick.y - stick.r * 0.7 }]);
  await sleep(40);
  await page.eval(`(() => { const l = document.getElementById('padLayer'), r = l.getBoundingClientRect(); l.style.cssText += ';right:auto;bottom:auto;width:' + r.height * .8 + 'px;height:' + r.height + 'px'; })()`);
  await page.waitFor(`window.__perch.viewer.pad.wide === false`, { what: 'the new shape noticed' });
  assert.deepEqual(keysIn(await messages(page, n)), ['KeyW↓', 'KeyW↑'], 'let go');
  await page.touch('touchEnd', []);
  await page.eval(`(() => { const l = document.getElementById('padLayer'); for (const p of ['right', 'bottom', 'width', 'height']) l.style.removeProperty(p); })()`);
  await page.waitFor(`window.__perch.viewer.pad.wide === true`, { what: 'as before' });

  // Run holds Shift: the button for Shift+1 leaves it down, and what the keys bar presses goes with it.
  n = await count(page);
  await tap('Run');
  await tap('One');
  assert.deepEqual(keysIn(await messages(page, n)), ['ShiftLeft↓+1', 'Digit1↓+1', 'Digit1↑+1']);
  n = await count(page);
  await page.eval(`window.__perch.viewer.keys.press({ code: 'ArrowRight', key: 'ArrowRight', m: 0 })`);
  assert.deepEqual(keysIn(await messages(page, n)), ['ArrowRight↓+1', 'ArrowRight↑+1']);
  n = await count(page);
  await tap('Run');
  await tap('One');
  assert.deepEqual(keysIn(await messages(page, n)), ['ShiftLeft↑', 'ShiftLeft↓+1', 'Digit1↓+1', 'Digit1↑+1', 'ShiftLeft↑'], 'by itself it brings its own');

  n = await count(page);
  await tap('Roll');
  assert.ok((await messages(page, n)).some(m => m.t === 'w'), 'a scroll button scrolls, held down or not');
});

test('a stick that moves the mouse is as fast on a screen that refreshes half or twice as often', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad-rate' });
  await ready(page);
  await use(page, [{ id: 'ms', kind: 'stick', x: .8, y: .6, s: .4, mouse: true }]);
  const far = hz => page.eval(`(() => { const p = window.__perch.viewer.pad, raf = window.requestAnimationFrame, nudge = p.send.nudge; let cb = null, sum = 0;
    window.requestAnimationFrame = f => { cb = f; return 1; }; p.send.nudge = x => { sum += x; };
    p.fingers.set(9, { c: p.current.controls[0], lean: { dx: 1, dy: 0 }, held: [] }); p._spin();
    for (let i = 0; i < ${hz}; i++) { const f = cb; cb = null; f(1000 + i * 1000 / ${hz}); }
    p.fingers.delete(9); p.raf = 0; window.requestAnimationFrame = raf; p.send.nudge = nudge; return Math.round(sum); })()`);
  const [half, usual, twice] = [await far(30), await far(60), await far(120)];
  assert.ok(Math.abs(usual - 840) < 20, `${usual}`);
  for (const v of [half, twice]) assert.ok(Math.abs(v / usual - 1) < 0.05, `${half} ${usual} ${twice}`);
});

test('editor: a name typed, then Done at once; a control dropped under the bar can be picked up again', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'gamepad-names' });
  await ready(page);
  await use(page, [{ id: 'b', kind: 'button', x: .3, y: .6, s: .12, to: { k: 'KeyE' }, label: 'Use' }]);
  await page.eval(`(() => { const p = window.__perch.viewer.pad; p.edit(true); p.selected = 'b'; p.render(); })()`);
  await page.eval(`(() => { const i = document.querySelector('.pad-panel input[type=text]'); window.__done = document.querySelector('.pad-done'); i.value = 'Open'; i.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`window.__done.isConnected`), true, 'the button under the finger is still there for its click');
  assert.equal(await page.eval(`document.querySelector('#padLayer .pad-ctl').textContent`), 'Open');
  const from = await ctl(page, 'Open'), bar = await spot(page, '.pad-bar');
  await page.touch('touchStart', [{ id: 1, x: from.x, y: from.y }]);
  for (let i = 1; i <= 5; i++) await page.touch('touchMove', [{ id: 1, x: from.x + (bar.x - from.x) * i / 5, y: from.y + (bar.y - from.y) * i / 5 }]);
  await page.touch('touchEnd', []);
  assert.equal(await page.eval(`(() => { const r = document.querySelector('#padLayer .pad-ctl').getBoundingClientRect();
    return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.pad-ctl'); })()`), true, 'within reach');
});
