// The first-run cards, the "Gestures and shortcuts" sheet and the one-time tips, on screen. What they say is
// viewer/help.js, from the controls as they are now.
import { deviceKind, helpSections, introCards, tipFor } from './help.js';
import { icon } from '../ui/icons.js';
import { forgets } from '../ui/prefs.js';

const TIP_MS = 8000;

export class HelpUi {
  // viewer: the Viewer (its $, _on, prefs, banners, controls and what this device is).
  constructor(viewer) {
    this.v = viewer;
    this.$ = viewer.$;
    this.cards = null;
    this.at = 0;
    // Tests and the demo leave these out unless asked (?intro=1): they'd cover what a test taps.
    const env = viewer.env ?? {};
    this.quiet = !!(env.demo || env.test) && new URLSearchParams(location.search).get('intro') !== '1';
    // Where nothing is remembered every time would be the first, however often they were skipped (January 2027): only when asked there.
    this.quiet ||= forgets(viewer.prefs.storage);
  }

  wire() {
    const $ = this.$, on = (id, type, fn) => this.v._on($(id), type, fn);
    on('optHelp', 'click', () => this.open());
    on('panelHelp', 'click', () => this.open());
    on('helpDone', 'click', () => this.close());
    on('helpChange', 'click', () => { this.close(); this.v.controls.open(); });
    on('helpIntro', 'click', () => { this.close(); this.showIntro({ again: true }); });
    this.v._on($('helpSheet'), 'keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
    on('introNext', 'click', () => this._step(1));
    on('introSkip', 'click', () => this.closeIntro());
    this.v._on($('intro'), 'keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeIntro(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); this._step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this._step(-1); }
    });
    // The phone's keyboard opening for the first time: where the special keys are.
    on('softkbd', 'focus', () => { if (this.v.touchFirst) this.tip('keyboard'); });
  }

  // What the help needs to know about this device and its controls.
  ctx() {
    const v = this.v, p = k => v.prefs.get(k);
    return {
      kind: deviceKind({ touchFirst: v.touchFirst, phone: v.phone }),
      touchpad: !!v._touchpad?.(), apple: !!v.apple, swapCtrlCmd: !v.apple && !!p('swapCtrlCmd'), canCapture: !!v.canCapture,
      gestures: p('gestures'), mouseButtons: p('mouseButtons'), hotkeys: p('hotkeys'), swipe: p('swipe'), padSwipe: p('padSwipe'),
    };
  }

  // --- the sheet ---

  open() {
    this.v._toggleMenu(false);
    this.closeIntro();
    this.render();
    this.$('helpSheet').hidden = false;
    this.$('helpDone').focus({ preventScroll: true });
  }

  close() {
    const sheet = this.$('helpSheet');
    if (sheet.hidden) return;
    sheet.hidden = true;
    this.v.surface.focus({ preventScroll: true });
  }

  render() {
    const body = this.$('helpBody');
    body.replaceChildren(...helpSections(this.ctx()).map(sec => {
      const wrap = document.createElement('div');
      wrap.className = 'help-sec';
      wrap.dataset.sec = sec.id;
      const h = document.createElement('h3');
      h.textContent = sec.title;
      const dl = document.createElement('dl');
      for (const [how, what] of sec.rows) {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = how;
        const dd = document.createElement('dd');
        dd.textContent = what;
        row.append(dt, dd);
        dl.append(row);
      }
      wrap.append(h, dl);
      return wrap;
    }));
  }

  // --- the first-run cards ---

  // Once in this browser, unless asked again from the sheet.
  maybeIntro() {
    if (this.quiet || this.v.guest || this.v.over || this.v.prefs.get('introSeen')?.length) return;
    this.showIntro();
  }

  showIntro({ again = false } = {}) {
    if (!again && this.quiet) return;
    this.cards = introCards(this.ctx());
    this.at = 0;
    this.$('intro').hidden = false;
    // Seen as soon as they're up: counted only once they were closed, they came back after every reload, lost connection or
    // closed tab until someone went through them (January 2027).
    const kind = this.ctx().kind, seen = this.v.prefs.get('introSeen') ?? [];
    if (!seen.includes(kind)) this.v.prefs.set('introSeen', [...seen, kind]);
    this._card();
    this.$('introNext').focus({ preventScroll: true });
  }

  closeIntro() {
    const el = this.$('intro');
    if (el.hidden) return;
    el.hidden = true;
    this.v.surface.focus({ preventScroll: true });
  }

  _step(d) {
    if (!this.cards) return;
    const at = this.at + d;
    if (at >= this.cards.length) return this.closeIntro();
    this.at = Math.max(0, at);
    this._card();
  }

  _card() {
    const $ = this.$, c = this.cards[this.at], last = this.at === this.cards.length - 1;
    const art = $('introArt');
    if (c.art === 'bird') {
      art.replaceChildren($('dot').querySelector('svg').cloneNode(true));
      art.classList.add('bird');
    } else {
      art.replaceChildren(icon(c.art, { size: 34 }));
      art.classList.remove('bird');
    }
    $('introTitle').textContent = c.title;
    $('introBody').textContent = c.body;
    $('introDots').replaceChildren(...this.cards.map((_, i) => {
      const d = document.createElement('i');
      if (i === this.at) d.className = 'on';
      return d;
    }));
    $('introNext').textContent = last ? 'Start' : 'Next';
    $('introSkip').hidden = last;
  }

  // --- one-time tips ---

  // The first time something happens (the keyboard opens, a pinch zooms in, a three-finger swipe), a short note on
  // what else goes with it. Each once on this device.
  tip(id) {
    if (this.quiet || this.v.guest || this.v.over || !this.$('intro').hidden) return;
    const seen = this.v.prefs.get('tipsSeen') ?? [];
    if (seen.includes(id)) return;
    const t = tipFor(id, this.ctx());
    if (!t) return;
    this.v.prefs.set('tipsSeen', [...seen, id]);
    const key = `tip-${id}`;
    this.v.banners.show(key, { kind: 'info', icon: 'help', title: t.title, body: t.body, dismissible: true,
      action: id === 'swipe' || id === 'zoom' ? { label: 'Change', onClick: () => { this.v.banners.hide(key); this.v.controls.open('ceTabTouch'); } } : undefined });
    clearTimeout(this.tipTimer);
    this.tipTimer = setTimeout(() => this.v.banners.hide(key), TIP_MS);
  }

  destroy() { clearTimeout(this.tipTimer); }
}
