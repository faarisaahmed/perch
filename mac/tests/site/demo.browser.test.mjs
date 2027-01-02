// Demo mode (connect.html?demo=1 on localhost): the viewer with a canvas test picture and no network. Real mouse,
// touch and keyboard events (CDP Input.*) must turn into exactly the protocol's input messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, DESKTOP, PHONE, PHONE_LANDSCAPE, UA, sleep } from './lib/browser.mjs';
import { toDisplay, followPan } from '../../site/js/viewer/coords.js';

let stack;
test.before(async () => { stack = await startStack({ broker: false }); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

const demoUrl = (params = {}) => `${stack.base}connect.html?${new URLSearchParams({ demo: '1', ...params })}`;

// Messages the viewer sent since `from` (an index into the demo's list).
const messages = (page, from = 0) => page.eval(`window.__perch.demoMessages.slice(${from})`);
const count = page => page.eval('window.__perch.demoMessages.length');

// Touchpad mode is on by default on a phone: tests of tapping right where the finger is turn it off, as in More.
const directTouch = page => page.eval(`(() => { const t = document.getElementById('optTouchpad'); t.checked = false;
  t.dispatchEvent(new Event('change')); })()`);
const PASTE_WAIT = 400; // viewer.js PASTE_WAIT_MS: how long ⌘V waits for the browser's paste event
const without = (list, ...types) => list.filter(m => !types.includes(m.t));

async function geometry(page) {
  return page.eval(`(() => { const b = document.getElementById('surface').getBoundingClientRect(); const v = document.getElementById('video');
    return { box: { left: b.left, top: b.top, width: b.width, height: b.height }, vw: v.videoWidth, vh: v.videoHeight,
      view: window.__perch.viewer.view }; })()`);
}

// Where the page should say (x, y) is on the Mac, from its own geometry: an independent check of the mapping.
async function expected(page, x, y) {
  const g = await geometry(page);
  return toDisplay(x, y, g.box, g.vw, g.vh, g.view);
}

// The tests of where things land on the Mac measure against the whole window: let the bar float over the picture.
async function floatingBar(page) {
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.values.tbAutoHide = true; v._placeToolbar(); })()`);
}

async function ready(page) {
  await page.waitFor(`(() => { const v = document.getElementById('video'); return !document.getElementById('viewer').hidden && v.videoWidth > 0 && v.readyState >= 2; })()`,
    { what: 'the demo picture' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(400);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'the picture is moving');
}

test('desktop: the viewer shows the test picture, with the toolbar', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('app').hidden`), true, 'sign-in screens are gone');
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('video')).objectFit`), 'contain');
  assert.equal(await page.eval(`document.getElementById('viewer').classList.contains('tb-on')`), true);
  assert.equal(await page.text('#tbName'), 'demo-mac-0000');
  assert.equal(await page.eval(`document.getElementById('tbDisplayWrap').hidden`), false, 'two displays: a picker');
  assert.equal(await page.eval(`document.getElementById('tbKeyboard').hidden`), true, 'no keyboard button on a desktop');
  assert.equal(await page.eval(`document.getElementById('kbdFab').hidden`), true, 'no floating keyboard button on a desktop');
  assert.equal(await page.eval(`document.getElementById('swapWrap').hidden`), true, 'this Chrome says Mac: no Ctrl/⌘ swap');
  await page.shot('viewer-demo-toolbar-desktop');
  // By default the toolbar stays put at the top, and the picture sits below it rather than under it.
  const tbBottom = await page.eval(`document.getElementById('toolbar').getBoundingClientRect().bottom`);
  const surfTop = await page.eval(`document.getElementById('surface').getBoundingClientRect().top`);
  assert.ok(Math.abs(tbBottom - surfTop) < 1.5, `picture starts below the bar (${tbBottom} vs ${surfTop})`);
  // Chosen to hide itself, the toolbar tucks itself away, and comes back when the mouse touches the very top.
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  await page.click('#optAutoHide');
  await page.click('#tbMore');
  assert.equal(await page.eval(`document.getElementById('surface').getBoundingClientRect().top`), 0, 'the picture fills the window again');
  await page.eval(`document.getElementById('surface').focus()`); // as after a click on the picture
  await page.mouse('mouseMoved', 640, 500);
  await page.waitFor(`!document.getElementById('viewer').classList.contains('tb-on')`, { timeoutMs: 8000, what: 'toolbar hidden' });
  await page.shot('viewer-demo-clean-desktop');
  await page.mouse('mouseMoved', 640, 10);
  await sleep(150);
  assert.equal(await page.eval(`document.getElementById('viewer').classList.contains('tb-on')`), false, 'near the top is not enough');
  await page.mouse('mouseMoved', 640, 1);
  await page.waitFor(`document.getElementById('viewer').classList.contains('tb-on')`, { what: 'toolbar back' });
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`); // the next tests start from the usual
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: capturing the mouse, as games do: the Mac\u2019s pointer moves by how far the mouse goes', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  assert.equal(await page.eval(`document.getElementById('tbCapture').hidden`), false);
  await page.eval(`window.__perch.viewer._showToolbar()`);
  // Start from a known place: the middle of the Mac's screen.
  const mid = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mid.x, y: mid.y });
  await page.click('#tbCapture');
  const real = await page.waitFor(`document.pointerLockElement === document.getElementById('surface')`, { what: 'pointer lock', timeoutMs: 3000 })
    .then(() => true, () => false);
  if (!real) {
    // Headless Chrome may refuse pointer lock: play the browser's part (as it would report a lock).
    await page.eval(`(() => { const s = document.getElementById('surface');
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('pointerlockchange')); })()`);
  }
  // The browser announces the lock a moment after granting it.
  await page.waitFor(`document.getElementById('viewer').classList.contains('captured')`, { what: 'the page noticing the capture' });
  assert.equal(await page.eval(`document.getElementById('tbCapture').getAttribute('aria-pressed')`), 'true');
  assert.ok(await page.eval(`!!document.querySelector('#banners [data-id="capture"]')`), 'the "Press Esc to let go" note');
  assert.match(await page.eval(`document.querySelector('#banners [data-id="capture"]').textContent`), /full screen/,
    'out of full screen it says the browser keeps shortcuts like Ctrl+W');
  const n = await count(page);
  // Movement only: the page's pointer stays put while the Mac's moves. A tenth of the picture to the right, then a
  // long way up past the top edge, where the position stops but the movement still counts.
  const shown = await page.eval(`window.__perch.viewer.pointer.shownSize()`);
  // As Chrome sends a move: a raw update at once, then the same move again at the next screen refresh (not sent twice).
  const move = (dx, dy) => page.eval(`(() => { const s = document.getElementById('surface');
    const init = { pointerType: 'mouse', bubbles: true, clientX: ${mid.x}, clientY: ${mid.y}, movementX: ${dx}, movementY: ${dy} };
    if ('onpointerrawupdate' in window) s.dispatchEvent(new PointerEvent('pointerrawupdate', init));
    s.dispatchEvent(new PointerEvent('pointermove', init)); })()`);
  await move(shown[0] / 10, 0);
  await sleep(80);
  await move(0, -shown[1]);
  await sleep(80);
  await page.eval(`document.getElementById('surface').dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true, button: 0, buttons: 1, clientX: 5, clientY: 5 }))`);
  await page.eval(`document.getElementById('surface').dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', bubbles: true, button: 0, clientX: 5, clientY: 5 }))`);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'the click' });
  const sent = (await messages(page, n)).filter(m => m.t === 'm' || m.t === 'b');
  const r = v => Math.round(v * 1000) / 1000;
  const moves = sent.filter(m => m.t === 'm');
  assert.deepEqual(moves.map(m => [r(m.x), r(m.y), r(m.dx), r(m.dy)]), [[0.6, 0.5, 0.1, 0], [0.6, 0, 0, -1]]);
  const clicks = sent.filter(m => m.t === 'b');
  assert.deepEqual(clicks.map(m => [r(m.x), r(m.y)]), [[0.6, 0], [0.6, 0]], 'clicks land where the Mac\u2019s pointer is, not under the hidden one');
  // Too fast (or slow)? More has the captured mouse's speed: at half, the same movement goes half as far.
  assert.equal(await page.eval(`document.getElementById('mouseSpeedWrap').hidden`), false);
  await page.eval(`(() => { const s = document.getElementById('optMouseSpeed'); s.value = '0.5'; s.dispatchEvent(new Event('input')); })()`);
  assert.equal(await page.text('#mouseSpeedValue'), '0.5×');
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  await page.shot('viewer-mouse-speed-menu');
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  const n2 = await count(page);
  await move(shown[0] / 10, shown[1] / 10);
  await page.waitFor(`window.__perch.demoMessages.slice(${n2}).some(m => m.t === 'm')`, { what: 'a slower move' });
  const slow = (await messages(page, n2)).find(m => m.t === 'm');
  assert.deepEqual([r(slow.x), r(slow.y), r(slow.dx), r(slow.dy)], [0.65, 0.05, 0.05, 0.05]);
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).mouseSpeed`), 0.5, 'remembered');
  if (real) {
    await page.eval(`document.exitPointerLock()`);
  } else {
    await page.eval(`delete document.pointerLockElement; document.dispatchEvent(new Event('pointerlockchange'))`);
  }
  await page.waitFor(`!document.getElementById('viewer').classList.contains('captured')`, { what: 'let go' });
  // Back to ordinary: positions follow the page's pointer again.
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: Esc that lets go of a captured mouse goes to the Mac too, nothing asks to capture again, and the option captures by a click', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  // Play the browser's part: a lock that's granted at once, and one that the browser lets go of by itself (Esc).
  await page.eval(`(() => { const s = document.getElementById('surface'); window.__locks = 0;
    const lock = on => { if (on) Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => s });
      else delete document.pointerLockElement; document.dispatchEvent(new Event('pointerlockchange')); };
    s.requestPointerLock = async () => { window.__locks++; lock(true); };
    document.exitPointerLock = () => lock(false);
    window.__browserLetsGo = () => lock(false); })()`);
  const surface = (type, extra = '') => page.eval(`document.getElementById('surface').dispatchEvent(new PointerEvent('${type}',
    { pointerType: 'mouse', bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 200${extra} }))`);
  const escs = list => list.filter(m => m.t === 'k' && m.c === 'Escape').map(m => m.d);
  await page.eval(`window.__perch.viewer._capture()`);
  await page.waitFor(`document.getElementById('viewer').classList.contains('captured')`, { what: 'captured' });

  // The browser lets go (Esc): the Mac gets an Esc press, and nothing over the picture pushes capturing again.
  let n = await count(page);
  await page.eval(`window.__browserLetsGo()`);
  await page.waitFor(`!document.getElementById('viewer').classList.contains('captured')`, { what: 'let go by the browser' });
  await sleep(200);
  assert.deepEqual(escs(await messages(page, n)), [true, false]);
  assert.equal(await page.eval(`document.querySelectorAll('#banners .banner').length`), 0, 'no offer to capture by a click');
  assert.equal(await page.eval(`window.__perch.viewer.prefs.get('captureOnClick')`), false, 'still off');
  // Turned on in More, a click on the picture captures.
  await page.eval(`(() => { const b = document.getElementById('optCaptureClick'); b.checked = true; b.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).captureOnClick`), true, 'remembered');

  // A click on the picture captures the mouse, and that's all it does: no click on the Mac.
  n = await count(page);
  await surface('pointerdown', ', buttons: 1');
  await surface('pointerup');
  await page.waitFor(`document.getElementById('viewer').classList.contains('captured')`, { what: 'captured by the click' });
  assert.equal(await page.eval('window.__locks'), 2);
  await sleep(80);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b'), []);

  // Perch letting go itself (the toolbar button) sends nothing; nor does a browser that passed the Esc on already.
  n = await count(page);
  await page.eval(`document.getElementById('tbCapture').click()`);
  await page.waitFor(`!document.getElementById('viewer').classList.contains('captured')`, { what: 'let go' });
  await page.eval(`window.__perch.viewer._capture()`);
  await page.eval(`(() => { window.__perch.viewer.escSeen = performance.now(); window.__browserLetsGo(); })()`);
  await sleep(200);
  assert.deepEqual(escs(await messages(page, n)), []);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('clipboard: paste this device’s text on the Mac, copy the Mac’s text here, and the fallback box', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  // A stand-in for this device's clipboard, so no real clipboard is read or written: it can say yes or no.
  await page.eval(`(() => {
    const c = window.__clip = { text: 'hello from this computer', refuse: false, written: [] };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: async () => { if (c.refuse) throw new DOMException('no', 'NotAllowedError'); return c.text; },
      writeText: async t => { if (c.refuse) throw new DOMException('no', 'NotAllowedError'); c.written.push(t); },
      write: async items => { if (c.refuse) throw new DOMException('no', 'NotAllowedError');
        for (const i of items) c.written.push(await (await i.getType('text/plain')).text()); },
    } });
  })()`);
  const menu = async id => { await page.eval(`window.__perch.viewer._showToolbar()`); await page.click('#tbMore'); await page.click(id); };
  let n = await count(page);
  await menu('#optPaste');
  await page.waitFor(`window.__perch.demoSession.clipboard === 'hello from this computer'`, { what: 'the text on the Mac' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'clip-set').map(m => [m.text, m.paste]), [['hello from this computer', true]]);
  await page.waitFor(`/Pasted on your Mac/.test(document.getElementById('banners').textContent)`, { what: '"Pasted on your Mac."' });

  // The browser won't read its clipboard: the box to paste into comes up, with "only the clipboard" too.
  await page.eval(`window.__clip.refuse = true`);
  await menu('#optPaste');
  await page.waitFor(`!document.getElementById('clipSheet').hidden`, { what: 'the paste box' });
  assert.equal(await page.eval(`document.activeElement.id`), 'clipText');
  await page.shot('viewer-demo-paste-box-desktop');
  await page.eval(`document.getElementById('clipText').value = 'just keep this'`);
  await page.click('#clipOnly');
  await page.waitFor(`window.__perch.demoSession.clipboard === 'just keep this' && document.getElementById('clipSheet').hidden`, { what: 'clipboard only' });
  assert.equal((await messages(page)).filter(m => m.t === 'clip-set').at(-1).paste, false);

  // Copy from the Mac: a button when the clipboard isn't shared (shared, copies come here by themselves).
  assert.equal(await page.eval(`document.getElementById('optCopy').hidden`), true, 'shared: no button needed');
  await page.eval(`(() => { const b = document.getElementById('optClipSync'); b.checked = false; b.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`document.getElementById('optCopy').hidden`), false);
  assert.match(await page.text('#clipModeHelp'), /Two clipboards/);
  await page.eval(`window.__clip.refuse = false; window.__perch.demoSession.clipboard = 'copied on the Mac — café'`);
  await menu('#optCopy');
  await page.waitFor(`window.__clip.written.length === 1`, { what: 'the Mac’s text on this device' });
  assert.deepEqual(await page.eval(`window.__clip.written`), ['copied on the Mac — café']);
  await page.waitFor(`/Copied from your Mac/.test(document.getElementById('banners').textContent)`, { what: '"Copied from your Mac."' });
  // ...and where the browser won't write it, the text is shown, selected, to copy by hand.
  await page.eval(`window.__clip.refuse = true`);
  await menu('#optCopy');
  await page.waitFor(`!document.getElementById('clipSheet').hidden`, { what: 'the text shown to copy' });
  assert.equal(await page.eval(`document.getElementById('clipText').value`), 'copied on the Mac — café');
  assert.deepEqual(await page.eval(`[document.getElementById('clipText').readOnly, document.getElementById('clipGo').hidden]`), [true, true]);
  await page.click('#clipClose');
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`); // sharing back on for the next tests
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('clipboard: ⌘V pastes this device’s picture or text on the Mac, and what’s copied on the Mac comes here', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await page.click(null, { x: 640, y: 400 });
  assert.equal(await page.eval(`document.getElementById('clipSyncWrap').hidden`), false);
  await page.waitFor(`window.__perch.demoSession.clipSync === true`, { what: 'the viewer asks for the Mac’s copies' });
  await page.eval(`(() => {
    const c = window.__clip = { written: [] };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      write: async items => { for (const i of items) c.written.push(i.types.slice().sort()); },
      writeText: async t => c.written.push(['text:' + t]),
    } });
    // ⌘V as the browser sees it, then (optionally) the browser's paste event with this device's clipboard.
    window.__pasteKey = (fill) => {
      const kd = new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', metaKey: true, bubbles: true, cancelable: true });
      document.body.dispatchEvent(kd);
      if (fill) {
        const dt = new DataTransfer();
        fill(dt);
        document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'v', code: 'KeyV', metaKey: true, bubbles: true, cancelable: true }));
      return kd.defaultPrevented;
    };
  })()`);
  const keys = async from => (await messages(page, from)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`);

  // A picture (bigger than one piece) on this device's clipboard.
  let n = await count(page);
  const prevented = await page.eval(`window.__pasteKey(dt => {
    const bytes = new Uint8Array(100 * 1024).map((_, i) => i % 251);
    dt.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
  })`);
  assert.equal(prevented, false, 'the browser’s paste is let through');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 4`, { what: '⌘V on the Mac' });
  const sent = await messages(page, n);
  const parts = sent.filter(m => m.t === 'clip-part');
  assert.equal(parts.length, 12, 'in small pieces, so a key gets in between');
  assert.deepEqual(sent.filter(m => m.t === 'clip-set').map(m => [m.paste, m.text, m.img?.mime]), [[false, undefined, 'image/png']]);
  assert.equal(await page.eval(`atob(window.__perch.demoSession.clipboardImage).length`), 100 * 1024);
  assert.deepEqual(await keys(n), ['MetaLeft↓8', 'KeyV↓8', 'KeyV↑8', 'MetaLeft↑0'], 'pasted after the picture arrived, V never sent early');
  await page.waitFor(`/Pasted from this device/.test(document.getElementById('banners').textContent)`, { what: '"Pasted from this device."' });

  // Text.
  n = await count(page);
  await page.eval(`window.__pasteKey(dt => dt.setData('text/plain', 'from the Chromebook'))`);
  await page.waitFor(`window.__perch.demoSession.clipboard === 'from the Chromebook'`, { what: 'the text on the Mac' });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 4`, { what: '⌘V' });

  // Nothing here, or no paste event at all: the Mac pastes its own clipboard.
  for (const fill of ['dt => {}', 'null']) {
    n = await count(page);
    await page.eval(`window.__pasteKey(${fill})`);
    await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 4`, { what: '⌘V' });
    assert.deepEqual((await messages(page, n)).filter(m => m.t.startsWith('clip')), []);
    assert.deepEqual(await keys(n), ['MetaLeft↓8', 'KeyV↓8', 'KeyV↑8', 'MetaLeft↑0']);
  }

  // Copied on the Mac (a picture and its text): onto this device's clipboard by itself.
  await page.eval(`(() => {
    const s = window.__perch.demoSession;
    s.onmessage({ t: 'clip-part', id: 'm1', i: 0, n: 1, data: btoa('not really a png') });
    s.onmessage({ t: 'clip', ok: true, text: 'caption', img: { id: 'm1', mime: 'image/png' }, auto: true });
  })()`);
  await page.waitFor(`window.__clip.written.length === 1`, { what: 'the Mac’s copy here' });
  assert.deepEqual(await page.eval(`window.__clip.written[0]`), ['image/png', 'text/plain']);
  await page.waitFor(`/Picture copied from your Mac/.test(document.getElementById('banners').textContent)`, { what: 'the note' });

  // The newest copy wins. Just copied on the Mac: ⌘V is the Mac's own paste (as copied there, formatting and all),
  // even with something else on this device's clipboard.
  const macOwn = async (fill, why) => {
    const from = await count(page);
    await page.eval(`window.__pasteKey(${fill})`);
    // The key itself goes to the Mac (⌘ went down before it, as the real key does).
    await page.waitFor(`window.__perch.demoMessages.slice(${from}).some(m => m.t === 'k' && m.c === 'KeyV' && !m.d && m.m === 8)`, { what: '⌘V' });
    await sleep(PASTE_WAIT + 50);
    assert.deepEqual((await messages(page, from)).filter(m => m.t.startsWith('clip')), [], why);
  };
  await macOwn(`dt => dt.setData('text/plain', 'older, on the Chromebook')`, 'the Mac copied last');
  // Back from elsewhere (where something may have been copied): this device's clipboard counts again, unless it's
  // still just the Mac's copy.
  await page.eval(`window.dispatchEvent(new Event('focus'))`);
  await macOwn(`dt => dt.setData('text/plain', 'caption')`, 'still the Mac\u2019s copy');
  n = await count(page);
  await page.eval(`window.__pasteKey(dt => dt.setData('text/plain', 'copied on the Chromebook since'))`);
  await page.waitFor(`window.__perch.demoSession.clipboard === 'copied on the Chromebook since'`, { what: 'the newer copy on the Mac' });

  // Turned off: the Mac is told, and ⌘V on the Mac is always the Mac's own clipboard.
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  await page.click('#optClipSync');
  await page.waitFor(`window.__perch.demoSession.clipSync === false`, { what: 'sharing off' });
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  await macOwn(`dt => dt.setData('text/plain', 'not shared')`, 'two clipboards');
  await page.eval(`localStorage.clear()`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('Chromebook: the Mac\'s Dock is reached a little above the bottom, before the Chromebook\'s own shelf comes up', async () => {
  const page = await openPage(stack, demoUrl(), { ua: UA.chromebook, name: 'chromebook-dock' });
  await ready(page);
  await floatingBar(page);
  const g = await geometry(page);
  const bottom = g.box.top + g.box.height;
  const moveTo = async (y, x = 640) => {
    const n = await count(page);
    await page.mouse('mouseMoved', x, y);
    await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'm')`, { what: 'a pointer move' });
    return (await messages(page, n)).filter(m => m.t === 'm').at(-1);
  };
  await moveTo(g.box.top + g.box.height / 2);
  assert.ok((await moveTo(bottom - 40)).y < 1, '40 pixels up is not yet the bottom');
  assert.equal((await moveTo(bottom - 12)).y, 1, '12 pixels up is the Mac\'s very bottom');
  // (Not the top: the bar comes over the picture there.) The sides are as narrow as before.
  const left = g.box.left + (g.box.width - g.vw * Math.min(g.box.width / g.vw, g.box.height / g.vh)) / 2;
  assert.ok((await moveTo(400, left + 12)).x > 0, 'the left edge is as narrow as before');
  assert.deepEqual(page.problems(), []);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  await page.close();
});

