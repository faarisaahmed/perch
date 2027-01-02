// Game controls on the page (the layouts themselves, and every decision about them, are viewer/gamepad.js): draws the
// chosen layout over the picture, turns fingers on its controls into keys, mouse buttons and mouse movement for the
// Mac, and lets the person move, size and change every control, and keep a layout for each game.
//
// Every finger is followed on its own, so a thumb can walk on the stick while the other aims and presses buttons.
// Whatever a control holds down is let go when the controls are hidden, edited, or the page loses sight of the person
// (another app, the phone locked), so no key is left held on the Mac.
import {
  KEY_GROUPS, KEY_SETS, KEY_SET_NAMES, keySetOf, bindingName, bindingTitle, keyMessages, stickDirections, stickSpeed,
  keyChanges, cleanLayouts, cleanLayout, newControl, TEMPLATES, fromTemplate, duplicate, layoutCode, layoutFromCode,
  sameBinding, SIZE, LOOK, ALPHA, DEAD, DPAD_DEAD, MAX_LAYOUTS, MAX_CONTROLS, keyName,
} from './gamepad.js';
import { isModifierCode, modifierBit } from './keys.js';

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const [k, v] of Object.entries(props.attrs ?? {})) e.setAttribute(k, v);
  e.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
  return e;
};
const button = (text, onClick, cls = 'btn small') => {
  const b = el('button', { type: 'button', className: cls, textContent: text });
  b.addEventListener('click', onClick);
  return b;
};

// A drag shorter than this, in page pixels, is a tap (in the editor: choosing a control, not moving it).
const TAP_PX = 8;
// The wheel, held: one notch at once, then one each WHEEL_EVERY_MS after WHEEL_WAIT_MS.
const WHEEL_WAIT_MS = 350, WHEEL_EVERY_MS = 90;
const REFRESH_MS = 1000 / 60;
const bitsOf = codes => [...codes].reduce((m, c) => m | (isModifierCode(c) ? modifierBit(c) : 0), 0);
const KIND_NAMES = { button: 'Button', stick: 'Stick', dpad: 'D-pad', look: 'Look pad' };

export class GamePad {
  // root: the viewer element the layer goes into (above the picture, below the toolbar and dock).
  // prefs: get/set 'pads' (the layouts), 'pad' (the one chosen) and 'padOn' (shown or not).
  // send: {key(msg), button(b, down), wheel(notches), nudge(dx, dy)}: dx, dy in page pixels.
  // enabled(): whether input may go to the Mac now. onShown(on): the controls came or went (the viewer moves the dock).
  // win: a PC (⌘ is the Windows key there).
  constructor({ root, before = null, prefs, send, enabled = () => true, onShown = () => {}, win = false }) {
    Object.assign(this, { root, prefs, send, enabled, onShown, win });
    this.layouts = cleanLayouts(prefs.get('pads'));
    this.editing = false;
    this.selected = null;
    this.fingers = new Map();  // pointerId → what that finger is doing
    this.keys = new Map();     // what the controls hold on the Mac: binding key → count
    this.mouse = new Map();    // mouse button → count
    this.toggled = new Set();  // buttons tapped on (toggle) and so held
    this.listeners = [];
    this.layer = el('div', { id: 'padLayer', className: 'pad-layer', hidden: true, attrs: { role: 'group', 'aria-label': 'Game controls' } });
    this.box = el('div', { className: 'pad-controls' });
    this.layer.append(this.box);
    root.insertBefore(this.layer, before);
    this._build();
    this._wire();
  }

  get current() { return this.layouts.find(l => l.id === this.prefs.get('pad')) ?? this.layouts[0] ?? null; }
  get shown() { return !this.layer.hidden; }

