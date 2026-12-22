// A launcher's #mac= fills in the backup sign-in, and a sign-in nobody answers ends in a message that names the likely
// cause and offers "Test from this device". Headless Chrome, real clicks, the local test broker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage } from './lib/browser.mjs';

let stack;
test.before(async () => { stack = await startStack(); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

test('a launcher that names the computer opens the backup sign-in with the name filled in', async () => {
  const page = await openPage(stack, `${stack.connectUrl({ device: 'passkey' })}#mac=Nobody-Here-0001`);
  await page.waitScreen('backup');
  assert.equal(await page.eval(`document.getElementById('macName').value`), 'nobody-here-0001');
  assert.equal(await page.eval('location.hash'), '', 'taken out of the address');
  assert.deepEqual(page.problems(), []);
});

test('nobody answers: the likely causes, then Test from this device says what this device reached', { timeout: 90_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl({ device: 'passkey' })}#mac=nobody-here-0002`);
  await page.waitScreen('backup');
  await page.eval(`document.getElementById('password').value = 'not-a-real-password-1'`);
  await page.click('#btnBackupGo');
  await page.waitScreen('message', { timeoutMs: 45000 });
  assert.equal(await page.text('#msgTitle'), 'No Mac answered to that name');
  assert.match(await page.text('#msgBody'), /^The likely reasons, most likely first: the Mac name is spelled differently/);
  assert.equal(await page.eval(`!document.getElementById('msgTest').hidden`), true);
  await page.click('#msgTest');
  await page.waitFor(`document.getElementById('msgTest').textContent === 'Test again'`, { timeoutMs: 20000 });
  const result = await page.text('#msgTestResult');
  assert.match(result, /^Public message services: 1 of 1 reached \(127\.0\.0\.1 yes\)\./);
  assert.match(result, /connection looks fine, so the problem is most likely on the Mac's side/);
  assert.deepEqual(page.problems(), []);
});