test('a video the phone stopped (a call, Siri, earphones taken out) starts again by itself, with its sound only when that is wanted', async () => {
  const page = await openPage(stack, demoUrl());
  const video = s => page.eval(`(() => { const v = document.getElementById('video'); return ${s}; })()`);
  const look = on => page.eval(`(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: '${on ? 'visible' : 'hidden'}' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
  const touch = () => page.eval(`document.dispatchEvent(new PointerEvent('pointerdown'))`);
  const now = () => video(`[v.paused, v.muted, document.getElementById('soundPrompt').hidden]`);
  const playing = () => page.waitFor(`!document.getElementById('video').paused`);
  await page.waitFor(`(() => { const v = document.getElementById('video'); return v.videoWidth > 0 && !v.paused; })()`);
  // (The test picture has no sound of its own; say it has.)
  await page.eval(`(() => { const v = window.__perch.viewer, s = v.video.srcObject; s.getAudioTracks = () => [{}]; v.ready.audio = true; v._setMuted(false); })()`);
  assert.deepEqual(await now(), [false, false, true]);

  // Stopped while the page shows: the phone gets time to do it; then the picture, and the sound after a tap.
  await video('v.pause()');
  await sleep(1500);
  assert.equal((await now())[0], true);
  await playing();
  assert.deepEqual(await now(), [false, true, false]);
  // Away and back: still not out of the speaker.
  await look(false); await video('v.pause()'); await look(true);
  await playing(); await sleep(100);
  assert.deepEqual(await now(), [false, true, false], 'sound that stopped waits to be asked for');
  await video(`document.getElementById('soundPrompt').click()`);
  assert.deepEqual(await now(), [false, false, true]);

  // Away and back with nothing else: as it was, also when the page is touched at once, or the pause is told late.
  for (const how of ['wait', 'touch', 'late']) {
    await look(false);
    if (how === 'late') { // (the pause is told after the page shows again)
      await page.eval(`(() => { document.getElementById('video').pause(); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
    } else {
      await video('v.pause()'); await sleep(50); await look(true);
    }
    if (how === 'touch') await touch();
    await playing(); await sleep(100);
    assert.deepEqual(await now(), [false, false, true], how);
    await sleep(1100);
  }
  // By the relay the phone stops the page's own sound too: a touch starts that, and the offer stays while the video is silent.
  await page.eval(`(() => { const v = window.__perch.viewer; v.session.media = { soundPaused: true, resume() {} }; v.video.pause(); })()`);
  await sleep(50); await touch(); await sleep(50);
  await page.eval(`window.__perch.viewer.session.media.soundPaused = false`);
  await sleep(700);
  assert.deepEqual(await now(), [false, true, false], 'by the relay');
  await page.eval(`window.__perch.viewer.session.media = undefined`);
  // A touch brings a stopped picture back at once; sound that was off is not offered.
  await page.eval(`(() => { const v = window.__perch.viewer; v._setMuted(true); v.mutedShown = true; })()`);
  await video('v.pause()'); await sleep(50); await touch(); await sleep(100);
  assert.deepEqual(await now(), [false, true, true]);
});

test('desktop: mouse moves, clicks, double clicks, right clicks and scrolling', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  let n = await count(page);
  await page.mouse('mouseMoved', 640, 400);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'm')`, { what: 'a pointer move' });
  const move = (await messages(page, n)).find(m => m.t === 'm');
  const want = await expected(page, 640, 400);
  assert.equal(move.channel, 'pointer');
  assert.deepEqual([move.x, move.y], [want.x, want.y]);
  assert.ok(Math.abs(move.x - 0.5) < 0.001 && Math.abs(move.y - 0.5) < 0.001, 'the middle of the window is the middle of the Mac');

  // A click near the left edge of the picture (inside the letterbox bars' neighbour).
  const g = await geometry(page);
  const pic = { x: g.box.left + (g.box.width - g.vw * Math.min(g.box.width / g.vw, g.box.height / g.vh)) / 2 };
  const cx = pic.x + 30, cy = 300;
  n = await count(page);
  await page.click(null, { x: cx, y: cy });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'button down and up' });
  const w = await expected(page, cx, cy);
  const clicks = (await messages(page, n)).filter(m => m.t === 'b');
  assert.deepEqual(clicks.map(({ channel, t, b, d, n: c, x, y }) => ({ channel, t, b, d, n: c, x, y })), [
    { channel: 'input', t: 'b', b: 0, d: true, n: 1, x: w.x, y: w.y },
    { channel: 'input', t: 'b', b: 0, d: false, n: 1, x: w.x, y: w.y },
  ]);

  // Double click: the second press carries count 2.
  n = await count(page);
  await page.click(null, { x: 700, y: 450, clickCount: 1 });
  await page.click(null, { x: 700, y: 450, clickCount: 2 });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 4`, { what: 'double click' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b').map(m => `${m.d ? '↓' : '↑'}${m.n}`), ['↓1', '↑1', '↓2', '↑2']);

  // Right click: button 2, and the browser's own menu doesn't open.
  n = await count(page);
  await page.eval(`(() => { window.__menuPrevented = new Promise(r => document.getElementById('surface').addEventListener('contextmenu', e => r(e.defaultPrevented), { once: true })); })()`);
  await page.click(null, { x: 500, y: 300, button: 'right' });
  assert.equal(await page.eval(`window.__menuPrevented`), true);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b').map(m => [m.b, m.d]), [[2, true], [2, false]]);

  // Scrolling: pixel deltas, one message per frame.
  n = await count(page);
  await page.mouse('mouseWheel', 640, 400, { deltaX: 0, deltaY: 120 });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'a scroll' });
  const wheel = (await messages(page, n)).find(m => m.t === 'w');
  assert.equal(wheel.channel, 'input');
  assert.equal(wheel.dy, 120);
  assert.equal(wheel.dx, 0);
  assert.ok(Math.abs(wheel.x - 0.5) < 0.001);

  // Scroll speed, from More: at half, the same notch goes half as far.
  await page.eval(`(() => { const s = document.getElementById('optScrollSpeed'); s.value = '0.5'; s.dispatchEvent(new Event('input')); })()`);
  assert.equal(await page.text('#scrollSpeedValue'), '0.5×');
  n = await count(page);
  await page.mouse('mouseWheel', 640, 400, { deltaX: 0, deltaY: 120 });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'a slower scroll' });
  assert.equal((await messages(page, n)).find(m => m.t === 'w').dy, 60);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('touchpad pinch: a pinch on the Mac, and no keys', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  const n = await count(page);
  for (const dy of [-10, -10, 5]) {
    await page.eval(`document.getElementById('surface').dispatchEvent(new WheelEvent('wheel',
      { bubbles: true, cancelable: true, clientX: 640, clientY: 400, deltaY: ${dy}, ctrlKey: true }))`);
  }
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'z' && m.end)`, { what: 'the end of the pinch' });
  const sent = await messages(page, n);
  assert.deepEqual(sent.filter(m => m.t === 'z').map(m => m.dz), [0.1052, 0.1052, -0.0488, 0]);
  assert.equal(sent.filter(m => m.t === 'k' || m.t === 'w').length, 0, 'no keys, no scrolling');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('touchpad pinch on an older Perch: ⌘+ and ⌘− on the Mac, a step at a time; Ctrl held on the keyboard still scrolls', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  await page.eval(`window.__perch.demoSession.caps = window.__perch.demoSession.caps.filter(c => c !== 'pinch')`);
  const wheel = (dy, ctrl) => page.eval(`document.getElementById('surface').dispatchEvent(new WheelEvent('wheel',
    { bubbles: true, cancelable: true, clientX: 640, clientY: 400, deltaY: ${dy}, ctrlKey: ${ctrl} }))`);
  const keys = list => list.filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}`);
  let n = await count(page);
  for (let i = 0; i < 6; i++) await wheel(-10, true); // fingers apart: 60 px, two steps
  assert.deepEqual(keys(await messages(page, n)), ['MetaLeft↓', 'Equal↓', 'Equal↑', 'MetaLeft↑', 'MetaLeft↓', 'Equal↓', 'Equal↑', 'MetaLeft↑']);
  await sleep(350);
  n = await count(page);
  await wheel(30, true);
  assert.deepEqual(keys(await messages(page, n)), ['MetaLeft↓', 'Minus↓', 'Minus↑', 'MetaLeft↑']);
  assert.equal((await messages(page, n)).filter(m => m.t === 'w').length, 0, 'a pinch never scrolls');
  // With Ctrl really held down, it's Ctrl and the wheel.
  await page.eval(`document.getElementById('surface').focus()`);
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 });
  n = await count(page);
  await wheel(30, true);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'a scroll' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('remapping keys: Alt on this keyboard is ⌃ Control on the Mac, chosen by pressing it', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await page.eval(`window.__perch.viewer._openRemap()`);
  assert.equal(await page.eval(`document.getElementById('remapEmpty').hidden`), false);
  await page.click('#remapAdd');
  assert.match(await page.text('#remapAdd'), /Press the key now/);
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, modifiers: 1 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 });
  assert.equal(await page.eval(`document.querySelector('#remapList select[data-from="AltLeft"]').value`), 'AltLeft', 'starts as itself');
  await page.eval(`(() => { const s = document.querySelector('#remapList select[data-from="AltLeft"]'); s.value = 'ControlLeft'; s.dispatchEvent(new Event('change')); })()`);
  assert.match(await page.text('#remapList b'), /^(Alt|\u2325 Option)$/, 'named as on this keyboard');
  await page.shot('viewer-remap-keys');
  assert.deepEqual(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).keyRemap`), { AltLeft: 'ControlLeft' });
  await page.click('#remapDone');
  // Alt+C here is ⌃C there: Control down, C with the Control bit, then both up.
  await page.eval(`document.getElementById('surface').focus()`);
  const n = await count(page);
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, modifiers: 1 });
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 1 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 1 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 });
  const sent = (await messages(page, n)).filter(m => m.t === 'k').map(m => [m.c, m.k, m.d, m.m]);
  assert.deepEqual(sent, [['ControlLeft', 'Control', true, 2], ['KeyC', 'c', true, 2], ['KeyC', 'c', false, 2], ['ControlLeft', 'Control', false, 0]]);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('keys bar: a button that types text, new lines as return', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await page.eval(`window.__perch.viewer._openKeysEditor()`);
  await page.eval(`(() => { document.getElementById('keTextBody').value = 'hi there\\nls -la'; document.getElementById('keTextName').value = 'Hi';
    document.getElementById('keTextAdd').click(); })()`);
  await page.shot('viewer-keys-text-button');
  const id = await page.eval(`window.__perch.viewer.bar.find(id => id.startsWith('t:'))`);
  assert.ok(id, 'on the bar');
  assert.equal(await page.eval(`document.querySelector('#keysList [data-key="${id}"]').textContent`), 'Hi');
  assert.deepEqual(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).customKeys`), [{ text: 'hi there\nls -la', name: 'Hi' }]);
  await page.eval(`window.__perch.viewer._closeKeysEditor()`);
  const n = await count(page);
  await page.eval(`document.querySelector('#keysList [data-key="${id}"]').click()`);
  const sent = (await messages(page, n)).filter(m => m.t === 'txt' || m.t === 'k').map(m => (m.t === 'txt' ? m.s : `${m.c}${m.d ? '↓' : '↑'}`));
  assert.deepEqual(sent, ['hi there', 'Enter↓', 'Enter↑', 'ls -la']);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('a dropped connection: the card counts down and reconnects by itself, unless stopped', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  const end = `window.__perch.viewer.ended({ title: 'Connection lost', body: 'The network dropped.' },
    { canReconnect: true, auto: true, onAuto: () => { window.__auto = (window.__auto || 0) + 1; } })`;
  await page.eval(end);
  assert.equal(await page.eval(`document.getElementById('endedAuto').hidden`), false);
  assert.match(await page.text('#endedAutoText'), /Reconnecting by itself in 3/);
  await page.shot('viewer-auto-reconnect');
  await page.waitFor(`window.__auto === 1`, { what: 'the reconnect', timeoutMs: 6000 });
  await page.close();

  // "Don't" stops it; a session the Mac ended on purpose never counts down.
  const again = await openPage(stack, demoUrl());
  await ready(again);
  await again.eval(end);
  await again.eval(`document.getElementById('endedAutoStop').click()`);
  await sleep(4000);
  assert.equal(await again.eval(`window.__auto ?? 0`), 0);
  assert.equal(await again.eval(`document.getElementById('endedAuto').hidden`), true);
  await again.close();
});

