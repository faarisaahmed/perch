// The whole way: the real roost.exe and host, a browser connected, the PC locked during the session; its lock screen is
// in the browser, the password typed there unlocks it, and the desktop's picture goes on, curtain and all. Only on a
// machine made for it (GitHub's): ROOST_LOCK_TEST holds the account's password, and Roost's input is really performed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { fromBase32, totp } from '../../host/src/totp.mjs';

const PASSWORD = process.env.ROOST_LOCK_TEST;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = join(ROOT, 'app/target/release/roost.exe');
const OUT = join(ROOT, 'tests/e2e/out');
const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const helper = (what) => execFileSync(APP, ['--lock-screen', what], { stdio: 'inherit' });

test('a PC locked during a session is unlocked from the browser', { skip: !PASSWORD }, async (t) => {
  mkdirSync(OUT, { recursive: true });
  const stack = await startStack();
  const home = mkdtempSync(join(tmpdir(), 'roost-lock-e2e-'));
  const setup = { port: await freePort(), key: randomBytes(32).toString('base64url') };
  const roost = spawn(APP, ['--allow-system-changes', '--node', process.execPath, '--host', join(ROOT, 'host/src/main.mjs')], {
    env: { ...process.env, ROOST_TEST: '1', ROOST_HOME: home, ROOST_SECRETS: 'file', ROOST_BROKERS: stack.broker.url, ROOST_ICE: 'none',
      ROOST_TEST_ORIGIN: `http://localhost:${stack.port}`, ROOST_RP_ID: 'localhost', ROOST_SITE: `${stack.base}connect.html`,
      ROOST_SETUP_PORT: String(setup.port), ROOST_SETUP_KEY: setup.key },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [roost.stdout, roost.stderr]) s.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${setup.port}`;
  const api = async (action, body) => {
    const res = await fetch(`${base}/api/${action}`, body === undefined ? { headers: { 'X-Roost-Key': setup.key } } : {
      method: 'POST', headers: { 'X-Roost-Key': setup.key, 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
    const json = await res.json();
    if (!res.ok) throw new Error(`${action}: ${json.error}`);
    return json;
  };
  const until = async (what, ok, ms = 20000) => {
    const t0 = Date.now();
    for (;;) {
      if (await Promise.resolve().then(ok).catch(() => false)) { t.diagnostic(`${what}: after ${Date.now() - t0} ms`); return; }
      if (Date.now() - t0 > ms) throw new Error(`${what}: not within ${ms} ms`);
      await sleep(50);
    }
  };
  let page, lastStep = 0, secret;
  const code = async () => { // each 30-second step works once
    while (Math.floor(Date.now() / 30000) === lastStep) await sleep(500);
    lastStep = Math.floor(Date.now() / 30000);
    return totp(secret, Date.now());
  };
  // What the viewer sees, as numbers: the mean brightness, and the number of pictures so far.
  const seen = () => page.eval(`(() => { const v = document.getElementById('video'), c = document.createElement('canvas'); c.width = 64; c.height = 36;
    const g = c.getContext('2d'); g.drawImage(v, 0, 0, 64, 36); const d = g.getImageData(0, 0, 64, 36).data; let s = 0;
    for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
    return { light: Math.round(s / (d.length / 4)), frames: v.getVideoPlaybackQuality().totalVideoFrames }; })()`);
  const shot = async (name) => {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, `lock-${name}.png`), Buffer.from(data, 'base64'));
    t.diagnostic(`${name}: ${JSON.stringify(await seen())}`);
  };
  const press = (type, k, c, vk, modifiers = 0) => page.send('Input.dispatchKeyEvent', { type, key: k, code: c, windowsVirtualKeyCode: vk, modifiers });
  const key = async (k, c, vk, modifiers) => { for (const type of ['rawKeyDown', 'keyUp']) await press(type, k, c, vk, modifiers); };
  // As on a keyboard, with Shift held for capitals (letters, digits and '-').
  const typeKeys = async (text) => {
    for (const ch of text) {
      const up = ch.toUpperCase(), big = /[A-Z]/.test(ch);
      if (big) await press('rawKeyDown', 'Shift', 'ShiftLeft', 16, 8);
      await key(ch, ch === '-' ? 'Minus' : /\d/.test(ch) ? `Digit${ch}` : `Key${up}`, ch === '-' ? 189 : up.charCodeAt(0), big ? 8 : 0);
      if (big) await press('keyUp', 'Shift', 'ShiftLeft', 16);
      await sleep(30);
    }
  };
  try {
    await until('Roost is up', async () => (await api('state')).rendezvous?.some(b => b.connected), 30000);
    // Switched on as the owner does, through Setup. (Windows' prompt answers itself on these machines.)
    assert.equal((await api('state')).app.lockScreen, false);
    await api('lockScreen', { on: true });
    await until('the helper is switched on', async () => { const { app } = await api('state'); if (app.lockScreenError) t.diagnostic(app.lockScreenError); return app.lockScreen; }, 30000);
    await api('updateSettings', { patch: { curtain: true } });
    const { result } = await api('totpStart', {});
    secret = fromBase32(result.secret);
    await api('totpConfirm', { code: await code() });
    // Roost's setup guide is open here too and makes a link of its own once the code is confirmed, in this one's place
    // ("no such pairing link", 27 December 2026): open the one that stays (as in app.test.mjs).
    let { result: pairing } = await api('pairStart', {});
    for (let same = 0; same < 4;) {
      await sleep(500);
      const now = (await api('state')).pairing;
      same = now?.link === pairing.link ? same + 1 : 0;
      pairing = now ?? (await api('pairStart', {})).result;
    }
    page = await openPage(stack, pairing.link.replace('connect.html#', `connect.html?test=1&brokers=${encodeURIComponent(stack.broker.url)}#`), { name: 'lock' });
    await page.waitScreen('pair', { timeoutMs: 20000 });
    await page.click('#btnCreate');
    await page.waitScreen('code', { timeoutMs: 20000 });
    await page.click('#code');
    await page.type(await code());
    await page.waitScreen('viewer', { timeoutMs: 20000 });
    await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'the PC\'s screen' });
    await sleep(4000);
    await shot('1-desktop');

    const note = `document.querySelector('#banners [data-id="locked"]')?.textContent ?? ''`;
    // Twice: the second time the helper, its pipes and Roost's side of them are new, in the same session.
    for (const round of [1, 2]) {
      const shown = log.split('showing the lock screen').length;
      execFileSync('rundll32.exe', ['user32.dll,LockWorkStation']);
      await until('the browser says the PC is locked', () => page.eval(`/Type its PIN or password here/.test(${note})`));
      await until('the lock screen is in the browser', async () => log.split('showing the lock screen').length > shown && (await seen()).light > 10);
      await sleep(2000);
      await shot(`${round}-2-locked`);
      await page.eval(`document.getElementById('surface').focus()`);
      await key(' ', 'Space', 32);
      await sleep(4000);
      await key('Backspace', 'Backspace', 8);
      await typeKeys(PASSWORD);
      await sleep(1500);
      await shot(`${round}-3-typed`);
      const before = (await seen()).frames;
      await key('Enter', 'Enter', 13);
      await until('unlocked, says the browser', () => page.eval(`!document.querySelector('#banners [data-id="locked"]')`));
      await until('the desktop\'s picture goes on', async () => (await seen()).frames > before + 3);
      await sleep(3000);
      await shot(`${round}-4-unlocked`);
    }
    assert.equal((await api('state')).state, 'connected', 'the same session all along');
    assert.equal(roost.exitCode, null);
    await api('lockScreen', { on: false });
    await until('the helper is switched off', async () => !(await api('state')).app.lockScreen, 30000);
    const there = () => { try { execFileSync('sc.exe', ['query', 'RoostLockScreen']); return true; } catch { return false; } };
    assert.equal(there(), false, 'the service is gone');
    assert.equal(existsSync(join(process.env.ProgramFiles, 'Roost', 'roost-lock-screen.exe')), false, 'and its program');
  } catch (e) {
    if (page) await shot('failed').catch(() => {});
    throw e;
  } finally {
    t.diagnostic(log.split('\n').filter(l => !/totp|code/i.test(l)).slice(-40).join('\n'));
    await stack.closePages();
    roost.kill();
    await sleep(1000);
    await stack.close();
    try { helper('remove'); } catch {}
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
});
