import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTIONS, matches, searchActions } from '../../site/js/viewer/actions.js';

test('search: every word typed starts a word of the text, in any order and case', () => {
  assert.equal(matches('ref pic', 'Refresh the picture'), true);
  assert.equal(matches('PICTURE refresh', 'Refresh the picture'), true);
  assert.equal(matches('icture', 'Refresh the picture'), false, 'from the start of a word only');
  assert.equal(matches('', 'anything'), true);
  assert.equal(matches('device', 'Paste this device’s clipboard'), true, 'a curly apostrophe splits the word');
});

test('search: the label beats the other words, and nothing typed gives nothing', () => {
  assert.deepEqual(searchActions('sharp').map(a => a.id), ['sharp']);
  assert.deepEqual(searchActions('frozen').map(a => a.id), ['refresh', 'forceQuit'], 'found by its other words');
  assert.equal(searchActions('clip')[0].id, 'paste');
  // "quality" is only in the other words of the three presets: all three, in order.
  assert.deepEqual(searchActions('quality').map(a => a.id), ['smooth', 'balanced', 'sharp']);
  assert.deepEqual(searchActions('  '), []);
  assert.deepEqual(searchActions('zzz'), []);
});

test('search: only what is available here, and at most six', () => {
  assert.deepEqual(searchActions('sharp', { available: a => a.id !== 'sharp' }), []);
  assert.ok(searchActions('e', { max: 6 }).length <= 6);
});

test('every action presses a control that is on the connect page, or sets the quality', () => {
  const html = readFileSync(new URL('../../site/connect.html', import.meta.url), 'utf8');
  const ids = new Set(ACTIONS.map(a => a.id));
  assert.equal(ids.size, ACTIONS.length, 'ids are unique');
  for (const a of ACTIONS) {
    if (a.quality) continue;
    assert.ok(html.includes(`id="${a.target}"`), `${a.id}: #${a.target} is on the page`);
  }
});