test('desktop: keys go to the Mac with the protocol\'s code, key and modifier bits; focus loss releases them', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await page.click(null, { x: 640, y: 400 });
  let n = await count(page);
  await page.key('a', 'KeyA', { text: 'a' });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 2`, { what: 'key a' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(({ t, c, k, d, m }) => ({ t, c, k, d, m })), [
    { t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 }, { t: 'k', c: 'KeyA', k: 'a', d: false, m: 0 }]);

  // ⌘C on a Mac keyboard: CDP modifier 4 is Meta → protocol bit 8.
  n = await count(page);
  await page.keyDown('Meta', 'MetaLeft', 4);
  await page.key('c', 'KeyC', { modifiers: 4 });
  await page.keyUp('Meta', 'MetaLeft', 0);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 4`, { what: '⌘C' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`),
    ['MetaLeft↓8', 'KeyC↓8', 'KeyC↑8', 'MetaLeft↑0']);

  // Tab and Escape would move focus or leave full screen in the page; the Mac gets them instead.
  // The viewer takes keys at the window in the capture phase and stops them there, so listen in that same phase.
  // Set the listener up and wait until it is in place before pressing the key: started side by side, the key press
  // sometimes got to the page first and the listener then waited for a key that had already gone by.
  await page.eval(`(() => { window.__tabPrevented = new Promise(r => addEventListener('keydown', e => r(e.defaultPrevented), { once: true, capture: true })); })()`);
  await page.key('Tab', 'Tab');
  assert.equal(await page.eval(`window.__tabPrevented`), true);

  // A key held when the window loses focus: the viewer tells the Mac to let go of everything.
  n = await count(page);
  await page.keyDown('Shift', 'ShiftLeft', 8);
  await page.eval(`window.dispatchEvent(new Event('blur'))`);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'rel')`, { what: 'rel' });
  await page.keyUp('Shift', 'ShiftLeft', 0);

  // Our own controls keep their keys: typing in the quality menu sends nothing to the Mac.
  await page.eval(`document.getElementById('tbQuality').focus()`);
  n = await count(page);
  await page.key('ArrowDown', 'ArrowDown');
  await sleep(200);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k'), []);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: sound levels — what is sent here and the Mac\'s speakers, set on the Mac from the More menu', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  const n = await count(page);
  await page.click('#tbMore');
  assert.equal(await page.eval(`document.getElementById('levelsWrap').hidden`), false, 'shown to the owner of a Mac that has them');
  assert.equal(await page.text('#optStreamOut'), '100%');
  assert.equal(await page.text('#optSpeakersOut'), '100%');
  const slide = (id, v) => page.eval(`(() => { const s = document.getElementById('${id}'); s.value = '${v}';
    s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await slide('optSpeakers', 0);
  assert.equal(await page.text('#optSpeakersOut'), 'Silent');
  await slide('optStream', 130);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'levels').length >= 2`, { what: 'levels sent' });
  const last = (await messages(page, n)).filter(m => m.t === 'levels').at(-1);
  assert.equal(last.channel, 'control');
  assert.equal(last.speakers, 0);
  assert.ok(Math.abs(last.stream - 1.3) < 1e-9, String(last.stream));
  // The Mac's echo doesn't pull the sliders back.
  await sleep(700);
  assert.equal(await page.eval(`document.getElementById('optStream').value`), '130');
  await page.shot('viewer-demo-sound-levels-desktop');
});

test('desktop: one button turns off the Mac\'s own screen and sound, and back; nothing asks for it', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  const n = await count(page);
  const pressed = () => page.eval(`document.getElementById('tbBlack').getAttribute('aria-pressed')`);
  assert.equal(await pressed(), 'false');
  await page.click('#tbBlack');
  await sleep(100);
  assert.equal(await pressed(), 'true');
  assert.match(await page.eval(`document.getElementById('tbBlack').title`), /screen and sound back on/);
  await page.shot('viewer-demo-hidden-desktop');
  await page.click('#tbMore');
  assert.equal(await page.eval(`document.getElementById('optBlack').checked && document.getElementById('optSpeakers').disabled`), true);
  await page.shot('viewer-demo-hidden-menu');
  await page.click('#optBlack');
  await sleep(100);
  assert.equal(await pressed(), 'false');
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'hide').map(m => m.on), [true, false]);
  assert.equal(await page.eval(`document.querySelectorAll('.banner').length`), 0, 'no notes about it');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: displays — the map, and holding the pointer at an edge moves to the display beyond it', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  const n = await count(page);
  const shown = () => page.eval(`document.querySelector('#tbDisplays .tb-chip[aria-pressed=true]').textContent`);

  // The map: both displays, side by side (the demo Mac, like one before 0.3.3, doesn't say where they sit).
  await page.click('#tbDisplayMap');
  assert.equal(await page.eval(`document.getElementById('displayMap').hidden`), false);
  assert.equal(await page.eval(`document.querySelectorAll('#displayMapArea .map-display').length`), 2);
  const [a, b] = await page.eval(`[...document.querySelectorAll('#displayMapArea .map-display')].map(e => e.getBoundingClientRect().left)`);
  assert.ok(a < b, 'the first display on the left');
  await page.shot('viewer-demo-display-map-desktop');
  await page.click('#displayMapArea .map-display:nth-child(2)');
  assert.equal(await shown(), '2');
  await page.mouse('mousePressed', 640, 400, { button: 'left', clickCount: 1 });
  await page.mouse('mouseReleased', 640, 400, { button: 'left', clickCount: 1 });
  assert.equal(await page.eval(`document.getElementById('displayMap').hidden`), true, 'a click on the picture closes it');

  // The edge flip: display 2 has display 1 to its left. Resting at the left edge names it, then moves there.
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { l: r.left, r: r.right, y: (r.top + r.bottom) / 2 }; })()`);
  await page.mouse('mouseMoved', box.l + 200, box.y);
  await page.mouse('mouseMoved', box.l + 1, box.y);
  await page.waitFor(`!document.getElementById('edgeHint').hidden`, { what: 'edge hint' });
  assert.match(await page.text('#edgeHintText'), /^← Built-in/);
  await page.shot('viewer-demo-edge-flip-desktop');
  await page.waitFor(`document.querySelector('#tbDisplays .tb-chip[aria-pressed=true]').textContent === '1'`, { what: 'flipped to display 1' });
  assert.equal(await page.eval(`document.getElementById('edgeHint').hidden`), true);
  // Still at the edge: it doesn't flip again until the pointer has moved away.
  await sleep(700);
  assert.equal(await shown(), '1');
  await page.mouse('mouseMoved', box.r - 200, box.y);
  await page.mouse('mouseMoved', box.r - 1, box.y);
  await page.waitFor(`document.querySelector('#tbDisplays .tb-chip[aria-pressed=true]').textContent === '2'`, { what: 'and on to display 2' });
  const ids = (await messages(page, n)).filter(m => m.t === 'display').map(m => m.id);
  assert.deepEqual(ids, [2, 1, 2]);
});

test('sound switched off by an earlier visit is not kept: the next visit starts with sound on (or "Tap for sound")', async () => {
  const page = await openPage(stack, demoUrl({ sound: 'on' }));
  await ready(page);
  await page.eval(`localStorage.setItem('perch.prefs.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('perch.prefs.v1') || '{}'), muted: true }))`);
  await page.goto(demoUrl({ sound: 'on' }));
  await ready(page);
  assert.equal(await page.eval(`window.__perch.viewer.prefs.get('muted')`), false, 'an old page\'s saved "off" is ignored');
  // Sound plays, or (a browser that wants a tap first) the button to start it shows: never silent without a word.
  assert.equal(await page.eval(`!document.getElementById('video').muted || !document.getElementById('soundPrompt').hidden`), true);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
});

