import test from 'node:test';
import assert from 'node:assert/strict';
import { edgeFor, middleFor, stepFrom } from '../../site/js/viewer/bar.js';

test('the bar follows the pointer by the spot it was picked up at', () => {
  // A 900 px bar in a 1280 px window, picked up by its grip, 20 px in: every pixel of pointer is a pixel of bar.
  const left = x => Math.round(middleFor(x, 20, 900, 1280) * 1280 - 450);
  assert.equal(left(120), 100);
  assert.equal(left(121), 101);
  assert.equal(left(300), 280);
  assert.equal(left(0), 0, 'stops at the start');
  assert.equal(left(1200), 380, 'and at the end');
});

test('a bar as long as its edge stays where it is', () => {
  assert.equal(middleFor(500, 20, 1280, 1280), 0.5);
  assert.ok(Number.isFinite(middleFor(500, 20, 1400, 1280)));
  assert.equal(middleFor(5, 5, 10, 0), 0.5);
});

test('sliding into a corner keeps the edge; pulling well clear of it changes edge', () => {
  assert.equal(edgeFor('top', 3, 20, 1280, 800), 'top', 'the grip in the top left corner');
  assert.equal(edgeFor('top', 1277, 60, 1280, 800), 'top');
  assert.equal(edgeFor('top', 10, 200, 1280, 800), 'left', 'pulled down the left side');
  assert.equal(edgeFor('left', 20, 797, 1280, 800), 'left', 'and down into the next corner');
  assert.equal(edgeFor('top', 640, 700, 1280, 800), 'bottom');
  assert.equal(edgeFor('top', 640, 300, 1280, 800), 'top', 'still the nearest');
  assert.equal(edgeFor('top', 400, 190, 800, 200), 'bottom', 'a short window: a quarter of it is enough');
});

test('the arrow keys move it from where it is, not from beyond the end', () => {
  const at = stepFrom(0, 0.05, 900, 1280);
  assert.equal(Math.round(at * 1280 - 450), 64);
  assert.equal(stepFrom(1, 0.05, 900, 1280), 1 - 450 / 1280);
});
