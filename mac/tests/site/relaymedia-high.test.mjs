// Over the relay the page says itself whether the computer may send H.264's High profile (ui/relaymedia.js
// highProfileSupported): a third of the bits for the same picture in latency.bench.mjs, December 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { highProfileSupported } from '../../site/js/ui/relaymedia.js';

const decoder = can => ({ isConfigSupported: async c => ({ supported: can(c.codec.startsWith('avc1.64') ? 'high' : 'base', c.hardwareAcceleration === 'prefer-hardware') }) });

test('High over the relay only where it decodes as well as Baseline', async () => {
  assert.equal(await highProfileSupported(decoder(() => true)), true);
  assert.equal(await highProfileSupported(decoder((p, hw) => !hw)), true, 'both in software: no loss');
  assert.equal(await highProfileSupported(decoder(p => p === 'base')), false);
  assert.equal(await highProfileSupported(decoder((p, hw) => p === 'base' || !hw)), false, 'only Baseline in hardware');
  assert.equal(await highProfileSupported({ isConfigSupported: async () => { throw new TypeError('no'); } }), false);
  assert.equal(await highProfileSupported(undefined), false, 'no WebCodecs at all');
});