test('desktop: toolbar controls — quality, display, stats, keys bar, more menu, full screen, sound, disconnect', async () => {
  const page = await openPage(stack, demoUrl({ sound: 'blocked' }));
  await ready(page);
  assert.equal(await page.eval(`!document.getElementById('soundPrompt').hidden`), true, '"Tap for sound" when sound was blocked');
  await page.shot('viewer-demo-tap-for-sound-desktop');
  let n = await count(page);
  await page.click('#soundPrompt');
  await page.waitFor(`document.getElementById('soundPrompt').hidden && !document.getElementById('video').muted`, { what: 'sound on' });

  await page.eval(`(() => { const s = document.getElementById('tbQuality'); s.value = 'sharp'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`document.querySelectorAll('#tbDisplays .tb-chip').length`), 2, 'a button for each display');
  assert.equal(await page.eval(`document.querySelector('#tbDisplays .tb-chip[aria-pressed=true]').textContent`), '1');
  await page.click('#tbDisplays .tb-chip:nth-child(2)');
  assert.equal(await page.eval(`document.querySelector('#tbDisplays .tb-chip[aria-pressed=true]').textContent`), '2');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'display')`);
  const ctl = (await messages(page, n)).filter(m => m.channel === 'control' && m.t !== 'ping');
  assert.deepEqual(ctl.map(m => ({ t: m.t, preset: m.preset, id: m.id })),
    [{ t: 'quality', preset: 'sharp', id: undefined }, { t: 'display', preset: undefined, id: 2 }]);
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).quality`), 'sharp', 'remembered');

  // Connection details: the demo answers pings, so the round trip shows.
  await page.click('#tbStats');
  await page.waitFor(`/Round trip\\s*\\d+ ms/.test(document.getElementById('stats').textContent)`, { what: 'stats with RTT' });
  assert.match(await page.text('#stats'), /Picture/);
  assert.ok((await messages(page)).some(m => m.t === 'ping' && m.channel === 'control'), 'pings every 2 s');

  // Keys bar: sticky ⌘ then Tab is ⌘Tab; Mission Control is Control+Up.
  await page.click('#tbKeys');
  assert.equal(await page.eval(`document.getElementById('keysBar').hidden`), false);
  n = await count(page);
  await page.click('#keysBar [data-mod="8"]');
  assert.equal(await page.eval(`document.querySelector('#keysBar [data-mod="8"]').getAttribute('aria-pressed')`), 'true');
  await page.shot('viewer-demo-keysbar-desktop');
  await page.click('#keysBar [data-key="tab"]');
  await page.click('#keysBar [data-key="missionControl"]');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 8`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`), [
    'MetaLeft↓8', 'Tab↓8', 'Tab↑8', 'MetaLeft↑0', 'ControlLeft↓2', 'ArrowUp↓2', 'ArrowUp↑2', 'ControlLeft↑0']);
  assert.equal(await page.eval(`document.querySelector('#keysBar [data-mod="8"]').getAttribute('aria-pressed')`), 'false', 'sticky key used up');

  await page.click('#tbMore');
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), false);
  await page.shot('viewer-demo-more-menu-desktop');
  n = await count(page);
  await page.click('#optKeyframe');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'keyframe')`);
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true);

  await page.click('#tbFull');
  await page.waitFor(`!!document.fullscreenElement`, { what: 'full screen' });
  // fullscreenchange (which relabels the button) comes a frame after fullscreenElement is set.
  await page.waitFor(`document.getElementById('tbFull').getAttribute('aria-label') === 'Leave full screen'`, { what: 'button relabelled' });
  await page.click('#tbFull');
  await page.waitFor(`!document.fullscreenElement`, { what: 'left full screen' });

  await page.click('#tbBye');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'ended card' });
  await page.shot('viewer-demo-ended-desktop');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: show one window, fit it to this screen, and go back to the whole screen', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await floatingBar(page);
  const pick = v => page.eval(`(() => { const s = document.getElementById('optWindow'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change')); })()`);
  const size = () => page.eval(`[document.getElementById('video').videoWidth, document.getElementById('video').videoHeight]`);
  const n = await count(page);
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  await page.waitFor(`document.getElementById('optWindow').options.length === 3`, { what: 'the list of windows' });
  assert.deepEqual(await page.eval(`[...document.getElementById('optWindow').options].map(o => o.textContent)`),
    ['The whole screen', 'Notes: Shopping list', 'Safari: Perch']);
  assert.equal(await page.eval(`document.getElementById('optFit').hidden`), true, 'nothing to fit yet');

  await pick('11');
  await page.waitFor(`document.getElementById('video').videoWidth === 900`, { what: 'the picture in the window\'s shape' });
  assert.deepEqual(await size(), [900, 620]);
  assert.equal(await page.eval(`document.getElementById('optFit').hidden`), false);
  await page.shot('viewer-demo-one-window-desktop');

  // Fit: the window takes this screen's shape, so the picture fills it.
  await page.click('#optFit');
  await page.waitFor(`(() => { const v = document.getElementById('video'); return Math.abs(v.videoWidth / v.videoHeight - innerWidth / innerHeight) < 0.01; })()`,
    { what: 'a picture the shape of this screen' });
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true);
  const ctl = (await messages(page, n)).filter(m => m.channel === 'control' && ['windows', 'window', 'fit'].includes(m.t));
  assert.deepEqual(ctl.map(m => [m.t, m.id ?? null]), [['windows', null], ['window', 11], ['fit', null]]);
  assert.deepEqual([ctl[2].w, ctl[2].h], await page.eval(`[innerWidth, innerHeight]`));

  // The Mac says the window has gone (it was closed): the picker goes back to the whole screen by itself.
  await sleep(1600);
  await page.eval(`window.__perch.demoSession.onmessage({ t: 'status', window: null })`);
  assert.equal(await page.eval(`document.getElementById('optWindow').value`), '');
  assert.equal(await page.eval(`document.getElementById('optFit').hidden`), true);

  // Choosing "The whole screen" asks for it.
  await pick('12');
  await page.waitFor(`document.getElementById('video').videoWidth === 1200`, { what: 'the second window' });
  await pick('');
  await page.waitFor(`document.getElementById('video').videoWidth === 756`, { what: 'the whole screen again' });
  assert.equal((await messages(page, n)).filter(m => m.t === 'window').at(-1).id, null);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('the bar: hide it with one click, move it to the side from the menu; Force Quit from the menu', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }));
  await ready(page);
  await page.eval(`window.__perch.viewer._showToolbar()`);
  assert.ok((await page.eval(`[...document.querySelectorAll('#moreMenu .menu-head')].map(h => h.textContent)`)).includes('Toolbar'), 'Settings has the bar\u2019s own section');
  // Hide: gone at once, and from then on it tucks itself away; a note says how to get it back (once).
  await page.click('#tbHide');
  await page.waitFor(`!document.getElementById('viewer').classList.contains('tb-on')`, { what: 'the bar hidden' });
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).tbAutoHide`), true);
  assert.match(await page.text('#banners'), /The bar is hidden/);
  // Move it to the left side from the menu.
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  await page.eval(`(() => { const s = document.getElementById('optEdge'); s.value = 'left'; s.dispatchEvent(new Event('change')); })()`);
  await page.waitFor(`document.getElementById('viewer').classList.contains('tb-left') && document.getElementById('viewer').classList.contains('tb-vertical')`, { what: 'the bar on the left' });
  const r = await page.eval(`(() => { const b = document.getElementById('toolbar').getBoundingClientRect(); return { left: b.left, h: b.height, w: b.width }; })()`);
  assert.ok(r.left <= 1 && r.h > r.w, `a tall bar at the left edge: ${JSON.stringify(r)}`);
  await page.shot('viewer-bar-left');
  // Force Quit: the Mac's Force Quit window, ⌘⌥Esc.
  const n = await count(page);
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  await page.click('#optForceQuit');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 6`, { what: 'the keys' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '\u2193' : '\u2191'}${m.m}`),
    ['MetaLeft\u21938', 'AltLeft\u219312', 'Escape\u219312', 'Escape\u219112', 'AltLeft\u21918', 'MetaLeft\u21910']);
  assert.ok(await page.eval(`!!document.querySelector('#keysBar [data-key="forceQuit"]')`), 'Force Quit on the keys bar too');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('status notes: locked, view only, slow link, no screen permission', async () => {
  const page = await openPage(stack, demoUrl({ locked: '1', viewonly: '1' }));
  await ready(page);
  const ids = () => page.eval(`[...document.querySelectorAll('#banners .banner')].map(b => b.dataset.id)`);
  assert.deepEqual(await ids(), ['locked', 'viewonly']);
  assert.match(await page.text('#banners'), /Your Mac is locked/);
  assert.match(await page.text('#banners'), /View only/);
  // View only: clicks send nothing.
  const n = await count(page);
  await page.click(null, { x: 640, y: 420 });
  await sleep(200);
  assert.deepEqual(without(await messages(page, n), 'ping'), []);
  await page.eval(`window.__perch.demoSession.onmessage({ t: 'status', link: 'slow' })`);
  await page.eval(`window.__perch.demoSession.onmessage({ t: 'error', code: 'no-screen-permission', message: 'x' })`);
  assert.deepEqual(await ids(), ['locked', 'viewonly', 'slow', 'error']);
  assert.match(await page.text('#banners'), /Screen & System Audio Recording/);
  await page.shotAll('viewer-banners', { views: { desktop: DESKTOP }, schemes: ['dark'] });
  // "Use Smooth" on the slow note switches quality.
  // (Shown anew: notes hide by themselves, and on a busy Mac the pictures above take longer than that.)
  await page.eval(`(() => { const v = window.__perch.viewer; v.banners.hide('slow'); v.slowNoted = false; window.__perch.demoSession.onmessage({ t: 'status', link: 'slow' }); })()`);
  const m0 = await count(page);
  await page.click('#banners [data-id="slow"] .btn');
  await page.waitFor(`window.__perch.demoMessages.slice(${m0}).some(m => m.t === 'quality' && m.preset === 'smooth')`);
  await page.eval(`window.__perch.demoSession.onmessage({ t: 'status', locked: false, input: true, link: 'good' })`);
  assert.deepEqual(await ids(), ['error']);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('Windows keyboard: "Ctrl acts as ⌘" is on by default and swaps Control and ⌘', async () => {
  const page = await openPage(stack, demoUrl(), { ua: UA.windowsChrome });
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('swapWrap').hidden`), false);
  assert.equal(await page.eval(`document.getElementById('optSwap').checked`), true);
  await page.click(null, { x: 640, y: 400 });
  let n = await count(page);
  await page.keyDown('Control', 'ControlLeft', 2);
  await page.key('c', 'KeyC', { modifiers: 2 });
  await page.keyUp('Control', 'ControlLeft', 0);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 4`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`),
    ['MetaLeft↓8', 'KeyC↓8', 'KeyC↑8', 'MetaLeft↑0'], 'Ctrl+C arrives as ⌘C');
  // Turn it off in More › Remap keys: Control is Control again. (More shows that it's on.)
  await page.click('#tbMore');
  assert.match(await page.text('#remapSummary'), /Ctrl acts as \u2318/);
  await page.click('#optRemap');
  await page.click('#optSwap');
  await page.click('#remapDone');
  await page.click(null, { x: 640, y: 400 });
  n = await count(page);
  await page.keyDown('Control', 'ControlLeft', 2);
  await page.keyUp('Control', 'ControlLeft', 0);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 2`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`),
    ['ControlLeft↓2', 'ControlLeft↑0']);
  await page.close();
});

