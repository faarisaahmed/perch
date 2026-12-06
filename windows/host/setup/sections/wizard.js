// The setup guide: Roost's first run, one step at a time, in plain words, for people who don't set up apps often.
// It opens by itself until a device is paired (sections/nav.js says whether this is the first visit), and Home's
// "Guided setup" brings it back. The steps that need doing are the real cards (authenticator app, pairing, startup
// and power), moved into the guide while their step shows and put back where they live when it moves on, so each
// has one implementation and the rest of the Control Center finds them as usual.
import { $, setText, show, say } from '../lib/dom.js';
import { qrSvg } from '../lib/qr.js';
import { setupSteps } from './home.js';

export const STEPS = ['welcome', 'app', 'totp', 'pair', 'ready'];

// Where to start: the first thing not done yet.
export function firstStep(st) {
  const [totp, pair] = setupSteps(st);
  if (!totp.done) return 'welcome';
  return pair.done ? 'ready' : 'pair';
}

export function wizard(ctx) {
  const steps = new Map([...document.querySelectorAll('#setup .wiz-step')].map(el => [el.dataset.step, el]));
  // Each borrowed card's home: a marker where it lives, to put it back.
  const homes = new Map();
  for (const slot of document.querySelectorAll('#setup .wiz-slot')) {
    const card = $(slot.dataset.card);
    const mark = document.createComment(` ${card.id} lives here; the setup guide borrows it `);
    card.before(mark);
    homes.set(card, { mark, slot });
  }
  let step = null;
  let showing = false;   // the guide is the section on screen
  let wasWaiting = null;  // the step that was waiting on something at the last render
  let started = false;   // the guide has been opened (by itself or by a click) and chose its first step

  const giveBack = () => {
    for (const [card, { mark }] of homes) if (card.parentElement !== mark.parentElement) mark.after(card);
    document.body.classList.remove('in-guide');
  };
  const borrow = (el) => {
    for (const slot of el.querySelectorAll('.wiz-slot')) slot.append($(slot.dataset.card));
    document.body.classList.add('in-guide');
  };

  function go(next, { focus = true } = {}) {
    if (!STEPS.includes(next)) next = 'welcome';
    if (next !== step) {
      giveBack();
      step = next;
      for (const [id, el] of steps) el.hidden = id !== step;
      borrow(steps.get(step));
    }
    render(ctx.state);
    start(ctx.state);
    if (focus) $('wizTitle').focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }

  // Straight to the code on the steps that show one, so there's nothing extra to find and press.
  function start(st) {
    if (!st) return;
    const visible = (id) => !$(id).closest('[hidden]');
    if (step === 'totp' && !st.totp?.set && visible('totpStartBtn') && !$('totpStartBtn').disabled) $('totpStartBtn').click();
    const paired = setupSteps(st)[1].done;
    if (step === 'pair' && !paired && visible('pairStartBtn') && !$('pairStartBtn').disabled && !st.pairing) $('pairStartBtn').click();
  }

  // No authenticator app: every 6-digit code off (the same switches as Sign-in's "When to ask for the 6-digit code"),
  // then on to pairing. Back from pairing skips the app's steps while the codes stay off.
  $('wizSkipCodes').addEventListener('click', async () => {
    const btn = $('wizSkipCodes');
    btn.disabled = true;
    say($('wizSkipError'), '');
    try {
      await ctx.post('updateSettings', { patch: { codeWithPasskey: false, codeWithBackup: false, codeWithPairing: false } });
      go('pair');
    } catch (e) {
      say($('wizSkipError'), e?.message ?? String(e));
    } finally {
      btn.disabled = false;
    }
  });

  $('wizBack').addEventListener('click', () => {
    let back = STEPS[Math.max(0, STEPS.indexOf(step) - 1)];
    if (back === 'totp' && setupSteps(ctx.state)[0].skipped) back = 'app';
    go(back);
  });
  $('wizNext').addEventListener('click', () => {
    if (step === 'ready') { ctx.go('home', { focus: true }); history.replaceState(null, '', '#home'); return; }
    go(STEPS[STEPS.indexOf(step) + 1]);
  });

  // The section on screen changed (sections/nav.js): borrowed cards go home whenever the guide isn't showing.
  document.addEventListener('roost:view', (e) => {
    showing = e.detail === 'setup';
    if (!showing) { giveBack(); return; }
    if (!started) { started = true; go(firstStep(ctx.state), { focus: false }); } else if (step) borrow(steps.get(step));
  });

  function render(st) {
    if (!st) return;
    // The first visit, with nothing set up: the guide opens by itself.
    if (!started && ctx.firstVisit && !location.hash.slice(1) && !setupSteps(st)[1].done) ctx.go('setup');
    if (!step) return;
    const i = STEPS.indexOf(step);
    setText($('wizTitle'), steps.get(step).dataset.title);
    setText($('wizCount'), `Step ${i + 1} of ${STEPS.length}`);
    for (const li of $('wizProgress').children) {
      const j = STEPS.indexOf(li.dataset.step);
      li.dataset.state = j < i ? 'done' : j === i ? 'current' : 'todo';
      if (j === i) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    }
    const [totp, pair] = setupSteps(st);
    // A step that needs something done waits for it; the button says what's next.
    const waiting = step === 'totp' ? !totp.done : step === 'pair' ? !pair.done : false;
    const next = $('wizNext');
    next.disabled = waiting;
    setText(next, step === 'welcome' ? 'Start' : step === 'app' ? 'I have the app' : step === 'ready' ? 'Finish' : 'Next');
    show($('wizBack'), i > 0);
    setText($('wizWait'), step === 'totp' ? (totp.done ? 'Done: Roost is in the app.' : 'Waiting for the 6-digit code…')
      : step === 'pair' ? (waiting ? 'Waiting for your phone…' : 'Paired.') : '');
    // Just done in the card: the next step is one press away.
    if (wasWaiting === step && !waiting && showing) next.focus({ preventScroll: true });
    wasWaiting = waiting ? step : null;
    if (step === 'ready') ready(st);
  }

  let shownUrl = null;
  function ready(st) {
    const url = (st.sites ?? []).find(s => s.official)?.url ?? (st.sites ?? [])[0]?.url ?? '';
    if (url === shownUrl) return;
    shownUrl = url;
    setText($('wizConnectUrl'), url);
    $('wizConnectQr').replaceChildren(...(url ? [qrSvg(url, 'QR code for Roost\u2019s sign-in page: scan it with your phone')] : []));
  }

  return { render };
}
