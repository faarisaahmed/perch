import test from 'node:test';
import assert from 'node:assert/strict';
import { Away, AWAY_MS, JUST_BACK_MS } from '../../site/js/viewer/away.js';

function clock() {
  const c = { t: 1000, hidden: false };
  c.away = new Away({ now: () => c.t, hidden: () => c.hidden });
  c.hide = () => { c.hidden = true; return c.away.change(); };
  c.show = () => { c.hidden = false; return c.away.change(); };
  return c;
}

test('coming back after a while away checks the connection; a glance away does not', () => {
  const c = clock();
  assert.equal(c.hide(), false);
  c.t += AWAY_MS - 1;
  assert.equal(c.show(), false, 'away under AWAY_MS');
  c.hide();
  c.t += AWAY_MS;
  assert.equal(c.show(), true, 'away AWAY_MS');
  assert.equal(c.show(), false, 'a second visible event is not another return');
});

test('a page that starts hidden (opened in the background) counts from then', () => {
  const c = { t: 0, hidden: true };
  const away = new Away({ now: () => c.t, hidden: () => c.hidden });
  c.t = AWAY_MS + 5;
  c.hidden = false;
  assert.equal(away.change(), true);
});

test('a drop goes unseen while hidden and in the first moments back; one watched gets the countdown', () => {
  const c = clock();
  assert.equal(c.away.unseen(), false, 'in view all along');
  c.hide();
  assert.equal(c.away.unseen(), true, 'hidden');
  c.t += 30000;
  c.show();
  assert.equal(c.away.unseen(), true, 'just back');
  c.t += JUST_BACK_MS;
  assert.equal(c.away.unseen(), false, 'back a while');
  c.hide();
  c.t += 1000;
  c.show();
  assert.equal(c.away.unseen(), false, 'a glance away is not being away');
});