test('phone: tapping a text box on the Mac brings up the keyboard (Android) or asks for one tap (iPhone)', async () => {
  // The demo's pretend text box is the top half of the Mac's screen; the picture fills the middle of the phone.
  const pic = async () => page.eval(`(() => { const r = document.getElementById('video').getBoundingClientRect();
    const v = document.getElementById('video'); const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const h = v.videoHeight * s; const top = r.top + (r.height - h) / 2; return { top, h }; })()`);
  let page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.android, name: 'android-kbd' });
  await ready(page);
  await directTouch(page);
  let p = await pic();
  await page.tap(195, p.top + p.h * 0.2);
  await page.waitFor(`document.activeElement === document.getElementById('softkbd')`, { what: 'the keyboard, by itself' });
  assert.equal(await page.eval(`document.getElementById('kbdFab').classList.contains('open')`), true);
  // A tap outside any text box puts it away again, because it came up by itself.
  await sleep(300);
  await page.tap(195, p.top + p.h * 0.9);
  await page.waitFor(`document.activeElement !== document.getElementById('softkbd')`, { what: 'the keyboard put away' });
  assert.deepEqual(page.problems(), []);
  await page.eval('localStorage.clear()'); // (a page that has been here before knows the keyboard)
  await page.close();

  page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'iphone-kbd' });
  await ready(page);
  await directTouch(page);
  p = await pic();
  await page.tap(195, p.top + p.h * 0.2);
  await page.waitFor(`document.getElementById('kbdFab').classList.contains('invite')`, { what: 'the "Tap to type" button' });
  assert.equal(await page.text('#kbdFabLabel'), 'Tap to type');
  assert.notEqual(await page.eval(`document.activeElement?.id`), 'softkbd', 'not opened without a tap of its own');
  await page.shot('viewer-demo-tap-to-type-phone');
  const fab = await page.eval(`(() => { const r = document.getElementById('kbdFab').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.tap(fab.x, fab.y);
  await page.waitFor(`document.activeElement === document.getElementById('softkbd')`, { what: 'the keyboard after one tap' });
  assert.equal(await page.eval(`document.getElementById('kbdFab').classList.contains('invite')`), false);
  // Known now: the next text box doesn't point it out again.
  await page.eval(`document.getElementById('softkbd').blur()`);
  await sleep(300);
  await page.tap(195, p.top + p.h * 0.2);
  await sleep(1000);
  assert.equal(await page.eval(`document.getElementById('kbdFab').classList.contains('invite')`), false, 'pointed out once');
  // A locked Mac: the button asks for the password, and stays until it's tapped.
  await page.eval(`document.getElementById('softkbd').blur()`);
  await page.eval(`window.__perch.demoSession.onmessage({ t: 'status', locked: true })`);
  assert.equal(await page.text('#kbdFabLabel'), 'Tap to type the password');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('phone: touchpad mode (on by default) moves the Mac\u2019s pointer by how far the finger goes, and taps click where it is', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'touchpad' });
  await ready(page);
  // Nothing chosen yet (the tests before turned it off for tapping where the finger is).
  await page.eval(`(() => { const k = 'perch.prefs.v1', p = JSON.parse(localStorage.getItem(k) ?? '{}'); delete p.touchpad;
    localStorage.setItem(k, JSON.stringify(p)); setTimeout(() => location.reload(), 0); })()`);
  await sleep(300);
  await ready(page);
  // A phone has the dock in place of the bar: the bird opens Settings.
  await page.tap(...Object.values(await page.center('#birdFab')).slice(0, 2));
  await page.waitFor(`!document.getElementById('moreMenu').hidden`, { what: 'the sheet' });
  assert.equal(await page.eval(`document.getElementById('touchpadWrap').hidden`), false);
  // On by default on a phone (nobody taps a menu item on a Mac's screen that small), without anything chosen.
  assert.equal(await page.eval(`document.getElementById('optTouchpad').checked`), true, 'on by default');
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1') ?? '{}').touchpad`), undefined);
  // No sideways scrolling in the sheet.
  assert.equal(await page.eval(`(e => e.scrollWidth - e.clientWidth)(document.getElementById('moreMenu'))`), 0);
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  const [sw] = await page.eval(`window.__perch.viewer.pointer.shownSize()`);
  // Wherever the finger is, the Mac's pointer starts from where it was (the middle) and moves by the same amount.
  let n = await count(page);
  await page.touch('touchStart', [{ x: 60, y: 500 }]);
  for (let x = 70; x <= 110; x += 10) { await page.touch('touchMove', [{ x, y: 500 }]); await sleep(20); }
  await page.touch('touchEnd', []);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'm')`, { what: 'pointer moves' });
  await sleep(100);
  const last = (await messages(page, n)).filter(m => m.t === 'm').at(-1);
  // (From the finger's last place before it counted as moving: 40 of the 50 px, and no first jump.)
  assert.ok(Math.abs(last.x - (0.5 + 40 * 1.6 / sw)) < 0.01, `pointer at ${last.x}`);
  assert.ok(Math.abs(last.y - 0.5) < 0.01);
  // A tap far away clicks where the Mac's pointer is.
  await sleep(500);
  n = await count(page);
  await page.tap(300, 1500 / 2);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'the click' });
  const clicks = (await messages(page, n)).filter(m => m.t === 'b');
  assert.ok(clicks.every(c => Math.abs(c.x - last.x) < 1e-9 && Math.abs(c.y - last.y) < 1e-9), JSON.stringify(clicks));
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('phone: taps, double taps, long press, two-finger scroll, pinch zoom, the phone keyboard', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone });
  await ready(page);
  await directTouch(page);
  assert.equal(await page.eval(`document.getElementById('viewer').classList.contains('touch')`), true);
  assert.equal(await page.eval(`document.getElementById('tbKeyboard').hidden`), false, 'keyboard button on a phone');
  await page.shot('viewer-demo-toolbar-phone');

  // Tap in the middle of the picture → a left click there.
  let n = await count(page);
  await page.tap(195, 422);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'tap' });
  let want = await expected(page, 195, 422);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b').map(({ b, d, n: c, x, y }) => ({ b, d, n: c, x, y })), [
    { b: 0, d: true, n: 1, x: want.x, y: want.y }, { b: 0, d: false, n: 1, x: want.x, y: want.y }]);

  // Double tap → the second click has count 2.
  await sleep(500);
  n = await count(page);
  await page.tap(150, 400);
  await sleep(60);
  await page.tap(153, 402);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 4`, { what: 'double tap' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b').map(m => `${m.d ? '↓' : '↑'}${m.n}`), ['↓1', '↑1', '↓2', '↑2']);

  // Long press → right click while the finger is still down.
  await sleep(500);
  n = await count(page);
  await page.touch('touchStart', [{ x: 250, y: 380 }]);
  await sleep(800);
  await page.touch('touchEnd', []);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'long press' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b').map(m => [m.b, m.d]), [[2, true], [2, false]]);

  // Two fingers moving up → scroll the Mac (positive dy).
  n = await count(page);
  await page.touch('touchStart', [{ x: 150, y: 450, id: 0 }, { x: 240, y: 450, id: 1 }]);
  for (let i = 1; i <= 6; i++) {
    await page.touch('touchMove', [{ x: 150, y: 450 - 12 * i, id: 0 }, { x: 240, y: 450 - 12 * i, id: 1 }]);
    await sleep(20);
  }
  await page.touch('touchEnd', []);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'two-finger scroll' });
  const scrolled = (await messages(page, n)).filter(m => m.t === 'w').reduce((s, m) => s + m.dy, 0);
  assert.ok(scrolled > 40, `scrolled ${scrolled}`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'b'), [], 'no clicks from scrolling');

  // Pinch out → local zoom only (nothing sent), and taps then map through the zoom.
  await sleep(400);
  await page.touch('touchStart', [{ x: 160, y: 420, id: 0 }, { x: 230, y: 420, id: 1 }]); // (stops the scroll's glide)
  n = await count(page);
  for (let i = 1; i <= 6; i++) {
    await page.touch('touchMove', [{ x: 160 - 10 * i, y: 420, id: 0 }, { x: 230 + 10 * i, y: 420, id: 1 }]);
    await sleep(20);
  }
  await page.touch('touchEnd', []);
  await page.waitFor(`document.getElementById('viewer').classList.contains('zoomed')`, { what: 'zoomed in' });
  const view = (await geometry(page)).view;
  assert.ok(view.scale > 1.5, `zoom ${view.scale}`);
  assert.match(await page.eval(`document.getElementById('zoom').style.transform`), /scale\(/);
  assert.deepEqual(without(await messages(page, n), 'ping', 'm'), [], 'zooming sends nothing to the Mac');
  await page.shot('viewer-demo-zoomed-phone');
  await sleep(500);
  n = await count(page);
  await page.tap(100, 300);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`);
  want = await expected(page, 100, 300);
  const zoomedTap = (await messages(page, n)).find(m => m.t === 'b');
  assert.deepEqual([zoomedTap.x, zoomedTap.y], [want.x, want.y]);
  const unzoomed = toDisplay(100, 300, (await geometry(page)).box, 756, 491);
  assert.notDeepEqual([zoomedTap.x, zoomedTap.y], [unzoomed.x, unzoomed.y], 'the zoom changed where the tap lands');
  // Two-finger double tap → whole screen again.
  for (let i = 0; i < 2; i++) {
    await page.touch('touchStart', [{ x: 150, y: 400, id: 0 }, { x: 230, y: 400, id: 1 }]);
    await sleep(40);
    await page.touch('touchEnd', []);
    await sleep(80);
  }
  await page.waitFor(`!document.getElementById('viewer').classList.contains('zoomed')`, { what: 'zoom reset' });

  // The keyboard button (in the dock, on a phone) focuses the hidden text box; what the phone keyboard types arrives
  // as text.
  await page.tap(...Object.values(await page.center('#kbdFab')).slice(0, 2));
  await page.waitFor(`document.activeElement === document.getElementById('softkbd')`, { what: 'soft keyboard focus' });
  n = await count(page);
  await page.type('héllo 👋');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'txt')`, { what: 'typed text' });
  assert.equal((await messages(page, n)).filter(m => m.t === 'txt').map(m => m.s).join(''), 'héllo 👋');
  n = await count(page);
  await page.key('Backspace', 'Backspace');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'k' && m.c === 'Backspace')`, { what: 'backspace' });
  // The keyboard button that is always on screen: its text box takes the tap itself (what iPhones need to open the
  // keyboard), the special keys come up with the keyboard, and a second tap closes both.
  await page.eval(`document.getElementById('softkbd').blur()`);
  await page.waitFor(`!document.getElementById('kbdFab').hidden && !document.getElementById('kbdFab').classList.contains('open')`,
    { what: 'keyboard button, closed' });
  assert.equal(await page.eval(`document.getElementById('keysBar').hidden`), true, 'special keys went away with the keyboard');
  await sleep(300); // the dock settles back down once the keys bar has gone
  await page.tap(...Object.values(await page.center('#kbdFab')).slice(0, 2));
  await page.waitFor(`document.activeElement === document.getElementById('softkbd')`, { what: 'keyboard opened from the button' });
  assert.equal(await page.eval(`document.getElementById('kbdFab').classList.contains('open')`), true);
  assert.equal(await page.eval(`document.getElementById('keysBar').hidden`), false, 'special keys come up with the keyboard');
  n = await count(page);
  await page.type('ok');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'txt')`, { what: 'typed text from the button' });
  // Tapping the Mac's picture (to put the cursor in a text field there) must not close the keyboard.
  n = await count(page);
  await page.tap(195, 300);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'b').length >= 2`, { what: 'the tap as a click' });
  assert.equal(await page.eval(`document.activeElement === document.getElementById('softkbd')`), true, 'keyboard still open after a tap');
  await page.shot('viewer-demo-keysbar-phone');
  await page.setView({ view: PHONE_LANDSCAPE });
  await page.shot('viewer-demo-keysbar-phone-landscape');
  await page.setView({ view: PHONE });
  await sleep(300); // the dock finds its place on the turned screen
  await page.tap(...Object.values(await page.center('#kbdFab')).slice(0, 2));
  await page.waitFor(`document.activeElement !== document.getElementById('softkbd')`, { what: 'keyboard closed by a second tap' });
  assert.equal(await page.eval(`document.getElementById('keysBar').hidden`), true, 'special keys go away with it');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('desktop: the toolbar on any edge, chosen keys, swipes, a hidden pointer and the Mac’s very edge', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  const rect = sel => page.eval(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`);
  const win = await page.eval(`({ w: innerWidth, h: innerHeight })`);
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('tbAutoHide', false); v.prefs.set('tbEdge', 'top'); v._placeToolbar(); })()`);

  // Drag the grip to the bottom left: the bar goes to the bottom edge, and the picture sits above it.
  await page.eval(`window.__perch.viewer._showToolbar()`);
  const grip = await page.center('#tbGrip');
  await page.mouse('mouseMoved', grip.x, grip.y);
  await page.mouse('mousePressed', grip.x, grip.y, { button: 'left', clickCount: 1 });
  await page.mouse('mouseMoved', 300, win.h - 300, { buttons: 1 });
  await page.mouse('mouseMoved', 200, win.h - 5, { buttons: 1 });
  await page.mouse('mouseReleased', 200, win.h - 5, { button: 'left', clickCount: 1 });
  let tb = await rect('#toolbar'), surf = await rect('#surface');
  assert.ok(Math.abs(tb.bottom - win.h) < 1.5, 'on the bottom edge');
  assert.ok(tb.left < 200 && tb.right > 200 || tb.left === 0, 'where it was dropped along the edge');
  assert.ok(Math.abs(surf.bottom - tb.top) < 1.5, 'the picture ends where the bar starts');
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).tbEdge`), 'bottom', 'remembered');
  await page.shot('viewer-toolbar-bottom');

  // The right edge: standing up, the picture beside it.
  await page.eval(`(() => { const s = document.getElementById('optEdge'); s.value = 'right'; s.dispatchEvent(new Event('change')); })()`);
  tb = await rect('#toolbar'); surf = await rect('#surface');
  assert.ok(tb.height > tb.width, 'vertical');
  assert.ok(Math.abs(tb.right - win.w) < 1.5 && Math.abs(surf.right - tb.left) < 1.5, 'picture to its left');
  await page.shot('viewer-toolbar-right');
  await page.eval(`(() => { const s = document.getElementById('optEdge'); s.value = 'top'; s.dispatchEvent(new Event('change')); })()`);

  // The very bottom row of the picture is the Mac's very bottom (where the Dock waits).
  surf = await rect('#surface');
  const pic = await page.eval(`(() => { const v = document.getElementById('video'); return { w: v.videoWidth, h: v.videoHeight }; })()`);
  const scale = Math.min(surf.width / pic.w, surf.height / pic.h);
  const picBottom = surf.top + (surf.height + pic.h * scale) / 2;
  let n = await count(page);
  await page.mouse('mouseMoved', surf.left + surf.width / 2, Math.floor(picBottom) - 1);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'm')`);
  assert.equal((await messages(page, n)).filter(m => m.t === 'm').at(-1).y, 1);

  // Choose keys: F5 onto the bar (Force Quit is there already), and a homemade one.
  await page.click('#tbKeys');
  await page.click('#keysEdit');
  assert.equal(await page.eval(`document.getElementById('keysEditor').hidden`), false);
  await page.shot('viewer-keys-editor');
  await page.eval(`(() => { for (const l of document.querySelectorAll('#keysGroups .ke-item')) {
    const b = l.querySelector('b').textContent; if (b === 'F5') l.querySelector('input').click(); } })()`);
  await page.eval(`(() => { document.getElementById('keOwnKey').value = 'KeyK'; })()`);
  await page.click('#keOwnAdd');
  await page.click('#keysEditorDone');
  assert.equal(await page.eval(`document.getElementById('keysEditor').hidden`), true);
  n = await count(page);
  await page.click('#keysBar [data-key="forceQuit"]');
  await page.click('#keysBar [data-key="f5"]');
  await page.click('#keysBar [data-key="c:⌘KeyK"]');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'k').length >= 10`);
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}${m.m}`), [
    'MetaLeft↓8', 'AltLeft↓12', 'Escape↓12', 'Escape↑12', 'AltLeft↑8', 'MetaLeft↑0',
    'F5↓0', 'F5↑0', 'MetaLeft↓8', 'KeyK↓8', 'KeyK↑8', 'MetaLeft↑0']);
  await page.shot('viewer-keysbar-chosen');

  // The Mac's own controls: brightness and the keyboard light go as special keys, not shortcuts (no sound keys).
  await page.click('#keysEdit');
  assert.ok(await page.eval(`[...document.querySelectorAll('#keysGroups h3, #keysGroups legend, #keysGroups .ke-group')].some(e => /Mac controls/.test(e.textContent))`),
    'a "Mac controls" group in the chooser');
  await page.eval(`(() => { for (const l of document.querySelectorAll('#keysGroups .ke-item')) {
    const b = l.querySelector('b').textContent; if (b === 'Bright +' || b === 'Keys light +') l.querySelector('input').click(); } })()`);
  await page.click('#keysEditorDone');
  n = await count(page);
  await page.click('#keysBar [data-key="brightnessUp"]');
  await page.click('#keysBar [data-key="keyboardLightUp"]');
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).filter(m => m.t === 'sys').length >= 2`, { what: 'special keys' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'sys' || m.t === 'k').map(m => m.t === 'sys' ? m.k : m.c), ['brightnessUp', 'keyboardLightUp']);
  assert.ok(!(await page.eval(`[...document.querySelectorAll('#keysGroups .ke-item b')].some(b => /Vol|Mute|⏯|⏭|⏮/.test(b.textContent))`)),
    'no volume, mute or media keys to choose');

  // Two fingers sideways on a touchpad scroll sideways, as on a Mac.
  const mid = { x: surf.left + surf.width / 2, y: surf.top + surf.height / 2 };
  n = await count(page);
  for (let i = 0; i < 8; i++) { await page.mouse('mouseWheel', mid.x, mid.y, { deltaX: 40, deltaY: 0 }); await sleep(16); }
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'a sideways scroll' });
  await sleep(300); // every scroll sent before the next part counts
  const scrolled = (await messages(page, n)).filter(m => m.t === 'k' || m.t === 'w');
  assert.ok(scrolled.length && scrolled.every(m => m.t === 'w' && m.dx > 0), 'scrolls, no keys');
  assert.equal(await page.eval(`document.getElementById('padSwipeWrap').hidden`), false);
  assert.equal(await page.eval(`document.getElementById('swipeWrap').hidden`), true, 'no touch screen here');

  // Chosen in More: the app switcher. ⌘ held, Tab pressed, ⌘ let go a moment later.
  await page.eval(`(() => { const s = document.getElementById('optPadSwipe'); s.value = 'apps'; s.dispatchEvent(new Event('change')); })()`);
  n = await count(page);
  for (let i = 0; i < 8; i++) { await page.mouse('mouseWheel', mid.x, mid.y, { deltaX: 40, deltaY: 0 }); await sleep(16); }
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'k' && m.c === 'MetaLeft' && !m.d)`, { what: '⌘ let go', timeoutMs: 3000 });
  const sw = (await messages(page, n)).filter(m => m.t === 'k' || m.t === 'w');
  assert.deepEqual(sw.map(m => m.t === 'w' ? 'w' : `${m.c}${m.d ? '↓' : '↑'}`), ['MetaLeft↓', 'Tab↓', 'Tab↑', 'MetaLeft↑'], 'a swipe, not a scroll');

  // Hide this computer's pointer; Esc twice brings it back (the first Esc still reaches the Mac).
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  await page.click('#optHideCursor');
  await page.click('#tbMore');
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('surface')).cursor`), 'none');
  await page.eval(`document.getElementById('surface').focus()`);
  n = await count(page);
  await page.key('Escape', 'Escape');
  await page.key('Escape', 'Escape');
  assert.notEqual(await page.eval(`getComputedStyle(document.getElementById('surface')).cursor`), 'none');
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'k').map(m => `${m.c}${m.d ? '↓' : '↑'}`), ['Escape↓', 'Escape↑']);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`); // the next tests start from the usual
  assert.deepEqual(page.problems(), []);
  await page.close();
});

// A phone held sideways is far wider than a Mac's screen: whole, the picture left almost half of the phone empty.
test('a phone turned sideways: the picture fills it, all of the Mac is in reach, and each way keeps its own choice', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, userAgent: UA.iphone });
  await ready(page);
  const shape = () => page.eval(`getComputedStyle(document.getElementById('video')).objectFit`);
  const choose = v => page.eval(`(() => { const s = document.getElementById('optShape'); s.value = '${v}'; s.dispatchEvent(new Event('change')); })()`);
  const shown = async () => { const g = await geometry(page), k = Math[(await shape()) === 'cover' ? 'max' : 'min'](g.box.width / g.vw, g.box.height / g.vh);
    return Math.min(1, g.vw * k / g.box.width) * Math.min(1, g.vh * k / g.box.height); };
  assert.equal(await shape(), 'contain', 'upright: the whole screen');
  await page.setView({ view: PHONE_LANDSCAPE });
  await page.waitFor(`getComputedStyle(document.getElementById('video')).objectFit === 'cover'`, { what: 'the picture filling the phone' });
  assert.ok(await shown() > 0.999, 'no bars');
  await page.shot('viewer-phone-sideways-fill');
  // The Mac's pointer at the top and at the bottom: the picture has slid there.
  const follow = y => page.eval(`(() => { const p = window.__perch.viewer.pointer; p.last = { x: 0.5, y: ${y} }; p._followLast(); return window.__perch.viewer.pan.y; })()`);
  assert.equal(await follow(0), 0);
  assert.equal(await follow(1), 1);
  assert.equal(await page.eval(`document.getElementById('optShape').value`), 'fill', 'and Settings says so');
  await choose('fit');
  assert.ok(await shown() < 0.75, 'chosen whole: bars');
  await page.shot('viewer-phone-sideways-whole');
  await page.setView({ view: PHONE });
  await page.waitFor(`innerWidth < 500`, { what: 'the phone upright again' });
  await choose('stretch');
  await page.setView({ view: PHONE_LANDSCAPE });
  await page.waitFor(`getComputedStyle(document.getElementById('video')).objectFit === 'contain'`, { what: 'what was chosen for sideways' });
  const saved = await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1'))`);
  assert.deepEqual([saved.shape, saved.shapeWide], ['stretch', 'fit']);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`); // (the next page is in the same browser)
  assert.deepEqual(page.problems(), []);
  await page.close();
});

// The picture's shape: on a screen of another shape (here 4:3, the demo Mac is about 3:2), "fill" covers the window and
// slides after the pointer so every edge of the Mac can still be reached; "stretch" squeezes it to the window.
test('picture shape: whole, fill (slides after the pointer) and stretch, on a 4:3 screen and a phone', async () => {
  const page = await openPage(stack, demoUrl(), { view: { width: 1024, height: 768, mobile: false } });
  await ready(page);
  await floatingBar(page);
  const fit = () => page.eval(`getComputedStyle(document.getElementById('video')).objectFit`);
  const choose = shape => page.eval(`(() => { const s = document.getElementById('optShape'); s.value = '${shape}'; s.dispatchEvent(new Event('change')); })()`);
  const moveTo = async (x, y) => {
    const n = await count(page);
    await page.mouse('mouseMoved', x, y);
    await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'm')`, { what: 'a pointer move' });
    return (await messages(page, n)).filter(m => m.t === 'm').pop();
  };
  assert.equal(await fit(), 'contain', 'whole screen by default');

  await choose('fill');
  assert.equal(await fit(), 'cover');
  assert.match(await page.text('#shapeHelp'), /off the sides/);
  const g = await geometry(page);
  const { left, top, width, height } = g.box;
  // The window's edges are the Mac's edges, and the middle its middle; the picture slid to show each.
  const l = await moveTo(left + 1, top + height / 2);
  assert.deepEqual([l.x, l.y], [0, 0.5]);
  assert.match(await page.eval(`document.getElementById('video').style.objectPosition`), /^0\.\d+% 50(\.00)?%$/);
  const r = await moveTo(left + width - 1, top + height / 2);
  assert.equal(r.x, 1);
  const at = [left + width * 0.3, top + height * 0.2];
  const m = await moveTo(...at);
  const want = toDisplay(at[0], at[1], g.box, g.vw, g.vh, g.view, 0, { shape: 'fill', pan: followPan(at[0], at[1], g.box) });
  assert.deepEqual([m.x, m.y], [want.x, want.y]);
  assert.ok(Math.abs(m.x - 0.3) < 0.002 && Math.abs(m.y - 0.2) < 0.002, `fill: ${m.x}, ${m.y}`);
  await page.shot('viewer-shape-fill-4x3');

  await choose('stretch');
  assert.equal(await fit(), 'fill');
  assert.match(await page.text('#shapeHelp'), /squeezed by about \d+%/);
  const s = await moveTo(left + width * 0.25, top + height * 0.75);
  assert.ok(Math.abs(s.x - 0.25) < 0.002 && Math.abs(s.y - 0.75) < 0.002, `stretch: ${s.x}, ${s.y}`);
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1')).shape`), 'stretch', 'remembered');

  // A phone held upright: "fill" crops the sides; two fingers drag the picture sideways instead of scrolling the Mac.
  const phone = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'phone' });
  await ready(phone);
  await phone.eval(`(() => { const s = document.getElementById('optShape'); s.value = 'fill'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await phone.eval(`getComputedStyle(document.getElementById('video')).objectFit`), 'cover');
  const before = await phone.eval('window.__perch.viewer.pan.x');
  const n = await count(phone);
  await phone.touch('touchStart', [{ x: 150, y: 450, id: 0 }, { x: 240, y: 450, id: 1 }]);
  for (let i = 1; i <= 6; i++) {
    await phone.touch('touchMove', [{ x: 150 + 15 * i, y: 450, id: 0 }, { x: 240 + 15 * i, y: 450, id: 1 }]);
    await sleep(20);
  }
  await phone.touch('touchEnd', []);
  await sleep(200);
  assert.ok(await phone.eval('window.__perch.viewer.pan.x') < before, 'dragged right: the left part comes into view');
  assert.deepEqual((await messages(phone, n)).filter(m => m.t === 'w' || m.t === 'b'), [], 'no scrolling or clicks on the Mac');
});

// A bar at the bottom that hides itself: it comes back only when the mouse touches the very edge, with no tab in the
// way of clicks, and with the keys bar showing it sits on top of the keys bar rather than over it.
test('the bar at the bottom, hiding itself: back at the very edge only, and above the keys bar', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }));
  await ready(page);
  const on = () => page.eval(`document.getElementById('viewer').classList.contains('tb-on')`);
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('tbEdge', 'bottom'); v.prefs.set('tbAutoHide', true);
    document.getElementById('optEdge').value = 'bottom'; v._placeToolbar(); v._showToolbar(); })()`);
  await page.click('#tbKeys');
  await page.waitFor(`!document.getElementById('keysBar').hidden`, { what: 'the keys bar' });
  await sleep(300);
  const rect = id => page.eval(`(() => { const b = document.getElementById('${id}').getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; })()`);
  const tb = await rect('toolbar'), keys = await rect('keysBar');
  assert.ok(tb.bottom <= keys.top + 1, `the bar sits above the keys bar: ${JSON.stringify({ tb, keys })}`);
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('handle')).display`), 'none', 'no tab with a mouse');
  await page.shot('viewer-bar-bottom-keys');
  // Hidden: the mouse near (but not at) the bottom leaves it hidden; the very edge brings it back.
  await page.eval(`window.__perch.viewer._hideToolbar(true)`);
  assert.equal(await on(), false);
  const H = await page.eval('innerHeight');
  await page.mouse('mouseMoved', 640, H - 30);
  await sleep(150);
  assert.equal(await on(), false, '30px from the edge: still hidden');
  await page.mouse('mouseMoved', 640, H - 1);
  await page.waitFor(`document.getElementById('viewer').classList.contains('tb-on')`, { what: 'the bar back at the edge' });
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('phone: the keys bar’s scroll buttons — a tap is one step, holding keeps scrolling until the finger lifts', async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone });
  await ready(page);
  await page.eval(`document.getElementById('tbKeys').click()`);
  await page.waitFor(`!document.getElementById('keysBar').hidden`, { what: 'the keys bar' });
  const at = id => page.eval(`(() => { const r = document.querySelector('#keysBar [data-key="${id}"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const wheels = async from => (await messages(page, from)).filter(m => m.t === 'w');
  // Both in view as the bar opens, without sliding it sideways.
  const inView = await page.eval(`['scrollUp', 'scrollDown'].every(id => { const r = document.querySelector('#keysBar [data-key="' + id + '"]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })`);
  assert.equal(inView, true, 'both scroll buttons fit on the screen');
  // …and not under the bar's own close button, on a small phone too.
  for (const view of [{ ...PHONE, width: 375, height: 667 }, PHONE]) {
    await page.setView({ view });
    const clear = await page.eval(`document.querySelector('#keysBar [data-key="scrollDown"]').getBoundingClientRect().right <= document.getElementById('keysClose').getBoundingClientRect().left`);
    assert.equal(clear, true, `the scroll buttons clear of the close button at ${view.width}`);
  }

  // A tap: one step down, about a mouse wheel's notch.
  const down = await at('scrollDown');
  let n = await count(page);
  await page.tap(down.x, down.y);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'w')`, { what: 'a scroll step' });
  await sleep(250);
  let w = await wheels(n);
  assert.deepEqual(w.map(m => [m.dx, m.dy]), [[0, 120]]);
  assert.equal(w[0].channel, 'input');

  // Held: nothing for a moment, then a steady scroll up, until the finger lifts.
  const up = await at('scrollUp');
  n = await count(page);
  await page.touch('touchStart', [{ x: up.x, y: up.y }]);
  await sleep(150);
  assert.equal((await wheels(n)).length, 0, 'a press only scrolls once it is clearly a hold');
  await sleep(750);
  await page.touch('touchEnd', []);
  await sleep(150);
  w = await wheels(n);
  const total = w.reduce((s, m) => s + m.dy, 0);
  assert.ok(w.length >= 3 && w.every(m => m.dx === 0 && m.dy < 0), `a stream of upward scrolls (${JSON.stringify(w.map(m => m.dy))})`);
  assert.ok(total <= -120 && total >= -1000, `about half a second of scrolling: ${total}`);
  const after = await count(page);
  await sleep(300);
  assert.equal((await wheels(after)).length, 0, 'it stops when the finger lifts');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('a newer Perch for the Mac: offered over the picture, and started from here after a second tap', async () => {
  const page = await openPage(stack, demoUrl({ update: '9.9.9' }));
  await ready(page);
  const note = `document.querySelector('#banners [data-id="update"]')`;
  await page.waitFor(`!!${note}`, { what: 'the update note' });
  assert.match(await page.eval(`${note}.textContent`), /Perch 9\.9\.9 is out/);
  await page.eval(`${note}.querySelector('button.btn').click()`);
  assert.match(await page.eval(`${note}.textContent`), /Update Perch now\?/, 'a second tap first: the session ends');
  assert.equal(await page.eval(`document.getElementById('demoLog').textContent.includes('"t":"update"')`), false, 'nothing sent yet');
  await page.eval(`${note}.querySelector('button.btn').click()`);
  await page.waitFor(`/Perch is updating/.test(${note}.textContent)`, { what: '"Perch is updating…"' });
  assert.equal(await page.eval(`document.getElementById('demoLog').textContent.includes('"t":"update"')`), true, 'asked for once');
  // Offered once on this device for each version: the next session doesn't show it again.
  const again = await openPage(stack, demoUrl({ update: '9.9.9' }));
  await ready(again);
  await sleep(300);
  assert.equal(await again.eval(`!!document.querySelector('#banners [data-id="update"]')`), false, 'not again for 9.9.9');
  await again.eval(`localStorage.removeItem('perch.prefs.v1')`);
  await again.close();
  await page.close();
});

test('no update offered: no note', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await sleep(300);
  assert.equal(await page.eval(`!!document.querySelector('#banners [data-id="update"]')`), false);
});

test('Settings: its search finds an action and does it, finds settings too, and Esc empties it then closes', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }));
  await ready(page);
  const n = (await messages(page)).length;
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbSearch');
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), false);
  assert.equal(await page.eval(`document.activeElement.id`), 'panelSearch', 'the cursor is in the search box');
  await page.type('sharp');
  await page.waitFor(`document.querySelector('#panelResults .panel-act')?.textContent === 'Picture: Sharp'`, { what: 'the action found' });
  await page.shot('viewer-demo-search-desktop');
  await page.key('Enter', 'Enter', { text: '\r' });
  await page.waitFor(`document.getElementById('moreMenu').hidden`, { what: 'Settings closed' });
  assert.equal((await messages(page, n)).filter(m => m.t === 'quality').at(-1)?.preset, 'sharp', 'the Mac is asked for Sharp');
  assert.equal(await page.eval(`document.getElementById('tbQuality').value`), 'sharp');
  // A setting: only its row and its heading are left; the section buttons give way.
  await page.key('S', 'KeyS', { modifiers: 11 });
  await page.waitFor(`document.activeElement.id === 'panelSearch'`, { what: 'Ctrl Alt Shift S opens the search' });
  await page.type('scroll speed');
  await page.waitFor(`!document.getElementById('scrollSpeedWrap').classList.contains('no-match')`);
  assert.equal(await page.eval(`document.getElementById('optAutoHide').closest('label').classList.contains('no-match')`), true);
  assert.equal(await page.eval(`document.getElementById('panelNav').hidden`), true);
  await page.key('Escape', 'Escape');
  assert.equal(await page.eval(`document.getElementById('panelSearch').value`), '', 'the first Esc empties the box');
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), false);
  assert.equal(await page.eval(`document.getElementById('optAutoHide').closest('label').classList.contains('no-match')`), false);
  await page.key('Escape', 'Escape');
  await page.waitFor(`document.getElementById('moreMenu').hidden`, { what: 'the second Esc closes Settings' });
  await page.type('zzzz');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('Settings on a phone: a sheet from the bottom, without the keyboard popping up', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'settings-phone' });
  await ready(page);
  await page.eval(`window.__perch.viewer._showToolbar()`);
  // (Opened directly: where the bar sits depends on what earlier tests chose.)
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  assert.notEqual(await page.eval(`document.activeElement.id`), 'panelSearch', 'Settings alone doesn’t open the phone keyboard');
  const box = await page.eval(`(() => { const r = document.getElementById('moreMenu').getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight }; })()`);
  assert.ok(box.left <= 1 && Math.abs(box.right - box.w) <= 1 && Math.abs(box.bottom - box.h) <= 1, `a sheet across the bottom: ${JSON.stringify(box)}`);
  assert.ok((await page.eval(`document.querySelectorAll('#panelNav .panel-chip').length`)) >= 4, 'buttons for its sections');
  await page.shot('viewer-demo-settings-phone');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('phone: the Mac\'s screen goes off and on again from the bird\'s sheet, and the search finds it', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'dock-screen-off' });
  await ready(page);
  const n = await count(page);
  const open = async () => {
    const bird = await page.center('#birdFab');
    await page.tap(bird.x, bird.y);
    await page.waitFor(`!document.getElementById('moreMenu').hidden && !!document.querySelector('#panelTiles [data-action="screenOff"]')`,
      { what: 'the sheet with Screen off' });
  };
  await open();
  const tile = await page.center('#panelTiles [data-action="screenOff"]');
  await page.tap(tile.x, tile.y);
  await page.waitFor(`document.getElementById('tbBlack').getAttribute('aria-pressed') === 'true'`, { what: 'the screen off' });
  if (await page.eval(`document.getElementById('moreMenu').hidden`)) await open();
  await page.waitFor(`document.querySelector('#panelTiles [data-action="screenOff"]').getAttribute('aria-pressed') === 'true'`,
    { what: 'the tile shows it off' });
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  await page.eval(`(() => { const s = document.getElementById('panelSearch'); s.value = 'screen off'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.waitFor(`[...document.querySelectorAll('#panelResults .panel-act')].some(b => /screen off or on/.test(b.textContent))`,
    { what: 'the search finds it' });
  await page.eval(`[...document.querySelectorAll('#panelResults .panel-act')].find(b => /screen off or on/.test(b.textContent)).click()`);
  await page.waitFor(`document.getElementById('tbBlack').getAttribute('aria-pressed') === 'false'`, { what: 'the screen on again' });
  assert.deepEqual((await messages(page, n)).filter(m => m.t === 'hide').map(m => m.on), [true, false]);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('A phone gets the dock: the bird opens the sheet, its buttons work, and it can be dragged to the other side', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'dock-phone' });
  await ready(page);
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('dock', 'right'); v.prefs.set('dockY', 1); v._placeToolbar(); })()`);
  const shown = id => page.eval(`(() => { const el = document.getElementById('${id}'); return !!el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0; })()`);
  assert.equal(await shown('toolbar'), false, 'no bar on a phone');
  assert.equal(await shown('birdFab'), true, 'the bird button instead');
  assert.equal(await shown('kbdFab'), true, 'with the keyboard button');
  const bird = await page.center('#birdFab'), kbd = await page.center('#kbdFab');
  assert.ok(bird.x > 300 && Math.abs(bird.x - kbd.x) < 2 && bird.y < kbd.y, `the bird sits above the keyboard button, at the right: ${JSON.stringify({ bird, kbd })}`);

  // A tap on the bird: the sheet, with the Mac, its connection, the quality and the everyday buttons.
  await page.tap(bird.x, bird.y);
  await page.waitFor(`!document.getElementById('moreMenu').hidden`, { what: 'the sheet' });
  assert.equal(await page.text('#panelMac'), await page.text('#tbName'));
  assert.equal(await page.text('#panelConnWords'), 'Good connection');
  const tiles = await page.eval(`[...document.querySelectorAll('#panelTiles .panel-tile')].map(b => b.dataset.action)`);
  assert.ok(tiles.includes('keys') && tiles.at(-1) === 'disconnect', `tiles: ${tiles}`);
  assert.ok(!tiles.includes('hideBar') && !tiles.includes('keyboard'));
  assert.notEqual(await page.eval(`document.activeElement.id`), 'panelSearch', 'no phone keyboard');
  await page.shot('viewer-dock-sheet-phone');
  // Sharp, from the sheet: the Mac is told, and the sheet stays open to show it.
  const from = await count(page);
  const sharp = await page.center('#panelTiles [data-quality="sharp"]');
  await page.tap(sharp.x, sharp.y);
  await page.waitFor(`window.__perch.demoMessages.some(m => m.t === 'quality' && m.preset === 'sharp')`, { what: 'quality sharp' });
  assert.ok((await messages(page, from)).some(m => m.t === 'quality' && m.preset === 'sharp'));
  assert.equal(await page.eval(`document.querySelector('#panelTiles [data-quality="sharp"]').getAttribute('aria-pressed')`), 'true');
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), false);
  // Keys: the sheet closes and the keys bar comes up.
  const keys = await page.center('#panelTiles [data-action="keys"]');
  await page.tap(keys.x, keys.y);
  await page.waitFor(`document.getElementById('moreMenu').hidden && !document.getElementById('keysBar').hidden`, { what: 'the keys bar' });
  // The dock moves up clear of the keys bar (on the next frame).
  await page.waitFor(`document.getElementById('dock').getBoundingClientRect().bottom <= document.getElementById('keysBar').getBoundingClientRect().top + 1`,
    { what: 'the dock above the keys bar' });
  await page.eval(`document.getElementById('tbKeys').click()`);
  await sleep(300); // the dock settles back down once the keys bar has gone

  // Dragged up and across: it stays on the left, higher up, and a drag doesn't open the sheet.
  const b = await page.center('#birdFab');
  await page.touch('touchStart', [{ x: b.x, y: b.y }]);
  for (let i = 1; i <= 8; i++) { await page.touch('touchMove', [{ x: b.x - i * 40, y: b.y - i * 40 }]); await sleep(16); }
  await page.touch('touchEnd', []);
  await sleep(200);
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true, 'a drag is not a tap');
  const after = await page.center('#birdFab');
  assert.ok(after.x < 80 && after.y < b.y - 200, `moved to the left and up: ${JSON.stringify(after)}`);
  assert.equal(await page.eval(`window.__perch.viewer.prefs.get('dock')`), 'left');

  // The bar instead, chosen in Settings.
  await page.eval(`(() => { const s = document.getElementById('optDock'); s.value = 'bar'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await shown('birdFab'), false);
  assert.equal(await shown('toolbar'), true, 'the bar is back');
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('dock', 'right'); v.prefs.set('dockY', 1); })()`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('A tablet keeps the bar, and a computer never sees the dock', async () => {
  for (const [view, ua] of [[{ width: 1024, height: 768, mobile: true }, UA.ipad ?? UA.iphone], [DESKTOP, undefined]]) {
    const page = await openPage(stack, demoUrl({ log: '0' }), { view, ua });
    await ready(page);
    assert.equal(await page.eval(`document.getElementById('birdFab').hidden`), true, `no dock at ${view.width}×${view.height}`);
    assert.equal(await page.eval(`document.getElementById('dockWrap').hidden`), true);
    await page.close();
  }
});

test('Controls on a phone: a two-finger tap made a right click, the sheet’s buttons chosen, and the setup copied and pasted back', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE, ua: UA.iphone, name: 'controls-phone' });
  await ready(page);
  await directTouch(page);
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  await page.eval(`document.getElementById('optControls').click()`);
  await page.waitFor(`!document.getElementById('controlsEditor').hidden`, { what: 'the Controls editor' });
  assert.equal(await page.eval(`document.getElementById('ceTabTouch').getAttribute('aria-selected')`), 'true', 'a phone starts on Touch');
  assert.equal(await page.eval(`document.getElementById('ceTabMouse').hidden`), true, 'no mouse tab on a phone');
  // Two-finger tap → right click.
  await page.eval(`(() => { const s = document.querySelector('#ceGestures [data-id="twoTap"] select'); s.value = 'click:right'; s.dispatchEvent(new Event('change')); })()`);
  assert.match(await page.text('#ceGestures [data-id="twoTap"]'), /also on: Long press/, 'says long press does that too');
  await page.shot('viewer-controls-phone');
  await page.click('#controlsDone');
  let n = await count(page);
  await page.touch('touchStart', [{ x: 150, y: 400, id: 0 }, { x: 230, y: 400, id: 1 }]);
  await sleep(40);
  await page.touch('touchEnd', []);
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'b' && m.b === 2)`, { what: 'a right click from two fingers' });

  // The sheet: Paste taken off, Controls added and moved to the front.
  await page.eval(`window.__perch.viewer.controls.open('ceTabBars')`);
  await page.eval(`(() => { const b = document.querySelector('#ceTiles [data-id="paste"] input'); b.checked = false; b.dispatchEvent(new Event('change')); })()`);
  await page.eval(`(() => { const b = document.querySelector('#ceTiles [data-id="controls"] input'); b.checked = true; b.dispatchEvent(new Event('change')); })()`);
  for (let i = 0; i < 20 && !(await page.eval(`document.querySelector('#ceTiles [data-id="controls"] .ce-move[data-d="-1"]').disabled`)); i++) {
    await page.eval(`document.querySelector('#ceTiles [data-id="controls"] .ce-move[data-d="-1"]').click()`);
  }
  await page.click('#controlsDone');
  await page.eval(`window.__perch.viewer._toggleMenu(true)`);
  const tiles = await page.eval(`[...document.querySelectorAll('#panelTiles .panel-tile')].map(b => b.dataset.action)`);
  assert.equal(tiles[0], 'controls');
  assert.ok(!tiles.includes('paste'), `tiles: ${tiles}`);
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);

  // Copy the setup, put everything back, then paste it: the two-finger right click and the sheet come back.
  await page.eval(`window.__perch.viewer.controls.open('ceTabShare')`);
  const code = await page.eval(`document.getElementById('ceCode').value`);
  assert.match(code, /^perch-controls-1:/);
  await page.eval(`document.getElementById('ceResetAll').click()`);
  assert.deepEqual(await page.eval(`window.__perch.viewer.prefs.get('gestures')`), {});
  await page.eval(`(() => { const t = document.getElementById('ceImport'); t.value = ${JSON.stringify('from my iPad: ')} + ${JSON.stringify(code)}; document.getElementById('ceApply').click(); })()`);
  assert.match(await page.text('#ceShareMsg'), /now uses that setup/);
  assert.deepEqual(await page.eval(`window.__perch.viewer.prefs.get('gestures')`), { twoTap: 'click:right' });
  assert.equal((await page.eval(`window.__perch.viewer.prefs.get('tiles')`))[0], 'controls');
  // Leave this browser as it was for the tests after.
  await page.eval(`document.getElementById('ceResetAll').click()`);
  await page.eval(`window.__perch.viewer.controls.close()`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('Controls on a computer: a shortcut of my own, the mouse’s back button, and buttons taken off the bar', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: DESKTOP, name: 'controls-desktop' });
  await ready(page);
  await page.eval(`window.__perch.viewer.controls.open()`);
  assert.equal(await page.eval(`document.getElementById('ceTabKeys').getAttribute('aria-selected')`), 'true', 'a computer starts on Keyboard');
  assert.equal(await page.eval(`document.querySelectorAll('#ceHotkeys .ce-hotkey').length`), 3, 'the usual three: the toolbar, search and help');
  // Add Ctrl+Alt+M by pressing it, and make it Mission Control.
  await page.click('#ceAddHotkey');
  await page.key('m', 'KeyM', { modifiers: 1 | 2 });
  await page.waitFor(`document.querySelectorAll('#ceHotkeys .ce-hotkey').length === 4`, { what: 'the new shortcut' });
  await page.eval(`(() => { const rows = [...document.querySelectorAll('#ceHotkeys .ce-hotkey')]; const s = rows.at(-1).querySelector('select');
    s.value = 'mac:missionControl'; s.dispatchEvent(new Event('change')); })()`);
  // A shortcut with no Ctrl, Alt or Cmd is refused (it would eat typing).
  await page.click('#ceAddHotkey');
  await page.key('q', 'KeyQ');
  assert.match(await page.text('#ceHotkeyNote'), /Ctrl, Alt or Cmd/);
  await page.key('Escape', 'Escape');
  // The toolbar without Connection details.
  await page.eval(`window.__perch.viewer.controls.show('ceTabBars')`);
  await page.eval(`(() => { const b = [...document.querySelectorAll('#ceBar .ke-item')].find(l => /Connection details/.test(l.textContent)).querySelector('input');
    b.checked = false; b.dispatchEvent(new Event('change')); })()`);
  await page.shot('viewer-controls-desktop');
  await page.click('#controlsDone');
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('tbStats')).display`), 'none', 'off the bar');
  // The shortcut presses Mission Control (⌃↑) on the Mac rather than going there itself.
  await page.eval(`document.getElementById('surface').focus()`);
  let n = await count(page);
  await page.key('m', 'KeyM', { modifiers: 1 | 2 });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'k' && m.c === 'ArrowUp')`, { what: 'Mission Control' });
  assert.ok(!(await messages(page, n)).some(m => m.t === 'k' && m.c === 'KeyM'), 'the M itself stays here');
  // The mouse's back button: ⌘[ on the Mac (back, in browsers and the Finder).
  n = await count(page);
  await page.mouse('mouseMoved', 640, 400);
  await page.mouse('mousePressed', 640, 400, { button: 'back', buttons: 8, clickCount: 1 });
  await page.mouse('mouseReleased', 640, 400, { button: 'back', buttons: 0, clickCount: 1 });
  await page.waitFor(`window.__perch.demoMessages.slice(${n}).some(m => m.t === 'k' && m.c === 'BracketLeft')`, { what: '⌘[' });
  assert.ok(!(await messages(page, n)).some(m => m.t === 'b'), 'no button press on the Mac');
  // Leave this browser as it was.
  await page.eval(`window.__perch.viewer.controls.open('ceTabShare'); document.getElementById('ceResetAll').click(); window.__perch.viewer.controls.close()`);
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('tbStats')).display`) !== 'none', true);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

const tapOn = async (page, sel) => { const c = await page.center(sel); await page.tap(c.x, c.y); };

test('First run on a phone: three cards from the controls as they are, only once; the help sheet and a tip follow the controls too', async () => {
  let page = await openPage(stack, demoUrl({ log: '0', intro: '1' }), { view: PHONE, ua: UA.iphone, name: 'intro-phone' });
  await ready(page);
  await page.waitFor(`!document.getElementById('intro').hidden`, { what: 'the first card' });
  assert.equal(await page.text('#introTitle'), 'Your finger is the pointer', 'a phone starts in touchpad mode');
  assert.equal(await page.eval(`document.activeElement.id`), 'introNext');
  await page.shot('viewer-intro-phone-1');
  await tapOn(page, '#introNext');
  assert.equal(await page.text('#introTitle'), 'Two fingers to scroll');
  assert.match(await page.text('#introBody'), /two-finger double tap to see the whole screen again/);
  await tapOn(page, '#introNext');
  assert.equal(await page.text('#introTitle'), 'The bird has everything else');
  assert.equal(await page.text('#introNext'), 'Start');
  assert.equal(await page.eval(`document.getElementById('introSkip').hidden`), true);
  assert.equal(await page.eval(`!!document.querySelector('#introArt.bird svg')`), true, 'the bird itself on the card');
  await page.shot('viewer-intro-phone-3');
  await tapOn(page, '#introNext');
  assert.equal(await page.eval(`document.getElementById('intro').hidden`), true);
  assert.deepEqual(await page.eval(`window.__perch.viewer.prefs.get('introSeen')`), ['phone']);
  await page.close();

  // Next time: no cards. The help sheet says what the gestures do now, changed ones included.
  page = await openPage(stack, demoUrl({ log: '0', intro: '1' }), { view: PHONE, ua: UA.iphone, name: 'intro-phone-again' });
  await ready(page);
  await sleep(1200);
  assert.equal(await page.eval(`document.getElementById('intro').hidden`), true, 'seen once is enough');
  await page.eval(`window.__perch.viewer.prefs.set('gestures', { twoTap: 'act:keys', twoDoubleTap: 'none', threeTap: 'view:reset' })`);
  await tapOn(page, '#birdFab');
  await tapOn(page, '#panelHelp');
  await page.waitFor(`!document.getElementById('helpSheet').hidden`, { what: 'the help sheet' });
  assert.equal(await page.eval(`document.getElementById('moreMenu').hidden`), true, 'Settings closed under it');
  const help = await page.text('#helpBody');
  assert.match(help, /Two-finger tapSpecial keys bar/);
  assert.match(help, /Three-finger tapZoom back out to the whole screen/);
  assert.doesNotMatch(help, /Two-finger double tap/, 'nothing on it now, so not listed');
  assert.match(help, /The bird/);
  await page.shot('viewer-help-phone');
  await tapOn(page, '#helpDone');

  // Zooming in for the first time: how to zoom back out, wherever that is now. Once.
  await page.eval(`window.__perch.viewer.setView({ scale: 2, x: 0, y: 0 })`);
  await page.waitFor(`!!document.querySelector('#banners [data-id="tip-zoom"]')`, { what: 'the zoom tip' });
  assert.match(await page.text('#banners [data-id="tip-zoom"]'), /Three-finger tap to see the whole screen again/);
  await page.shot('viewer-tip-zoom-phone');
  await page.eval(`window.__perch.viewer.banners.hide('tip-zoom')`);
  await page.eval(`window.__perch.viewer.setView({ scale: 1, x: 0, y: 0 })`);
  await page.eval(`window.__perch.viewer.setView({ scale: 2, x: 0, y: 0 })`);
  await sleep(100);
  assert.equal(await page.eval(`!!document.querySelector('#banners [data-id="tip-zoom"]')`), false, 'only the first time');
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('The first-run cards come up only the first time, also when they were never closed or an older tab saves something', async () => {
  const open = async name => {
    const page = await openPage(stack, demoUrl({ log: '0', intro: '1' }), { view: PHONE, ua: UA.iphone, name });
    await ready(page);
    return page;
  };
  const up = page => page.eval(`!document.getElementById('intro').hidden`);
  const older = await open('intro-older');
  await older.waitFor(`!document.getElementById('intro').hidden`, { what: 'the first card' });
  await older.eval(`localStorage.removeItem('perch.prefs.v1')`);
  await older.eval(`window.__perch.viewer.prefs.values.introSeen = []; delete window.__perch.viewer.prefs.chosen.introSeen`); // (as a tab opened before all this)
  const first = await open('intro-left');
  await first.waitFor(`!document.getElementById('intro').hidden`, { what: 'the first card' });
  await first.close(); // (gone with the cards still up)
  let page = await open('intro-after-left');
  await sleep(1200);
  assert.equal(await up(page), false, 'left with the cards up: seen all the same');
  await page.close();
  await older.eval(`window.__perch.viewer.prefs.set('volume', 0.5)`);
  page = await open('intro-after-older');
  await sleep(1200);
  assert.equal(await up(page), false, 'a tab opened earlier saved something: still seen');
  // Another kind of device in the same browser (the bar instead of the bird, say) is not a first time.
  await page.eval(`window.__perch.viewer.prefs.set('dock', 'bar')`);
  await page.close();
  page = await open('intro-after-bar');
  await sleep(1200);
  assert.equal(await up(page), false, 'the bar chosen: still not a first time');
  // Where nothing is remembered they don't come up by themselves at all: every time would be the first.
  assert.deepEqual(await page.eval(`import('./js/viewer/help-ui.js').then(({ HelpUi }) => { const v = window.__perch.viewer;
    return [v.prefs.storage, { memoryOnly: true }].map(storage => new HelpUi({ $: v.$, env: {}, prefs: { storage } }).quiet); })`), [false, true]);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  await page.close();
  await older.close();
});

test('First run on a computer, and the help from the keyboard: ⌃⌥⇧/ opens it, and it lists my own shortcuts', async () => {
  const page = await openPage(stack, demoUrl({ log: '0', intro: '1' }), { view: DESKTOP, name: 'intro-desktop' });
  await ready(page);
  await page.waitFor(`!document.getElementById('intro').hidden`, { what: 'the first card' });
  assert.equal(await page.text('#introTitle'), 'Your mouse and keys go to the Mac');
  await page.shot('viewer-intro-desktop');
  // Keys drive the cards and nothing reaches the Mac meanwhile.
  const n = await count(page);
  await page.key('ArrowRight', 'ArrowRight');
  assert.equal(await page.text('#introTitle'), 'Everything else is on the bar');
  await page.key('Escape', 'Escape');
  assert.equal(await page.eval(`document.getElementById('intro').hidden`), true, 'Esc skips');
  assert.equal((await messages(page, n)).filter(m => m.t === 'k').length, 0, 'no keys went to the Mac');
  assert.deepEqual(await page.eval(`window.__perch.viewer.prefs.get('introSeen')`), ['computer']);

  await page.eval(`window.__perch.viewer.prefs.set('hotkeys', [{ combo: 'Ctrl+Alt+Shift+Slash', to: 'act:help' }, { combo: 'Ctrl+Alt+KeyM', to: 'mac:missionControl' }])`);
  await page.key('?', 'Slash', { modifiers: 1 | 2 | 8 });
  await page.waitFor(`!document.getElementById('helpSheet').hidden`, { what: 'the help sheet from its shortcut' });
  const help = await page.text('#helpBody');
  assert.match(help, /⌃⌥MMission Control/);
  assert.match(help, /Back buttonBack/);
  assert.doesNotMatch(help, /⌃⌥⇧S/, 'a shortcut taken away is gone');
  assert.doesNotMatch(help, /Two-finger/, 'no touch gestures on a computer');
  await page.shot('viewer-help-desktop');
  // "Show the first tips again" brings the cards back.
  await page.click('#helpIntro');
  assert.equal(await page.eval(`document.getElementById('intro').hidden`), false);
  await page.click('#introSkip');
  // Search finds it by "help" too.
  await page.eval(`window.__perch.viewer._toggleMenu(true, { search: true })`);
  await page.eval(`(() => { const s = document.getElementById('panelSearch'); s.value = 'gestures'; s.dispatchEvent(new Event('input')); })()`);
  assert.match(await page.text('#panelResults'), /Gestures and shortcuts/);
  await page.eval(`window.__perch.viewer._toggleMenu(false)`);
  await page.eval(`localStorage.removeItem('perch.prefs.v1')`);
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('the bar glides along its edge under the pointer, and shrinks to the bird and back', { timeout: 120_000 }, async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }));
  await ready(page);
  await page.eval(`(() => { const v = window.__perch.viewer; v.prefs.set('tbAutoHide', false); v.prefs.set('tbEdge', 'top'); v.prefs.set('tbPos', 0.5);
    for (const id of ['tbStats', 'tbFull', 'tbCapture']) document.getElementById(id).classList.add('user-hidden'); v._placeToolbar(); v._showToolbar(); })()`);
  await sleep(300);
  const rect = sel => page.eval(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; })()`);
  const has = c => page.eval(`document.getElementById('viewer').classList.contains(${JSON.stringify(c)})`);
  const saved = k => page.eval(`JSON.parse(localStorage.getItem('perch.prefs.v1'))[${JSON.stringify(k)}]`);
  const win = await page.eval(`({ w: innerWidth, h: innerHeight })`);

  // Picked up by its grip: as far as the pointer goes, so does the bar, and it starts without a jump.
  let was = await rect('#toolbar'), g = await page.center('#tbGrip');
  assert.ok(was.left > 40, `room to move: ${JSON.stringify(was)}`);
  await page.mouse('mouseMoved', g.x, g.y);
  await page.mouse('mousePressed', g.x, g.y, { button: 'left', clickCount: 1 });
  for (const dx of [-3, -11, -30, 17]) {
    await page.mouse('mouseMoved', g.x + dx, g.y + 8, { buttons: 1 });
    const now = await rect('#toolbar');
    assert.ok(Math.abs(now.left - (was.left + dx)) <= 1, `moved ${dx}: from ${was.left} to ${now.left}`);
  }
  // Into the corner, a little below the edge: it stops at the end and stays on top.
  await page.mouse('mouseMoved', 2, 60, { buttons: 1 });
  assert.ok(await has('tb-top'), 'still on top in the corner');
  assert.equal((await rect('#toolbar')).left, 0);
  await page.mouse('mouseMoved', g.x - 25, 20, { buttons: 1 });
  await page.mouse('mouseReleased', g.x - 25, 20, { button: 'left', clickCount: 1 });
  assert.ok(Math.abs((await rect('#toolbar')).left - (was.left - 25)) <= 1, 'left where it was let go');

  // Shrunk: the bird alone, where it was on the bar, and the picture has the bar's strip.
  const dot = await page.center('#dot');
  await page.click('#tbShrink');
  await page.waitFor(`document.getElementById('viewer').classList.contains('tb-mini')`, { what: 'the bird alone' });
  let bird = await rect('#tbBird');
  assert.ok(Math.abs((bird.left + bird.right) / 2 - dot.x) <= 2, 'the bird stays where it was');
  assert.ok((await rect('#toolbar')).w < 80);
  assert.equal((await rect('#surface')).top, 0, 'the picture is the whole window');
  assert.equal(await saved('tbMini'), true);
  await page.shot('viewer-bar-bird');

  // The bird drags along, and down the right side; letting go doesn't open the bar.
  let b = await page.center('#tbBird');
  await page.mouse('mousePressed', b.x, b.y, { button: 'left', clickCount: 1 });
  await page.mouse('mouseMoved', b.x + 100, b.y, { buttons: 1 });
  bird = await rect('#tbBird');
  assert.ok(Math.abs((bird.left + bird.right) / 2 - (b.x + 100)) <= 1.5, 'under the pointer');
  await page.mouse('mouseMoved', win.w - 10, 300, { buttons: 1 });
  await page.mouse('mouseMoved', win.w - 10, 333, { buttons: 1 });
  await page.mouse('mouseReleased', win.w - 10, 333, { button: 'left', clickCount: 1 });
  assert.ok(await has('tb-right') && await has('tb-mini'), 'on the right, still a bird');
  bird = await rect('#tbBird');
  assert.ok(Math.abs((bird.top + bird.bottom) / 2 - 333) <= 2, `at the pointer: ${JSON.stringify(bird)}`);
  assert.equal(await saved('tbEdge'), 'right');
  await page.shot('viewer-bar-bird-right');

  // A press opens the bar again.
  await sleep(50);
  await page.click('#tbBird');
  await page.waitFor(`!document.getElementById('viewer').classList.contains('tb-mini')`, { what: 'the bar back' });
  assert.ok((await rect('#toolbar')).h > 200);
  assert.equal(await page.eval(`document.getElementById('optMini').checked`), false);
  await page.shot('viewer-bar-back');
  assert.deepEqual(page.problems(), []);
  await page.close();
});