  _on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.listeners.push([target, type, fn, opts]);
  }

  destroy() {
    this.releaseAll();
    for (const [t, type, fn, opts] of this.listeners) t.removeEventListener(type, fn, opts);
    this.listeners = [];
    cancelAnimationFrame(this.raf);
    for (const e of [this.layer, this.sheet, this.picker]) e?.remove();
  }

  // --- showing ---

  // Shows the chosen layout (or, with none yet, the list to make one); hides it again. Returns whether it's shown.
  toggle(on = !this.shown) {
    if (on && !this.current) { this.openSheet(); return false; }
    if (!on) this.edit(false);
    this.releaseAll();
    this.layer.hidden = !on;
    this.prefs.set('padOn', on);
    if (on) this.render();
    this.onShown(on);
    return on;
  }

  // Picks up where the person left off: the controls they had on last time come back with the next session.
  restore() {
    if (this.prefs.get('padOn') && this.current) this.toggle(true);
  }

  choose(id) {
    if (!this.layouts.some(l => l.id === id)) return;
    this.releaseAll();
    this.prefs.set('pad', id);
    this.selected = null;
    this.render();
  }

  _save() {
    this.prefs.set('pads', this.layouts);
  }

  // The layouts changed elsewhere (a controls code pasted in Settings > Controls > Share).
  reload() {
    this.releaseAll();
    this.layouts = cleanLayouts(this.prefs.get('pads'));
    if (this.shown && !this.current) this.toggle(false);
    else if (this.shown) this.render();
  }

  // --- drawing ---

  render() {
    const l = this.current;
    this.layer.classList.toggle('pad-rest-look', !!l && l.rest === 'look' && !this.editing);
    this.layer.classList.toggle('editing', this.editing);
    this.layer.style.setProperty('--pad-alpha', String(l?.alpha ?? 0.6));
    this._unit();
    this.box.replaceChildren(...(l?.controls ?? []).map(c => this._control(c)));
    this._renderBar();
    this._renderPanel();
  }

  // Another size of window. Drawn anew, a control under a finger would be out of the page when the finger lifts, and what it
  // held stayed down on the computer: while playing, the controls stay and only their names are fitted. The phone turned under
  // a finger: everything is somewhere else now, so the finger counts as lifted.
  _resized(was = this.wide) {
    if (this.editing) return this.render();
    this._unit();
    if (was !== undefined && was !== this.wide) this._liftAll();
    for (const c of this.current?.controls ?? []) this._el(c.id)?.style.setProperty('--fs', this._nameSize(c));
    for (const f of this.fingers.values()) if (f.el) this._aim(f);
  }

  // A stick's middle and reach on the screen.
  _aim(f) {
    const r = f.el.getBoundingClientRect();
    f.cx = r.left + r.width / 2;
    f.cy = r.top + r.height / 2;
    f.reach = r.width / 2 * (f.c.kind === 'dpad' ? 0.9 : 0.75);
  }

  _liftAll() {
    for (const f of this.fingers.values()) this._let(f);
    this.fingers.clear();
  }

  // The size controls are measured in: the layer's shorter side.
  _unit() {
    const r = this.layer.getBoundingClientRect();
    this.unit = Math.max(1, Math.min(r.width, r.height));
    this.wide = r.width > r.height;
    this.layer.style.setProperty('--pad-u', `${this.unit}px`);
  }

  _control(c) {
    const d = el('div', { className: `pad-ctl pad-${c.kind}${c.mouse ? ' pad-mouse' : ''}` });
    d.dataset.id = c.id;
    d.style.left = `${c.x * 100}%`;
    d.style.top = `${c.y * 100}%`;
    d.style.setProperty('--s', String(c.s));
    if (this.selected === c.id) d.classList.add('selected');
    const text = this._nameOn(c);
    d.style.setProperty('--fs', this._nameSize(c));
    if (c.kind === 'button') {
      d.append(el('span', { className: 'pad-label', textContent: text }));
      d.classList.toggle('on', this.toggled.has(c.id));
      if (c.toggle) d.classList.add('pad-toggle');
    } else if (c.kind === 'stick') {
      d.append(el('span', { className: 'pad-knob' }));
      d.append(el('span', { className: 'pad-label', textContent: c.label ?? (c.mouse ? 'Mouse' : this._keysLabel(c.keys)) }));
    } else if (c.kind === 'dpad') {
      for (const dir of ['up', 'left', 'down', 'right']) d.append(el('span', { className: `pad-arrow pad-${dir}` }));
      if (c.label) d.append(el('span', { className: 'pad-label', textContent: c.label }));
    } else {
      d.append(el('span', { className: 'pad-label', textContent: c.label ?? 'Look' }));
    }
    d.setAttribute('aria-label', this._describe(c));
    return d;
  }

  _nameOn(c) { return c.kind === 'button' ? c.label ?? bindingName(c.to, { win: this.win }) : c.label ?? ''; }

  // The name's size: as large as fits across the control (a bold letter is about 0.7 of its height wide).
  _nameSize(c) { return `${Math.round(Math.min(22, Math.max(9, c.s * this.unit * 0.78 / Math.max(2.4, [...this._nameOn(c)].length * 0.7))))}px`; }

  _keysLabel(keys) {
    const set = keySetOf(keys);
    return set === 'wasd' ? 'WASD' : set === 'arrows' ? '' : keys.map(k => (k ? keyName(k) : '·')).join('');
  }

  _describe(c) {
    if (c.kind === 'button') return `${c.label ? `${c.label}: ` : ''}${bindingTitle(c.to, { win: this.win })}${c.toggle ? ' (tap to hold, tap again to let go)' : ''}`;
    if (c.kind === 'look') return 'Look pad: drag to move the mouse';
    if (c.mouse) return 'Stick: moves the mouse';
    return `${KIND_NAMES[c.kind]}: ${c.keys.map(k => (k ? keyName(k, { win: this.win }) : 'nothing')).join(', ')}`;
  }

  _el(id) { return this.box.querySelector(`[data-id="${CSS.escape(id)}"]`); }

  // --- playing ---

  _wire() {
    const L = this.layer;
    this._on(L, 'pointerdown', e => this._down(e));
    this._on(L, 'pointermove', e => this._move(e));
    this._on(L, 'pointerup', e => this._up(e));
    this._on(L, 'pointercancel', e => this._up(e, true));
    this._on(L, 'lostpointercapture', e => this._up(e, true));
    this._on(L, 'contextmenu', e => e.preventDefault());
    this._on(window, 'blur', () => this.releaseAll());
    this._on(document, 'visibilitychange', () => { if (document.hidden) this.releaseAll(); });
    this._on(window, 'resize', () => { if (this.shown) this._resized(); });
    if (typeof ResizeObserver === 'function') {
      // The first measure may come before the viewer is laid out; names are sized to the controls, so draw again.
      this.ro = new ResizeObserver(() => {
        if (!this.shown || this.drag) return;
        const { unit, wide } = this;
        this._unit();
        if (Math.abs(unit - this.unit) > 1 || wide !== this.wide) this._resized(wide);
      });
      this.ro.observe(L);
    }
  }

  _down(e) {
    e.stopPropagation();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const ctl = e.target.closest?.('.pad-ctl');
    if (this.editing) return this._editDown(e, ctl);
    if (!ctl && !e.target.closest?.('.pad-controls, .pad-layer')) return;
    const l = this.current;
    const c = ctl && l?.controls.find(x => x.id === ctl.dataset.id);
    if (!c && l?.rest !== 'look') return;
    e.preventDefault();
    // Held by the control it landed on (the layer itself takes no touches unless set to look around), so the finger
    // stays with it wherever it slides; its events still come up through the layer.
    try { (ctl ?? this.layer).setPointerCapture(e.pointerId); } catch {}
    const f = { c, x: e.clientX, y: e.clientY, held: [] };
    this.fingers.set(e.pointerId, f);
    if (!c) return; // the rest of the picture, set to look around: only movement counts
    if (c.kind === 'button') this._press(c, true);
    else if (c.kind === 'stick' || c.kind === 'dpad') {
      f.el = ctl;
      this._aim(f);
      ctl.classList.add('active');
      this._lean(f, e.clientX, e.clientY);
      if (c.mouse) this._spin();
    } else {
      ctl.classList.add('active');
    }
  }

  _move(e) {
    if (this.editing) return this._editMove(e);
    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    e.preventDefault();
    e.stopPropagation();
    const c = f.c;
    if (!c || c.kind === 'look') {
      // Coalesced events: every step the finger took since the last frame, so a fast flick isn't cut short.
      const pts = e.getCoalescedEvents?.() ?? [];
      const last = pts.length ? pts[pts.length - 1] : e;
      const k = this.current?.look ?? 1;
      const dx = (last.clientX - f.x) * k, dy = (last.clientY - f.y) * k;
      f.x = last.clientX;
      f.y = last.clientY;
      if ((dx || dy) && this.enabled()) this.send.nudge(dx, dy);
    } else if (c.kind === 'stick' || c.kind === 'dpad') {
      this._lean(f, e.clientX, e.clientY);
    }
  }

  _up(e, cancelled = false) {
    if (this.editing) return this._editUp(e, cancelled);
    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    this.fingers.delete(e.pointerId);
    e.stopPropagation?.();
    this._let(f);
  }

  // A finger lifted (or the controls going away): what it held is let go, and it looks as it did.
  _let(f) {
    const c = f.c;
    if (!c) return;
    if (c.kind === 'button') this._press(c, false);
    else if (c.kind === 'stick' || c.kind === 'dpad') {
      for (const k of f.held) this._key({ k }, false);
      f.held = [];
      f.lean = null;
      f.el?.classList.remove('active');
      f.el?.style.removeProperty('--kx');
      f.el?.style.removeProperty('--ky');
      if (f.el) f.el.dataset.dirs = '';
    } else {
      this._el(c.id)?.classList.remove('active');
    }
  }

  // A stick or D-pad finger at (x, y): which of its keys to hold now, or (a mouse stick) how far it leans.
  _lean(f, x, y) {
    const c = f.c;
    let dx = (x - f.cx) / f.reach, dy = (y - f.cy) / f.reach;
    const r = Math.hypot(dx, dy);
    if (r > 1) { dx /= r; dy /= r; }
    f.lean = { dx, dy };
    f.el.style.setProperty('--kx', `${(dx * 50).toFixed(1)}%`);
    f.el.style.setProperty('--ky', `${(dy * 50).toFixed(1)}%`);
    if (c.mouse) return;
    const dirs = stickDirections(dx, dy, c.kind === 'dpad' ? DPAD_DEAD : DEAD, f.dirs);
    f.dirs = dirs;
    f.el.dataset.dirs = dirs.join(' ');
    const now = dirs.map(i => c.keys[i]).filter(Boolean);
    const { down, up } = keyChanges(f.held, now);
    for (const k of up) this._key({ k }, false);
    for (const k of down) this._key({ k }, true);
    f.held = [...new Set(now)]; // (one key for two directions is let go once)
  }

  // Mouse sticks move the mouse a little every screen refresh, for as long as they lean: by the time gone by, as an iPhone saving
  // its battery refreshes half as often, and others twice as often.
  _spin() {
    if (this.raf) return;
    let last = 0;
    const tick = now => {
      this.raf = 0;
      const part = last ? Math.min(50, Math.max(0, now - last)) / REFRESH_MS : 1;
      last = now;
      let any = false, x = 0, y = 0;
      for (const f of this.fingers.values()) {
        if (!f.c?.mouse || !f.lean) continue;
        any = true;
        const v = stickSpeed(f.lean.dx, f.lean.dy);
        x += v.x;
        y += v.y;
      }
      if (!any) return;
      const k = (this.current?.look ?? 1) * part;
      if ((x || y) && this.enabled()) this.send.nudge(x * k, y * k);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  // A button pressed or lifted. A toggle button flips on the press and ignores the lift.
  _press(c, down) {
    const e = this._el(c.id);
    if (c.toggle && c.to.w === undefined) { // (nothing to hold down about a scroll button)
      if (!down) return;
      const on = !this.toggled.has(c.id);
      if (on) this.toggled.add(c.id); else this.toggled.delete(c.id);
      e?.classList.toggle('on', on);
      this._hold(c.to, on);
      return;
    }
    e?.classList.toggle('on', down);
    if (c.to.w !== undefined) {
      clearTimeout(this.wheelTimer);
      clearInterval(this.wheelTimer);
      if (!down) return;
      const notch = () => { if (this.enabled()) this.send.wheel(c.to.w); };
      notch();
      this.wheelTimer = setTimeout(() => { this.wheelTimer = setInterval(notch, WHEEL_EVERY_MS); }, WHEEL_WAIT_MS);
      return;
    }
    this._hold(c.to, down);
  }

  _hold(to, down) {
    if (to.b !== undefined) {
      const n = (this.mouse.get(to.b) ?? 0) + (down ? 1 : -1);
      if (n > 0) this.mouse.set(to.b, n); else this.mouse.delete(to.b);
      if ((down && n === 1) || (!down && n <= 0)) { if (this.enabled() || !down) this.send.button(to.b, down); }
      return;
    }
    if (to.k !== undefined) this._key(to, down);
  }

  // A key (with any modifiers of its own) held or let go. Two controls may hold one key: it goes up after both.
  // Every message carries the modifiers the controls hold, so W while the Run button holds Shift is Shift+W.
  _key(to, down) {
    const id = `${to.k}:${to.m || 0}`;
    const n = (this.keys.get(id) ?? 0) + (down ? 1 : -1);
    if (n > 0) this.keys.set(id, n); else this.keys.delete(id);
    if (down ? n !== 1 : n > 0) return;
    if (down && !this.enabled()) { this.keys.delete(id); return; }
    // (What the other controls hold stays as it is: a button for Shift+1 let go of the Shift that Run was holding.)
    const others = this._heldKeys(id), bits = bitsOf(others);
    for (const m of keyMessages(to, down)) {
      if (others.has(m.c) && (!down || isModifierCode(m.c))) continue;
      this.send.key({ ...m, m: m.m | bits | (down && isModifierCode(m.c) ? modifierBit(m.c) : 0) });
    }
  }

  // The keys the controls hold, with the modifiers that go with them (but for the one control's, `but`).
  _heldKeys(but = null) {
    const out = new Set();
    for (const id of this.keys.keys()) {
      if (id === but) continue;
      const [k, m] = id.split(':');
      for (const msg of keyMessages({ k, m: Number(m) || 0 }, true)) out.add(msg.c);
    }
    return out;
  }

  // The modifiers among them: what is typed on the phone's keyboard or the keys bar meanwhile goes with them.
  modsHeld() { return bitsOf(this._heldKeys()); }

  // Lets go of everything the controls hold on the Mac.
  releaseAll() {
    this._liftAll();
    clearTimeout(this.wheelTimer);
    clearInterval(this.wheelTimer);
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const id of [...this.keys.keys()]) {
      const [k, m] = id.split(':');
      this.keys.set(id, 1);
      this._key({ k, m: Number(m) || 0 }, false);
    }
    for (const b of [...this.mouse.keys()]) { this.mouse.delete(b); this.send.button(b, false); }
    this.toggled.clear();
    for (const e of this.box.querySelectorAll('.pad-ctl.on, .pad-ctl.active')) e.classList.remove('on', 'active');
  }

  // --- editing ---

  // In the editor the controls don't press anything: a drag moves one, a tap chooses it to change.
  edit(on = !this.editing) {
    if (on && !this.current) { this.openSheet(); return; }
    if (on === this.editing) return;
    this.releaseAll();
    this.editing = on;
    this.selected = null;
    if (on && this.layer.hidden) {
      this.layer.hidden = false;
      this.prefs.set('padOn', true);
      this.onShown(true);
    }
    this.render();
  }

  _editDown(e, ctl) {
    if (e.target.closest('.pad-bar, .pad-panel')) return;
    e.preventDefault();
    const c = ctl && this.current?.controls.find(x => x.id === ctl.dataset.id);
    if (!c) { this.selected = null; this.render(); return; }
    try { this.layer.setPointerCapture(e.pointerId); } catch {}
    const r = this.layer.getBoundingClientRect();
    this.drag = { id: e.pointerId, c, x: e.clientX, y: e.clientY, cx: c.x, cy: c.y, w: r.width, h: r.height, moved: false };
    if (this.selected !== c.id) { this.selected = c.id; this.render(); }
  }

  _editMove(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < TAP_PX) return;
    d.moved = true;
    // Kept on screen: its centre at least half its size from each edge.
    const half = d.c.s * this.unit / 2;
    const hx = Math.min(0.5, half / d.w), hy = Math.min(0.5, half / d.h);
    d.c.x = Math.min(1 - hx, Math.max(hx, d.cx + dx / d.w));
    d.c.y = Math.min(1 - hy, Math.max(hy, d.cy + dy / d.h));
    const n = this._el(d.c.id);
    if (n) { n.style.left = `${d.c.x * 100}%`; n.style.top = `${d.c.y * 100}%`; }
  }

  _editUp(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    this.drag = null;
    if (!d.moved) return;
    // Let go under the bar at the top it couldn't be picked up again: just below it then.
    const bar = this.bar.getBoundingClientRect(), box = this.layer.getBoundingClientRect(), half = d.c.s * this.unit / 2;
    const x = box.left + d.c.x * d.w, y = box.top + d.c.y * d.h;
    if (bar.width && x + half / 2 > bar.left && x - half / 2 < bar.right && y - half / 2 < bar.bottom) {
      d.c.y = Math.min(1, (bar.bottom - box.top + half) / d.h);
      this._el(d.c.id)?.style.setProperty('top', `${d.c.y * 100}%`);
    }
    this._save();
  }

  _changed({ redraw = true } = {}) {
    this._save();
    if (redraw) this.render();
  }

  _build() {
    this.bar = el('div', { className: 'pad-bar', attrs: { role: 'toolbar', 'aria-label': 'Edit game controls' } });
    this.panel = el('div', { className: 'pad-panel', attrs: { role: 'group' } });
    this.layer.append(this.bar, this.panel);
  }

  _renderBar() {
    const l = this.current;
    if (!this.editing || !l) { this.bar.replaceChildren(); return; }
    const name = button(`${l.name} ▾`, () => this.openSheet(), 'pad-btn pad-name');
    name.setAttribute('aria-label', `Layout: ${l.name}. Choose another, or change this one`);
    const add = el('select', { className: 'pad-btn pad-add', attrs: { 'aria-label': 'Add a control' } },
      el('option', { value: '', textContent: '+ Add' }),
      ...[['button', 'Button'], ['stick', 'Stick (keys)'], ['dpad', 'D-pad'], ['mouse', 'Mouse stick'], ['look', 'Look pad']]
        .map(([v, t]) => el('option', { value: v, textContent: t })));
    add.disabled = l.controls.length >= MAX_CONTROLS;
    add.addEventListener('change', () => {
      const c = newControl(add.value, l);
      add.value = '';
      if (!c) return;
      l.controls.push(c);
      this.selected = c.id;
      this._changed();
    });
    this.bar.replaceChildren(name, add, button('Done', () => this.edit(false), 'pad-btn pad-done'));
  }

  _renderPanel() {
    const l = this.current;
    const c = this.editing && l?.controls.find(x => x.id === this.selected);
    this.panel.hidden = !c;
    if (!c) { this.panel.replaceChildren(); return; }
    this.panel.setAttribute('aria-label', `${KIND_NAMES[c.kind]} settings`);
    // Out of the way of the control being changed: on the other half of the screen.
    this.panel.classList.toggle('pad-panel-left', c.x > 0.5);
    const rows = [];
    const title = el('div', { className: 'pad-panel-head' }, el('strong', { textContent: c.mouse ? 'Mouse stick' : KIND_NAMES[c.kind] }),
      button('×', () => { this.selected = null; this.render(); }, 'pad-x'));
    title.lastChild.setAttribute('aria-label', 'Close');
    rows.push(title);
    if (c.kind === 'button') {
      const what = button(bindingTitle(c.to, { win: this.win }), () => this.pick({
        current: c.to, title: 'This button presses',
        done: to => { c.to = to; this._changed(); },
      }), 'btn small pad-pick');
      rows.push(el('label', { className: 'pad-row' }, el('span', { textContent: 'Presses' }), what));
      const tog = el('input', { type: 'checkbox', checked: !!c.toggle });
      tog.addEventListener('change', () => { if (tog.checked) c.toggle = true; else delete c.toggle; this._changed(); });
      rows.push(el('label', { className: 'check' }, tog, ' Tap to hold it down, tap again to let go'));
    }
    if (c.kind === 'stick' || c.kind === 'dpad') {
      const set = c.mouse ? 'mouse' : keySetOf(c.keys);
      const sel = el('select', { attrs: { 'aria-label': 'What it presses' } },
        ...Object.entries(KEY_SET_NAMES).map(([v, t]) => el('option', { value: v, textContent: t, selected: v === set })),
        el('option', { value: 'custom', textContent: 'My own keys', selected: set === 'custom' }),
        c.kind === 'stick' ? el('option', { value: 'mouse', textContent: 'Moves the mouse', selected: set === 'mouse' }) : null);
      sel.addEventListener('change', () => {
        if (sel.value === 'mouse') { c.mouse = true; delete c.keys; } else {
          delete c.mouse;
          c.keys = sel.value === 'custom' ? [...(c.keys ?? KEY_SETS.wasd)] : [...KEY_SETS[sel.value]];
        }
        this._changed();
      });
      rows.push(el('label', { className: 'pad-row' }, el('span', { textContent: 'Presses' }), sel));
      if (set === 'custom') {
        const dirs = el('div', { className: 'pad-dirs' }, ...['Up', 'Left', 'Down', 'Right'].map((n, i) => {
          const b = button(`${n}: ${c.keys[i] ? keyName(c.keys[i], { win: this.win }) : '—'}`, () => this.pick({
            current: c.keys[i] ? { k: c.keys[i] } : null, title: `${n} presses`, keysOnly: true, none: true,
            done: to => { c.keys[i] = to?.k ?? ''; this._changed(); },
          }), 'btn small');
          return b;
        }));
        rows.push(dirs);
      }
    }
    const label = el('input', { type: 'text', value: c.label ?? '', maxLength: 12, placeholder: 'Its own name (optional)', spellcheck: false });
    label.setAttribute('aria-label', 'Name on the control');
    label.addEventListener('change', () => { const v = label.value.trim(); if (v) c.label = v; else delete c.label; this._changed({ redraw: false }); this._el(c.id)?.replaceWith(this._control(c)); });
    rows.push(el('label', { className: 'pad-row' }, el('span', { textContent: 'Name' }), label));
    const size = el('input', { type: 'range', min: String(SIZE[0]), max: String(SIZE[1]), step: '0.01', value: String(c.s) });
    size.setAttribute('aria-label', 'Size');
    size.addEventListener('input', () => { c.s = Number(size.value); this._el(c.id)?.style.setProperty('--s', size.value); });
    size.addEventListener('change', () => this._save());
    rows.push(el('label', { className: 'pad-row' }, el('span', { textContent: 'Size' }), size));
    const del = button('Remove', () => {
      l.controls = l.controls.filter(x => x !== c);
      this.selected = null;
      this._changed();
    }, 'btn small quiet');
    const dup = button('Copy', () => {
      if (l.controls.length >= MAX_CONTROLS) return;
      const copy = newControl(c.mouse ? 'mouse' : c.kind, l);
      Object.assign(copy, structuredClone({ ...c, id: copy.id, x: Math.min(0.95, c.x + 0.06), y: Math.min(0.95, c.y + 0.06) }));
      l.controls.push(copy);
      this.selected = copy.id;
      this._changed();
    }, 'btn small quiet');
    rows.push(el('div', { className: 'pad-actions' }, dup, del));
    this.panel.replaceChildren(...rows);
  }

  // --- choosing what a control presses ---

  // A dialog of keys and mouse buttons; a keyboard's key pressed while it's open is chosen too. done(binding or null).
  pick({ current, title, done, keysOnly = false, none = false }) {
    this.picker?.remove();
    let mods = current?.m || 0;
    const close = () => { this.picker.remove(); this.picker = null; };
    const choose = to => { close(); done(to); };
    const modRow = keysOnly ? null : el('div', { className: 'pad-mods' }, ...[[2, 'Ctrl'], [4, 'Alt'], [1, 'Shift'], [8, this.win ? 'Win' : '⌘']].map(([bit, n]) => {
      const t = el('button', { type: 'button', className: 'btn small pad-mod', textContent: `${n} +` });
      t.setAttribute('aria-pressed', String(!!(mods & bit)));
      t.addEventListener('click', () => { mods ^= bit; t.setAttribute('aria-pressed', String(!!(mods & bit))); });
      return t;
    }));
    const groups = KEY_GROUPS.filter(g => !keysOnly || g.label !== 'Mouse').map(g => el('section', { className: 'pad-keys' },
      el('h3', { textContent: g.label }),
      el('div', { className: 'pad-key-grid' }, ...g.items.map(to => {
        const b = button(bindingName(to, { win: this.win }), () => choose(to.k !== undefined && mods && !isModifierCode(to.k) ? { k: to.k, m: mods } : to), 'pad-key');
        b.title = bindingTitle(to, { win: this.win });
        if (current && sameBinding({ ...to, m: to.k !== undefined ? current.m : undefined }, current)) b.classList.add('current');
        return b;
      }))));
    const card = el('div', { className: 'ended-card pad-pick-card', tabIndex: -1 },
      el('h2', { textContent: title }),
      el('p', { className: 'fine', textContent: keysOnly ? 'Tap a key, or press one on a keyboard.' : 'Tap a key or mouse button, or press a key on a keyboard. To press keys together, turn on Ctrl, Alt, Shift or ⌘ first.' }),
      modRow, ...groups,
      el('div', { className: 'pad-actions' }, none ? button('Nothing', () => choose(null), 'btn small quiet') : null, button('Cancel', close, 'btn small quiet')));
    this.picker = el('div', { className: 'ended pad-picker', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title } }, card);
    this.picker.addEventListener('keydown', e => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.shiftKey) return close();
      if (!e.code || e.repeat) return;
      if (isModifierCode(e.code) && keysOnly === false) return; // a modifier alone waits for the key it goes with…
      const m = (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
      choose(keysOnly || !m ? { k: e.code } : { k: e.code, m });
    });
    // …unless it's let go alone: then it's the modifier itself (Shift to run).
    let lone = null;
    this.picker.addEventListener('keyup', e => {
      e.stopPropagation();
      if (lone === e.code && isModifierCode(e.code)) choose({ k: e.code });
    });
    this.picker.addEventListener('keydown', e => { lone = isModifierCode(e.code) ? e.code : null; }, true);
    this.root.append(this.picker);
    card.focus({ preventScroll: true });
  }

  // --- the list of layouts ---

  openSheet() {
    this.releaseAll();
    this.sheet?.remove();
    const close = () => { this.sheet?.remove(); this.sheet = null; };
    const card = el('div', { className: 'ended-card pad-sheet-card', tabIndex: -1 });
    this.sheet = el('div', { className: 'ended pad-sheet', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Game controls' } }, card);
    const draw = () => {
      const l = this.current;
      const parts = [el('h2', { textContent: 'Game controls' })];
      if (this.layouts.length) {
        parts.push(el('p', { className: 'fine', textContent: 'A layout for each game. Choose one to use it.' }));
        parts.push(el('div', { className: 'pad-list', attrs: { role: 'radiogroup', 'aria-label': 'Layouts' } }, ...this.layouts.map(x => {
          const b = button(x.name, () => { this.choose(x.id); draw(); }, `pad-item${x === l ? ' current' : ''}`);
          b.setAttribute('role', 'radio');
          b.setAttribute('aria-checked', String(x === l));
          return b;
        })));
      }
      if (l) {
        const name = el('input', { type: 'text', value: l.name, maxLength: 40, spellcheck: false });
        name.setAttribute('aria-label', 'Name of this layout');
        name.addEventListener('change', () => { if (name.value.trim()) { l.name = name.value.trim(); this._changed({ redraw: false }); this._renderBar(); named(); } });
        // (Only what shows the name: drawn anew, the button tapped to leave the box was gone before its click.)
        const named = () => { const b = card.querySelector('.pad-item.current'); if (b) b.textContent = l.name; code.value = layoutCode(l); };
        const rest = el('select', { attrs: { 'aria-label': 'A finger elsewhere on the screen' } },
          el('option', { value: 'touch', textContent: 'touches the screen, as usual', selected: l.rest === 'touch' }),
          el('option', { value: 'look', textContent: 'looks around (moves the mouse)', selected: l.rest === 'look' }));
        rest.addEventListener('change', () => { l.rest = rest.value; this._changed(); draw(); });
        const look = el('input', { type: 'range', min: String(LOOK[0]), max: String(LOOK[1]), step: '0.1', value: String(l.look) });
        look.setAttribute('aria-label', 'Look speed');
        look.addEventListener('change', () => { l.look = Number(look.value); this._save(); });
        const alpha = el('input', { type: 'range', min: String(ALPHA[0]), max: String(ALPHA[1]), step: '0.05', value: String(l.alpha) });
        alpha.setAttribute('aria-label', 'How solid the controls look');
        alpha.addEventListener('input', () => { l.alpha = Number(alpha.value); this.layer.style.setProperty('--pad-alpha', alpha.value); });
        alpha.addEventListener('change', () => this._save());
        const code = el('textarea', { className: 'clip-text ce-code', rows: 2, readOnly: true, value: layoutCode(l) });
        code.setAttribute('aria-label', 'This layout as a code to copy');
        parts.push(el('section', { className: 'pad-this' },
          el('h3', { textContent: 'This layout' }),
          el('label', { className: 'pad-row' }, el('span', { textContent: 'Name' }), name),
          el('label', { className: 'pad-row' }, el('span', { textContent: 'Elsewhere, a finger' }), rest),
          el('label', { className: 'pad-row' }, el('span', { textContent: 'Look speed' }), look),
          el('label', { className: 'pad-row' }, el('span', { textContent: 'Solid' }), alpha),
          el('div', { className: 'pad-actions' },
            button('Move and change controls', () => { close(); if (!this.shown) this.toggle(true); this.edit(true); }, 'btn small'),
            button('Duplicate', () => {
              if (this.layouts.length >= MAX_LAYOUTS) return;
              const d = duplicate(l, this.layouts);
              this.layouts.push(d);
              this.prefs.set('pad', d.id);
              this._changed();
              draw();
            }, 'btn small quiet'),
            button('Delete', () => {
              if (!confirm(`Delete the layout “${l.name}”?`)) return;
              this.layouts = this.layouts.filter(x => x !== l);
              this.prefs.set('pad', this.layouts[0]?.id ?? '');
              if (!this.layouts.length && this.shown) this.toggle(false);
              this._changed();
              draw();
            }, 'btn small quiet')),
          el('p', { className: 'fine', textContent: 'To use it on another device, or give it to a friend who plays the same game, copy this code:' }),
          code,
          button('Copy the code', async () => {
            try { await navigator.clipboard.writeText(code.value); } catch { code.select(); document.execCommand?.('copy'); }
          }, 'btn small quiet')));
      }
      if (this.layouts.length < MAX_LAYOUTS) {
        parts.push(el('h3', { textContent: this.layouts.length ? 'A new layout' : 'Start from' }));
        parts.push(el('div', { className: 'pad-templates' }, ...TEMPLATES.map(t => {
          const b = el('button', { type: 'button', className: 'pad-template' }, el('strong', { textContent: t.name }), el('span', { textContent: t.about }));
          b.addEventListener('click', () => {
            const n = fromTemplate(t.id, this.layouts);
            this.layouts.push(n);
            this.prefs.set('pad', n.id);
            this._save();
            close();
            this.toggle(true);
            if (t.id === 'blank') this.edit(true);
          });
          return b;
        })));
        const paste = el('textarea', { className: 'clip-text ce-code', rows: 2, spellcheck: false, placeholder: 'Paste a layout code here' });
        paste.setAttribute('aria-label', 'A layout code from another device');
        const note = el('p', { className: 'fine', attrs: { 'aria-live': 'polite' } });
        paste.addEventListener('input', () => {
          const n = layoutFromCode(paste.value, this.layouts);
          if (!n) { note.textContent = paste.value.trim() ? 'That isn’t a layout code.' : ''; return; }
          this.layouts.push(n);
          this.prefs.set('pad', n.id);
          this._save();
          draw();
        });
        parts.push(paste, note);
      }
      parts.push(el('div', { className: 'pad-actions' },
        l && !this.shown ? button('Show the controls', () => { close(); this.toggle(true); }, 'btn small') : null,
        l && this.shown ? button('Hide the controls', () => { close(); this.toggle(false); }, 'btn small quiet') : null,
        button('Close', close, 'btn small quiet')));
      card.replaceChildren(...parts);
    };
    draw();
    this.sheet.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') close(); });
    this.sheet.addEventListener('click', e => { if (e.target === this.sheet) close(); });
    this.root.append(this.sheet);
    card.focus({ preventScroll: true });
    if (this.shown) this.render();
  }
}

export { cleanLayout };
