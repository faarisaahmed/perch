// Keys and typing → the PC. Three sources:
//   - a real keyboard while the PC's picture has focus (keydown/keyup → {t:"k"});
//   - a phone or tablet keyboard, which types into an invisible text box (→ {t:"txt"}, plus key presses for
//     Backspace, Enter, Tab and arrows);
//   - the Key deck: sticky Win, Ctrl, Alt and Shift, Esc, Tab, arrows and Windows shortcuts.
// Our own controls (the Dock, the Command palette, Tweaks) keep their keys.
import { keyMessage, altGrText, HeldKeys, pressMessages, SHORTCUTS, charToKey, textMessages, SHIFT, CTRL } from './keys.js';

// The Key deck's scroll buttons: a tap scrolls about as far as a mouse wheel's notch; holding scrolls steadily (about
// 800 px a second) after a short wait, so a quick tap never turns into a long scroll.
export const SCROLL_STEP_PX = 120, SCROLL_HOLD_PX = 40, SCROLL_HOLD_EVERY_MS = 50, SCROLL_HOLD_AFTER_MS = 350;

const OWN_KEYS = new Set(['Backspace', 'Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);

// The text box always holds one invisible character: Android keyboards don't report Backspace in an empty box.
const SENTINEL = ' ';

const META_KEY = /^(Meta|OS)(Left|Right)$/; // ⌘ itself, whatever it stands for

const AFTER_PASTE_MS = 3000; // longer than this what is typed doesn't wait for a paste

export class KeyboardInput {
  // shortcut(id): what a Key deck button with data-key="id" presses ({code, key, m}), or null.
  // onPasteKey(): Ctrl+V (⌘V with "⌘ is Ctrl") was pressed; true means the viewer pastes this device's clipboard on
  // the PC itself, so the key is held back and the browser's own paste event is let through.
  constructor({ surface, softkbd, keysBar, session, swapCtrlCmd, enabled = () => true, apple = false, onActivity = () => {}, shortcut = id => SHORTCUTS[id],
    onPasteKey = () => false, onScroll = () => {} }) {
    Object.assign(this, { surface, softkbd, keysBar, session, swapCtrlCmd, enabled, apple, onActivity, shortcut, onPasteKey, onScroll });
    this.heldBackV = false;
    this.held = new HeldKeys();
    this.down = new Set(); // this keyboard's keys held down now (its own codes)
    this.sticky = 0;       // modifier bits latched on the Key deck
    this.caps = null;      // Caps Lock here, as last seen (Apple keyboards)
    this.composing = false;
    this.listeners = [];
  }

  attach() {
    const on = (el, type, fn, opts) => { el.addEventListener(type, fn, opts); this.listeners.push([el, type, fn, opts]); };
    // Capture phase on window, so the picture gets keys before anything else can act on them.
    on(window, 'keydown', e => this._key(e), true);
    on(window, 'keyup', e => this._key(e), true);
    on(window, 'blur', () => this.releaseAll());
    on(document, 'visibilitychange', () => { if (document.hidden) this.releaseAll(); });

    const t = this.softkbd;
    on(t, 'beforeinput', e => this._beforeInput(e));
    on(t, 'input', () => this._afterInput());
    on(t, 'compositionstart', () => { this.composing = true; });
    on(t, 'compositionend', e => {
      this.composing = false;
      if (e.data) this._text(e.data);
      this._resetBox();
    });
    on(t, 'focus', () => this._resetBox());

    // Key deck buttons must not take focus away from the phone keyboard's text box (that would close the keyboard).
    on(this.keysBar, 'pointerdown', e => {
      if (!e.target.closest('button')) return;
      e.preventDefault();
      this._scrollHold(e);
    });
    // Lifted: a tap is one step. Cancelled (the bar itself was swiped sideways), left or the page hidden: nothing more.
    on(this.keysBar, 'pointerup', () => this._scrollStop(true));
    for (const type of ['pointercancel', 'pointerleave']) on(this.keysBar, type, () => this._scrollStop());
    on(window, 'blur', () => this._scrollStop());
    on(this.keysBar, 'click', e => this._keysBarClick(e));
  }

  detach() {
    this._scrollStop();
    for (const [el, type, fn, opts] of this.listeners) el.removeEventListener(type, fn, opts);
    this.listeners = [];
  }

  // Focus the invisible text box, which brings up a phone's keyboard. Must be called from a tap.
  showSoftKeyboard() {
    this._resetBox();
    this.softkbd.focus({ preventScroll: true });
  }

  _resetBox() {
    const t = this.softkbd;
    t.value = SENTINEL;
    try { t.setSelectionRange(SENTINEL.length, SENTINEL.length); } catch {}
  }

  hideSoftKeyboard() { this.softkbd.blur(); }

  get softKeyboardOpen() { return document.activeElement === this.softkbd; }

  // Lets go of every key and button on the PC (the viewer lost focus, so it would never see them come back up).
  releaseAll() {
    this.down.clear();
    const waited = this.afterPaste?.length; // (one let go may be among them)
    this.afterPaste = null;
    clearTimeout(this.afterTimer);
    if (this.held.size || this.sticky || waited) this.session.sendInput({ t: 'rel' });
    this.held.clear();
    this._setSticky(0);
  }

  // --- real keyboard ---

  // Is Ctrl held down on this keyboard itself (not a pinch, which browsers report as Ctrl and the wheel)?
  ctrlHeld() { return this.down.has('ControlLeft') || this.down.has('ControlRight'); }

  _key(e) {
    if (e.code) {
      if (e.type === 'keydown') this.down.add(e.code); else this.down.delete(e.code);
    }
    if (!this.enabled()) return;
    const target = e.target;
    const inSoft = target === this.softkbd;
    if (!inSoft && target !== this.surface && target !== document.body && target !== document.documentElement) {
      // Pressed on the picture, let go elsewhere (a shortcut of this page's moved the focus): the PC hears of it, and this page too.
      const up = e.type === 'keyup' && keyMessage(e, { swapCtrlCmd: this.swapCtrlCmd() });
      if (up) for (const m of this.held.handle(up, { physicalMeta: META_KEY.test(e.code) })) this._typed(m);
      return;
    }
    if (inSoft && (e.isComposing || this.composing || e.keyCode === 229)) return; // the phone keyboard's own business
    // In the text box, letters from a phone keyboard come through as text (beforeinput); a physical keyboard
    // attached to the tablet reports real key codes, so those, and the special keys, go as keys.
    if (inSoft && !e.code && !OWN_KEYS.has(e.key)) return;
    const special = altGrText(e);
    if (special) {
      e.preventDefault();
      e.stopPropagation();
      this.onActivity(e);
      // (AltGr itself went out as Alt, on Windows with a Ctrl before it, which may be ⌘ by now: not held while the text is typed.)
      for (const [c, k] of [...this.held.held]) if (/^(Alt|Control|Meta)/.test(c)) for (const m of this.held.handle({ t: 'k', c, k, d: false, m: 0 })) this._typed(m);
      this._typed({ t: 'txt', s: special });
      if (this.sticky) this._setSticky(0); // (latched for one key, and this was it)
      return;
    }
    const msg = keyMessage(e, { swapCtrlCmd: this.swapCtrlCmd() });
    if (!msg) return;
    // Paste: the browser's paste event (with this device's clipboard, pictures too) follows, if not prevented.
    if (msg.c === 'KeyV' && msg.d && msg.m === CTRL && !inSoft && !this.sticky && (e.ctrlKey || e.metaKey) && !e.altKey &&
        this.onPasteKey()) {
      this.onActivity(e);
      this.heldBackV = true;
      this.afterPaste ??= [];
      clearTimeout(this.afterTimer);
      this.afterTimer = setTimeout(() => this.pasteOver(), AFTER_PASTE_MS);
      return;
    }
    if (msg.c === 'KeyV' && msg.d) this.heldBackV = false; // (a Mac viewer never sends V's keyup while ⌘ is down)
    if (msg.c === 'KeyV' && !msg.d && this.heldBackV) {
      this.heldBackV = false;
      e.preventDefault();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    this.onActivity(e);
    // Apple's Caps Lock goes down when it is switched on and up when it is switched off. The PC wants a whole press for each, or it
    // stayed in capitals for good.
    if (msg.c === 'CapsLock' && this.apple) {
      const on = !!e.getModifierState?.('CapsLock');
      if (on !== this.caps) for (const m of pressMessages(msg.c, msg.k, msg.m)) this._typed(m);
      this.caps = on;
      return;
    }
    if (this.sticky && msg.d && !isModifier(msg.c)) {
      for (const m of pressMessages(msg.c, msg.k, msg.m | this.sticky)) this._typed(m);
      this._setSticky(0);
      return;
    }
    if (this.sticky && !msg.d && !isModifier(msg.c)) return; // its press already went out with the sticky keys
    const physicalMeta = META_KEY.test(e.code);
    for (const m of this.held.handle(msg, { physicalMeta })) this._typed(m);
  }

  // What is typed after a paste waits for it: Enter got to the PC before the picture or text it was meant to send.
  // (Not the letting go of the paste's own keys: clicks and scrolling meanwhile would be with Ctrl or ⌘ held.)
  _typed(m) { if (this.afterPaste && (m.d || m.t === 'txt' || this.afterPaste.length)) this.afterPaste.push(m); else this.session.sendInput(m); }
  pasteOver() {
    clearTimeout(this.afterTimer);
    const typed = this.afterPaste ?? [];
    this.afterPaste = null;
    for (const m of typed) this.session.sendInput(m);
  }

  // --- phone keyboard ---

  _beforeInput(e) {
    if (!this.enabled()) return;
    const type = e.inputType;
    if (type === 'insertCompositionText') return; // can't be stopped; compositionend has the result
    if (type === 'insertText' || type === 'insertReplacementText' || type === 'insertFromPaste') {
      const s = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
      e.preventDefault();
      if (s) this._text(s);
    } else if (type === 'insertLineBreak' || type === 'insertParagraph') {
      e.preventDefault();
      this._press(SHORTCUTS.enter);
    } else if (type === 'deleteContentBackward' || type === 'deleteWordBackward') {
      e.preventDefault();
      // (An iPhone's ⌫ held for long deletes word by word: so does the PC with Ctrl.)
      this._press(type === 'deleteWordBackward' ? { ...SHORTCUTS.delete, m: CTRL } : SHORTCUTS.delete);
    } else if (type === 'deleteContentForward') {
      e.preventDefault();
      this._press({ code: 'Delete', key: 'Delete', m: 0 });
    }
  }

  // Browsers that couldn't cancel the input (some Android keyboards): whatever landed in the box is the text.
  _afterInput() {
    const v = this.softkbd.value;
    if (this.composing || v === SENTINEL) return;
    if (v.length < SENTINEL.length) this._press(SHORTCUTS.delete);
    else this._text(v.startsWith(SENTINEL) ? v.slice(SENTINEL.length) : v);
    this._resetBox();
  }

  _text(s) {
    this.onActivity();
    if (this.sticky) {
      // Ctrl then "c" means the shortcut Ctrl+C, not the letter c.
      for (const ch of s) {
        const k = charToKey(ch);
        if (k) for (const m of pressMessages(k.code, k.key, this.sticky | (k.shift ? SHIFT : 0))) this.session.sendInput(m);
      }
      this._setSticky(0);
      return;
    }
    for (const m of textMessages(s)) this.session.sendInput(m);
  }

  // --- the Key deck ---

  _keysBarClick(e) {
    const b = e.target.closest('button');
    if (!b || !b.closest('[data-mod], [data-key]') || !this.enabled()) return;
    this.onActivity(e);
    if (b.dataset.mod) {
      this._setSticky(this.sticky ^ Number(b.dataset.mod));
      return;
    }
    const s = b.dataset.key && this.shortcut(b.dataset.key);
    // A scroll button scrolls from pointerdown (_scrollHold); a click without a pointer (Enter or Space on it) is one step.
    if (s?.scroll) { if (e.detail === 0) this.onScroll(s.scroll * SCROLL_STEP_PX); return; }
    if (s) this._press(s);
  }

  // A scroll button pressed: held a moment, it scrolls steadily until the finger lifts; lifted sooner, it's a tap,
  // one step (_scrollStop). Nothing is sent at once, so swiping the bar sideways from this button doesn't scroll.
  _scrollHold(e) {
    const b = e.target.closest('[data-key]');
    const s = b && this.shortcut(b.dataset.key);
    if (!s?.scroll || !this.enabled()) return;
    this._scrollStop();
    this.onActivity(e);
    this.scrolling = { dir: s.scroll, held: false };
    this.scrollTimer = setTimeout(() => {
      this.scrolling.held = true;
      this.onScroll(this.scrolling.dir * SCROLL_HOLD_PX);
      this.scrollTimer = setInterval(() => this.onScroll(this.scrolling.dir * SCROLL_HOLD_PX), SCROLL_HOLD_EVERY_MS);
    }, SCROLL_HOLD_AFTER_MS);
  }

  _scrollStop(lifted = false) {
    if (lifted && this.scrolling && !this.scrolling.held) this.onScroll(this.scrolling.dir * SCROLL_STEP_PX);
    clearTimeout(this.scrollTimer);
    clearInterval(this.scrollTimer);
    this.scrollTimer = null;
    this.scrolling = null;
  }

  // Ctrl+V on the PC: just V if Ctrl is still held down there (the person hasn't let go of it), otherwise the whole
  // press.
  pasteKey() {
    const ctrlHeld = ['ControlLeft', 'ControlRight'].some(c => this.held.held.has(c));
    const msgs = ctrlHeld
      ? [{ t: 'k', c: 'KeyV', k: 'v', d: true, m: CTRL }, { t: 'k', c: 'KeyV', k: 'v', d: false, m: CTRL }]
      : pressMessages('KeyV', 'v', CTRL);
    for (const m of msgs) this.session.sendInput(m);
    this.pasteOver();
  }

  _press(s) {
    // One of the PC's special keys (brightness): the Roost app presses it itself.
    if (s.sys) this.session.sendInput({ t: 'sys', k: s.sys });
    else for (const m of pressMessages(s.code, s.key, s.m | this.sticky)) this.session.sendInput(m);
    this._setSticky(0);
  }

  _setSticky(bits) {
    this.sticky = bits;
    for (const b of this.keysBar.querySelectorAll('[data-mod]')) {
      b.setAttribute('aria-pressed', String(!!(bits & Number(b.dataset.mod))));
    }
  }
}

const isModifier = code => /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code) || code === 'CapsLock';