test('phone held sideways: two fingers scroll, a flick glides on, and a touch stops it without a click', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE_LANDSCAPE, ua: UA.iphone, name: 'flick' });
  await ready(page);
  const flick = async () => {
    const at = y => [{ id: 1, x: 340, y }, { id: 2, x: 500, y }];
    // Each with the time it is meant to happen, as from a touchscreen: on a busy computer the fingers would otherwise seem to
    // rest before they lift, which is no flick.
    let t = Date.now();
    await page.touch('touchStart', at(260), t);
    for (let y = 245; y >= 110; y -= 15) { await page.touch('touchMove', at(y), t += 14); await sleep(12); }
    const lifted = await count(page);
    await page.touch('touchEnd', [], t += 14);
    return lifted;
  };
  const way = list => list.filter(m => m.t === 'w').reduce((a, m) => a + m.dy, 0);
  await flick(); // slides the picture to its lower edge, if it has any to slide
  await sleep(1500);
  const from = await count(page), lifted = await flick();
  await sleep(1500);
  const under = way((await messages(page, from)).slice(0, lifted - from)), after = way(await messages(page, lifted));
  assert.ok(under > 80, `${under} px under the fingers`);
  assert.ok(after > 60, `${after} px after they lifted`);
  // (On a busy computer the fingers can rest too long before they lift, which is no flick: until one takes.)
  for (let i = 0; i < 6; i++) { await flick(); if (await page.eval(`!!window.__perch.viewer.pointer.gliding`)) break; }
  const n = await count(page);
  await page.tap(420, 200);
  await sleep(400);
  const then = await messages(page, n);
  assert.ok(!then.some(m => m.t === 'b'), 'no click: ' + JSON.stringify(then.filter(m => m.t !== 'w')));
  assert.ok(then.filter(m => m.t === 'w').length < 8, `${then.length} messages after the touch`);
});

