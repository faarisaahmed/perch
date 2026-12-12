// The notes over the picture: one with a × goes away by itself (it was waiting there for a captured mouse to be let go
// of), a state without one stays, and one closed by hand doesn't come straight back.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// Just enough of a page for Banners and icon().
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.on = {}; this.textContent = ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...kids) { for (const k of kids) { if (typeof k === 'string') continue; k.parent = this; this.children.push(k); } }
  remove() { if (!this.parent) return; this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  replaceWith(n) { const p = this.parent; p.children[p.children.indexOf(this)] = n; n.parent = p; this.parent = null; }
  replaceChildren() { for (const c of this.children) c.parent = null; this.children = []; }
  addEventListener(t, f) { this.on[t] = f; }
}
globalThis.document = { createElement: t => new El(t), createElementNS: (_, t) => new El(t) };
const { Banners, NOTE_MS } = await import('../../site/js/viewer/banners.js');

const ids = root => root.children.map(c => c.dataset.id);
const closeButton = el => el.children.find(c => c.className === 'banner-x');

test('a note with a × goes away by itself; a state stays', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const root = new El('div'), b = new Banners(root);
    b.show('update', { title: 'Perch 9.9.9 is out.', dismissible: true, ms: 12000 });
    b.show('slow', { kind: 'warn', title: 'The connection is slow.', dismissible: true });
    b.show('locked', { title: 'Your Mac is locked.' });
    assert.deepEqual(ids(root), ['update', 'slow', 'locked']);
    mock.timers.tick(NOTE_MS);
    assert.deepEqual(ids(root), ['update', 'locked'], 'the slow note, after NOTE_MS');
    mock.timers.tick(12000 - NOTE_MS);
    assert.deepEqual(ids(root), ['locked'], 'the update offer, after its own 12 s');
    mock.timers.tick(10 * 60_000);
    assert.deepEqual(ids(root), ['locked'], 'a state stays while it lasts');
    assert.equal(b.has('slow'), false);
  } finally { mock.timers.reset(); }
});

test('gone by itself, the same note can come again; closed by hand, it waits for the situation to change', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const root = new El('div'), b = new Banners(root);
    const mic = { kind: 'warn', title: "Couldn't start the microphone.", dismissible: true };
    b.show('mic', mic);
    mock.timers.tick(NOTE_MS);
    b.show('mic', mic);
    assert.deepEqual(ids(root), ['mic'], 'a second try that fails says so again');
    closeButton(root.children[0]).on.click();
    b.show('mic', mic);
    assert.deepEqual(ids(root), [], 'closed by hand: not straight back');
    b.hide('mic');
    b.show('mic', mic);
    assert.deepEqual(ids(root), ['mic'], 'after the situation changed (hide), it can come again');
  } finally { mock.timers.reset(); }
});

test('a note replaced or hidden early: its old timer takes nothing away', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const root = new El('div'), b = new Banners(root);
    b.show('clip', { title: 'Copied from your Mac.', dismissible: true });
    mock.timers.tick(NOTE_MS - 1000);
    b.show('clip', { title: 'Pasted on your Mac.', dismissible: true });
    mock.timers.tick(1500);
    assert.deepEqual(ids(root), ['clip'], 'the new note keeps its full time');
    mock.timers.tick(NOTE_MS);
    assert.deepEqual(ids(root), []);
    b.show('capture', { title: 'The mouse is captured.', dismissible: true, ms: 4000 });
    b.hide('capture');
    b.show('locked', { title: 'Your Mac is locked.', ms: 0 });
    mock.timers.tick(60_000);
    assert.deepEqual(ids(root), ['locked']);
    b.clear();
    assert.deepEqual(ids(root), []);
  } finally { mock.timers.reset(); }
});
