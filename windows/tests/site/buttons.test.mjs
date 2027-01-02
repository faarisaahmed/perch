import test from 'node:test';
import assert from 'node:assert/strict';

// A page with just enough in it for the picture's mouse and keyboard.
const thing = () => {
  const on = {};
  return { addEventListener: (t, f) => (on[t] ??= []).push(f), removeEventListener() {}, fire: (t, e) => (on[t] ?? []).forEach(f => f(e)), focus() {}, setPointerCapture() {},
    querySelectorAll: () => [], classList: { contains: () => false, toggle() {} }, clientWidth: 1000, clientHeight: 600,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }) };
};
globalThis.window = thing();
globalThis.document = Object.assign(thing(), { body: {}, documentElement: {}, hidden: false, pointerLockElement: null });
const { PointerInput } = await import('../../site/js/viewer/pointer.js');
const { KeyboardInput } = await import('../../site/js/viewer/keyboard.js');

const mouse = () => {
  const sent = [], surface = thing(), session = { sendInput: m => sent.push(m), sendPointer: m => sent.push(m) };
  const p = new PointerInput({ surface, video: { videoWidth: 1000, videoHeight: 600 }, session, view: { get: () => ({ scale: 1, x: 0, y: 0 }), set() {} }, size: () => [1000, 600], onEdge: () => null });
  p.attach();
  let t = 1000;
  const fire = (type, o) => surface.fire(type, { type, pointerType: 'mouse', pointerId: 1, button: -1, buttons: 0, clientX: 500, clientY: 300, movementX: 0, movementY: 0, timeStamp: t += 50, preventDefault() {}, ...o });
  return { p, fire, buttons: () => sent.filter(m => m.t === 'b').map(m => `${m.b}${m.d ? '+' : '-'}`).join(' '), counts: () => sent.filter(m => m.t === 'b' && m.d).map(m => m.n) };
};

test('a second mouse button pressed while one is held gets there, and so does its release, in any order', () => {
  for (const locked of [true, false]) {
    let m = mouse();
    m.p.locked = locked;
    m.fire('pointerdown', { button: 2, buttons: 2 }); // aim
    m.fire('pointerrawupdate', { button: 0, buttons: 3 });
    m.fire('pointermove', { button: 0, buttons: 3 }); // shoot
    m.fire('pointermove', { buttons: 3, movementX: 5 });
    m.fire('pointermove', { button: 0, buttons: 2 });
    m.fire('pointermove', { button: 2, buttons: 2 }); // (Safari may name the one still held)
    m.fire('pointerup', { button: 2 });
    assert.equal(m.buttons(), '2+ 0+ 0- 2-', `captured: ${locked}`);
    assert.equal(m.p.buttons.size, 0);
    m = mouse();
    m.p.locked = locked;
    m.fire('pointerdown', { button: 0, buttons: 1 });
    m.fire('pointermove', { button: 2, buttons: 3 });
    m.fire('pointermove', { button: 0, buttons: 2 });
    m.fire('pointerup', { button: 2 });
    assert.equal(m.buttons(), '0+ 2+ 0- 2-', 'the first let go first');
  }
});

test('a captured mouse: two clicks count as a double one only in the same place', () => {
  for (const [far, counts] of [[300, [1, 1]], [1, [1, 2]]]) {
    const m = mouse();
    m.p.locked = true;
    m.fire('pointerdown', { button: 0, buttons: 1 }); m.fire('pointerup', { button: 0 });
    m.fire('pointermove', { movementX: far });
    m.fire('pointerdown', { button: 0, buttons: 1 }); m.fire('pointerup', { button: 0 });
    assert.deepEqual(m.counts(), counts, `${far} px apart`);
  }
});

test('a key held on the picture and let go after the focus moved (a shortcut of the page) is let go there too', () => {
  const sent = [], surface = thing(), toolbar = {};
  const k = new KeyboardInput({ surface, softkbd: thing(), keysBar: thing(), session: { sendInput: m => sent.push(m) }, swapCtrlCmd: () => false });
  k.attach();
  let stopped = 0;
  const key = (type, code, key, target, mods = {}) => window.fire(type, { type, code, key, target, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods, preventDefault() { stopped++; }, stopPropagation() {} });
  key('keydown', 'ControlLeft', 'Control', surface, { ctrlKey: true });
  key('keydown', 'ShiftLeft', 'Shift', surface, { ctrlKey: true, shiftKey: true });
  stopped = 0;
  key('keyup', 'ShiftLeft', 'Shift', toolbar, { ctrlKey: true });
  key('keyup', 'ControlLeft', 'Control', toolbar);
  key('keydown', 'Space', ' ', toolbar); key('keyup', 'Space', ' ', toolbar);
  assert.deepEqual(sent.map(m => m.c + (m.d ? '+' : '-')), ['ControlLeft+', 'ShiftLeft+', 'ShiftLeft-', 'ControlLeft-']);
  assert.equal(k.held.size, 0);
  assert.equal(stopped, 0, 'the toolbar keeps its own keys');
  // ⌘ as Ctrl, from a Mac: no key-up ever comes for the C pressed with it.
  sent.length = 0;
  const mac = new KeyboardInput({ surface, softkbd: thing(), keysBar: thing(), session: { sendInput: m => sent.push(m) }, swapCtrlCmd: () => true });
  const at = (type, code, key, target, metaKey) => mac._key({ type, code, key, target, metaKey, ctrlKey: false, altKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} });
  at('keydown', 'MetaLeft', 'Meta', surface, true); at('keydown', 'KeyC', 'c', surface, true); at('keyup', 'MetaLeft', 'Meta', toolbar, false);
  assert.equal(mac.held.size, 0);
});