test('back after a while away: a slow answer is waited for while anything arrives, and with nothing arriving it is lost', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'back' });
  await ready(page);
  await page.eval(`(() => { const v = window.__perch.viewer, s = v.session; window.__lost = 0; window.__bytes = 0; window.__more = 1000;
    s.lost = why => { window.__lost++; window.__why = why; };
    s.getStats = async () => new Map([['T', { type: 'transport', bytesReceived: window.__bytes += window.__more }]]);
    const on = v._message.bind(v); v._message = m => { if (m.t !== 'pong' || window.__pong) on(m); }; s.onmessage = m => v._message(m); })()`);
  await page.eval(`window.__perch.viewer._probe()`);
  await sleep(6500);
  assert.equal(await page.eval('window.__lost'), 0, 'bytes arrive: not lost, though 5 s are over');
  await page.eval(`window.__pong = true; window.__perch.viewer._ping()`);
  await page.waitFor(`window.__perch.viewer.probeN === 0`, { what: 'the answer' });
  await page.eval(`window.__pong = false; window.__more = 0; window.__perch.viewer._probe()`);
  await sleep(3500);
  assert.equal(await page.eval('window.__lost'), 0);
  await page.waitFor('window.__lost === 1', { timeoutMs: 4000, what: 'nothing arrives: lost' });
  assert.equal(await page.eval('window.__why'), 'no answer');
});

