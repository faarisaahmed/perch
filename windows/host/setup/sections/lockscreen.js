// "Unlock this PC from your devices": only Windows' own system account can see or type on the lock screen, so this puts
// a small service on the PC for it (docs/WINDOWS-APP.md). Windows asks for an administrator once, at the PC. The
// snapshot's `app` says how it stands: {os, lockScreen, lockScreenError}; the answer comes after Windows' prompt, so
// until then the switch shows what was asked for.
import { $, setText, say, busy } from '../lib/dom.js';

const WAIT_MS = 3 * 60_000; // nobody answered Windows' prompt: stop waiting

// -> {tone, chip, status, available}
export function lockScreenState(app, asked = null) {
  if (app?.os !== 'windows') return { tone: 'neutral', chip: 'Unknown', available: false, status: 'Waiting for Roost on this PC.' };
  if (asked !== null && asked !== !!app.lockScreen) return { tone: 'warn', chip: 'Waiting for you', available: true,
    status: 'Windows is asking, on this PC, whether Roost may make changes. Choose Yes there.' };
  if (app.lockScreen) return { tone: 'good', chip: 'On', available: true,
    status: 'When this PC is locked, you see its lock screen on your device and type your PIN or password there.' };
  return { tone: 'neutral', chip: 'Off', available: true, status: 'When this PC is locked, someone has to unlock it here.' };
}

export function lockScreen(ctx) {
  const toggle = $('setLockScreen');
  const error = $('lockScreenMsg');
  let saving = false;
  let asked = null;
  let askedAt = 0;
  let lastError = null;

  toggle.addEventListener('change', async () => {
    const want = toggle.checked;
    saving = true;
    lastError = ctx.state?.app?.lockScreenError ?? null;
    const r = await busy(null, error, async () => { await ctx.post('lockScreen', { on: want }); return true; });
    saving = false;
    if (r) { asked = want; askedAt = Date.now(); } else toggle.checked = !want;
    render(ctx.state);
  });

  function render(st) {
    if (!st) return;
    const app = st.app;
    if (asked !== null) {
      // The old error is gone once this was asked for: the same one again is a new answer (No, chosen twice).
      if (!app?.lockScreenError) lastError = null;
      const refused = app?.lockScreenError && app.lockScreenError !== lastError;
      if (!!app?.lockScreen === asked) asked = null;
      else if (refused || Date.now() - askedAt > WAIT_MS) {
        say(error, refused ? `It wasn't changed: ${app.lockScreenError}` : 'Windows didn\'t answer. Try again when you\'re at your PC.');
        asked = null;
      }
    }
    if (asked === null && !saving) lastError = app?.lockScreenError ?? null;
    const a = lockScreenState(app, asked);
    setText($('lockScreenChip'), a.chip);
    $('lockScreenChip').dataset.tone = a.tone;
    setText($('lockScreenStatus'), a.status);
    if (!saving) toggle.checked = asked ?? !!app?.lockScreen;
    toggle.disabled = saving || !a.available;
  }

  return { render, tick: (st) => { if (asked !== null) render(st); } };
}