test('Caps Lock: an Apple keyboard says only down for on and up for off, and the PC gets a whole press for each', () => {
  const make = apple => {
    const sent = [], k = new KeyboardInput({ surface: thing(), softkbd: thing(), keysBar: thing(), session: { sendInput: m => sent.push(m) }, swapCtrlCmd: () => false, apple });
    return { caps: (type, on) => k._key({ type, code: 'CapsLock', key: 'CapsLock', target: k.surface, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
      getModifierState: n => n === 'CapsLock' && on, preventDefault() {}, stopPropagation() {} }), said: () => sent.splice(0).map(m => m.c + (m.d ? '+' : '-')).join(' ') };
  };
  const mac = make(true);
  mac.caps('keydown', true); assert.equal(mac.said(), 'CapsLock+ CapsLock-');
  mac.caps('keyup', false); assert.equal(mac.said(), 'CapsLock+ CapsLock-');
  mac.caps('keydown', true); mac.caps('keyup', true); assert.equal(mac.said(), 'CapsLock+ CapsLock-', 'one that says both is pressed once');
  const off = make(true); off.caps('keyup', false); assert.equal(off.said(), 'CapsLock+ CapsLock-', 'on since before');
  const pc = make(false);
  pc.caps('keydown', true); pc.caps('keyup', true); assert.equal(pc.said(), 'CapsLock+ CapsLock-');
  pc.caps('keydown', false); pc.caps('keyup', false); assert.equal(pc.said(), 'CapsLock+ CapsLock-');
});

test('Enter typed right after a paste waits for it; not for ever, nor after the focus is gone', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const make = () => {
    const sent = [], k = new KeyboardInput({ surface: thing(), softkbd: thing(), keysBar: thing(), session: { sendInput: m => sent.push(m) }, swapCtrlCmd: () => false, onPasteKey: () => true });
    const key = (type, code, key, held) => k._key({ type, code, key, target: k.surface, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ctrlKey: held, preventDefault() {}, stopPropagation() {} });
    key('keydown', 'ControlLeft', 'Control', true); key('keydown', 'KeyV', 'v', true); key('keyup', 'ControlLeft', 'Control', false);
    key('keydown', 'Enter', 'Enter', false); key('keyup', 'Enter', 'Enter', false);
    return { k, key, said: () => sent.splice(0).map(m => m.t === 'rel' ? 'rel' : m.c + (m.d ? '+' : '-')).join(' ') };
  };
  let m = make();
  assert.equal(m.said(), 'ControlLeft+ ControlLeft-', 'a click meanwhile is a plain one');
  m.k.pasteKey();
  const all = m.said();
  assert.ok(all.indexOf('KeyV-') > 0 && all.indexOf('KeyV-') < all.indexOf('Enter+') && all.endsWith('Enter+ Enter-'), all);
  m.key('keydown', 'KeyA', 'a', false);
  assert.equal(m.said(), 'KeyA+', 'and nothing waits after it');
  m = make(); m.said();
  t.mock.timers.tick(3000);
  assert.ok(m.said().endsWith('Enter+ Enter-'), 'no paste came');
  m = make(); m.said();
  m.k.releaseAll(); t.mock.timers.tick(5000);
  assert.equal(m.said(), 'rel');
  // Another shortcut while the keys are still down: in order, and nothing stays down when the focus goes.
  m = make(); m.k.pasteOver(); m.said();
  m.key('keydown', 'ControlLeft', 'Control', true); m.key('keydown', 'KeyV', 'v', true); m.key('keydown', 'KeyA', 'a', true); m.key('keyup', 'ControlLeft', 'Control', false);
  assert.equal(m.said(), 'ControlLeft+', 'the letting go waits behind the A');
  m.k.releaseAll();
  assert.equal(m.said(), 'rel');
});