test('phone: the pointer is drawn by the page, under the finger at once, and goes where the Mac says after it stops', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, demoUrl(), { view: PHONE, ua: UA.iphone, name: 'own-pointer' });
  await ready(page);
  await page.waitFor(`document.querySelector('.own-pointer')?.hidden === false`, { what: 'the pointer' });
  assert.equal((await messages(page)).find(m => m.t === 'view').pointer, false, 'asked for a picture without it');
  // Its tip (hot spot) on the page, against where the viewer says the Mac's pointer is.
  const off = () => page.eval(`(() => { const v = window.__perch.viewer, r = document.querySelector('.own-pointer').getBoundingClientRect();
    const z = document.getElementById('video').getBoundingClientRect(), [vw, vh] = v.pointer.pictureSize(), k = Math.min(z.width / vw, z.height / vh);
    const x = z.left + (z.width - vw * k) / 2 + v.pointer.last.x * vw * k, y = z.top + (z.height - vh * k) / 2 + v.pointer.last.y * vh * k;
    return [r.left + r.width / 14 - x, r.top + r.height / 20 - y, r.left]; })()`);
  // Every touch move: read back in the very task that handled it, before anything could have come from the Mac.
  await page.eval(`(() => { window.__late = []; document.getElementById('surface').addEventListener('pointermove', () => {
    const v = window.__perch.viewer; window.__late.push([v.pointer.last.x, v.ownPointer.at.x]); }); })()`);
  const [, , from] = await off();
  await page.touch('touchStart', [{ x: 150, y: 400, id: 0 }]);
  for (let i = 1; i <= 8; i++) { await page.touch('touchMove', [{ x: 150 + 8 * i, y: 400 - 4 * i, id: 0 }]); await sleep(16); }
  const late = await page.eval('window.__late');
  assert.ok(late.length >= 6 && late.every(([a, b]) => a === b), JSON.stringify(late));
  const [dx, dy, to] = await off();
  assert.ok(Math.abs(dx) < 1 && Math.abs(dy) < 1 && to > from + 40, JSON.stringify([dx, dy, from, to]));
  await page.eval(`window.__perch.viewer._message({ t: 'curat', x: 0.25, y: 0.25 })`);
  assert.notEqual(await page.eval('window.__perch.viewer.pointer.last.x'), 0.25, 'not while the finger moves it');
  await page.touch('touchEnd', []);
  await page.waitFor('window.__perch.viewer.pointer.last.x === 0.25', { what: 'where the Mac says it is' });
  const settled = await off();
  assert.ok(Math.abs(settled[0]) < 1 && Math.abs(settled[1]) < 1, JSON.stringify(settled));
  await page.eval(`window.__perch.viewer._message({ t: 'cur', n: 0 })`);
  assert.equal(await page.eval(`document.querySelector('.own-pointer').hidden`), true, 'hidden on the Mac, hidden here');
  await directTouch(page);
  await page.waitFor(`window.__perch.demoMessages.filter(m => m.t === 'view').at(-1).pointer === true`, { what: 'the pointer back in the picture' });
});
