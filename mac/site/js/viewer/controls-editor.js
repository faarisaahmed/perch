// Settings > Controls: what each gesture, mouse button and Perch shortcut does, what the bars show, and a code to
// copy the lot to another device. The choices themselves are viewer/bindings.js; the viewer runs them.
import { GESTURES, MOUSE_BUTTONS, choices, bindingOf, cleanBindings, sameAs, describe, comboOf, comboLabel, comboProblem,
  comboWarning, hotkeysOf, cleanHotkeys, MAX_HOTKEYS, SHARED, exportCode, importCode } from './bindings.js';
import { ACTIONS, TILE_CHOICES, tilesOf, BAR_BUTTONS, barHideOf, RING_CHOICES, RING_MAX, ringOf } from './actions.js';
import { cleanLayouts } from './gamepad.js';
import { SWIPE_ACTIONS, cleanBar, cleanCustom, cleanRemap, findShortcut } from './shortcuts.js';
import { defaultPrefs } from '../ui/prefs.js';

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter(k => k !== null && k !== undefined));
  return e;
};
const ACTION_BY_ID = new Map(ACTIONS.map(a => [a.id, a]));

export class ControlsEditor {
  // viewer: the Viewer (its $, _on, prefs, apple, and what it does when controls change).
  constructor(viewer) {
    this.v = viewer;
    this.$ = viewer.$;
    this.listen = null;
  }

  wire() {
    const $ = this.$, on = (id, type, fn) => this.v._on($(id), type, fn);
    on('optControls', 'click', () => this.open());
    on('controlsDone', 'click', () => this.close());
    this.v._on($('controlsEditor'), 'keydown', e => {
      if (e.key === 'Escape' && !this.listen) { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
    const tabs = [...$('controlsEditor').querySelectorAll('[role=tab]')];
    for (const t of tabs) {
      this.v._on(t, 'click', () => this.show(t.id));
      this.v._on(t, 'keydown', e => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const shown = tabs.filter(x => !x.hidden);
        const next = shown[(shown.indexOf(t) + (e.key === 'ArrowRight' ? 1 : shown.length - 1)) % shown.length];
        this.show(next.id);
        next.focus();
      });
    }
    on('ceResetTouch', 'click', () => { this._set('gestures', {}); this.render(); });
    on('ceResetMouse', 'click', () => { this._set('mouseButtons', {}); this.render(); });
    on('ceResetKeys', 'click', () => { this._set('hotkeys', null); this.render(); });
    on('ceResetBars', 'click', () => { this._set('tiles', null); this._set('barHide', []); this._set('ring', null); this.render(); });
    on('ceAddHotkey', 'click', () => (this.listen ? this._stopListening() : this._listen()));
    on('ceRemap', 'click', () => { this.close(); this.v._openRemap(); });
    on('ceRingEdit', 'click', () => { this.close(); this.v._editRing(); });
    on('ceKeysBar', 'click', () => { this.close(); this.v._openKeysEditor(); });
    on('ceCopy', 'click', () => this._copy());
    on('ceApply', 'click', () => this._apply());
    on('ceResetAll', 'click', () => this._resetAll());
  }

  open(tab) {
    this.v._toggleMenu(false);
    // The tabs for what this device has: touch for a touch screen, the mouse for a mouse.
    const touch = !!this.v.touchFirst || navigator.maxTouchPoints > 0;
    this.$('ceTabTouch').hidden = !touch;
    this.$('ceTabMouse').hidden = !!this.v.touchFirst;
    this.render();
    this.$('controlsEditor').hidden = false;
    this.show(tab ?? (touch && this.v.touchFirst ? 'ceTabTouch' : this.v.touchFirst ? 'ceTabBars' : 'ceTabKeys'));
    this.$('controlsDone').focus({ preventScroll: true });
  }

  close() {
    const ed = this.$('controlsEditor');
    if (ed.hidden) return;
    this._stopListening();
    ed.hidden = true;
    this.v.surface.focus({ preventScroll: true });
  }

  show(tabId) {
    for (const t of this.$('controlsEditor').querySelectorAll('[role=tab]')) {
      const on = t.id === tabId;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      this.$(t.dataset.pane).hidden = !on;
    }
    if (tabId === 'ceTabShare') this.$('ceCode').value = exportCode(this.v.prefs.values);
  }

  render() {
    this._renderGestures();
    this._renderMouse();
    this._renderHotkeys();
    this._renderBars();
  }

  _set(k, v) {
    this.v.prefs.set(k, v);
    this.v._controlsChanged?.(k);
  }

  // A <select> of what a binding can be (kind: 'gesture', 'mouse' or 'hotkey').
  _select(kind, value, label, onChange) {
    const sel = el('select', { className: 'ce-select' });
    sel.setAttribute('aria-label', label);
    for (const g of choices(kind)) {
      const parent = g.label ? el('optgroup', { label: g.label }) : sel;
      for (const [v, text] of g.items) parent.append(el('option', { value: v, textContent: text, selected: v === value }));
      if (g.label) sel.append(parent);
    }
    sel.value = value;
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }

  // One gesture or button: its name, what it does, and a note when another one does the same.
  _bindingRows(list, key, kind, wrap) {
    const chosen = this.v.prefs.get(key) ?? {};
    const rows = list.map(x => {
      const to = bindingOf(list, chosen, x.id);
      const sel = this._select(kind, to, x.label, v => {
        this._set(key, cleanBindings(list, { ...cleanBindings(list, this.v.prefs.get(key)), [x.id]: v }));
        this.render();
        this.$(wrap).querySelector(`[data-id="${x.id}"] select`)?.focus({ preventScroll: true });
      });
      const name = el('span', { className: 'ce-name', textContent: x.label });
      const row = el('div', { className: 'ce-row' }, name, sel);
      row.dataset.id = x.id;
      const also = sameAs(list, chosen, x.id);
      if (also.length) {
        const names = also.map(id => list.find(y => y.id === id).label).join(', ');
        const only = el('button', { type: 'button', className: 'ce-link', textContent: 'Only here' });
        only.addEventListener('click', () => {
          const next = { ...cleanBindings(list, this.v.prefs.get(key)) };
          for (const id of also) next[id] = 'none';
          this._set(key, cleanBindings(list, next));
          this.render();
        });
        row.append(el('p', { className: 'fine ce-also' }, `${describe(to)} is also on: ${names}. `, only));
      }
      if (x.def !== to) row.classList.add('changed');
      return row;
    });
    this.$(wrap).replaceChildren(...rows);
  }

  _renderGestures() {
    this._bindingRows(GESTURES, 'gestures', 'gesture', 'ceGestures');
    // What "next" and "previous" mean for the swipes: the same setting as in Settings (Mouse and touch).
    const pref = this.v.prefs.get('swipe');
    const sel = el('select', { className: 'ce-select' });
    sel.setAttribute('aria-label', 'Next and previous switch');
    for (const [k, a] of Object.entries(SWIPE_ACTIONS)) sel.append(el('option', { value: k, textContent: k === 'off' ? 'Nothing' : a.label, selected: k === pref }));
    sel.addEventListener('change', () => {
      this._set('swipe', sel.value);
      const s = this.$('optSwipe');
      if (s) s.value = sel.value;
    });
    this.$('ceGestures').append(el('div', { className: 'ce-row' }, el('span', { className: 'ce-name', textContent: 'Next and previous switch' }), sel));
  }

  _renderMouse() { this._bindingRows(MOUSE_BUTTONS, 'mouseButtons', 'mouse', 'ceMouse'); }

  _renderHotkeys() {
    const list = hotkeysOf(this.v.prefs.get('hotkeys'));
    const save = next => { this._set('hotkeys', cleanHotkeys(next)); this._renderHotkeys(); };
    const rows = list.map((h, i) => {
      const keys = el('kbd', { className: 'ce-combo', textContent: comboLabel(h.combo, { apple: this.v.apple }) });
      const sel = this._select('hotkey', h.to, `What ${comboLabel(h.combo, { apple: this.v.apple })} does`, v => save(list.map((x, j) => (j === i ? { ...x, to: v } : x))));
      const x = el('button', { type: 'button', className: 'ke-x', textContent: '×', title: 'Remove this shortcut' });
      x.setAttribute('aria-label', `Remove ${comboLabel(h.combo, { apple: this.v.apple })}`);
      x.addEventListener('click', () => save(list.filter((_, j) => j !== i)));
      const row = el('div', { className: 'ce-row ce-hotkey' }, keys, sel, x);
      const warn = comboWarning(h.combo);
      if (warn) row.append(el('p', { className: 'fine ce-also' }, warn));
      return row;
    });
    this.$('ceHotkeys').replaceChildren(...rows);
    if (!rows.length) this.$('ceHotkeys').append(el('p', { className: 'fine', textContent: 'No shortcuts of Perch’s own: every key goes to the Mac.' }));
    this.$('ceAddHotkey').disabled = list.length >= MAX_HOTKEYS;
  }

  // Add a shortcut: the next key pressed with Ctrl, Alt or Cmd. Esc on its own stops listening.
  _listen() {
    const b = this.$('ceAddHotkey'), note = this.$('ceHotkeyNote');
    b.textContent = 'Press the shortcut now (Esc to stop)…';
    b.setAttribute('aria-pressed', 'true');
    this.v.hotkeyListen = true;
    this.listen = e => {
      if (e.type !== 'keydown' || !e.code || e.code === 'Unidentified') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const combo = comboOf(e);
      if (!combo) return; // a modifier on its own: wait for the key
      if (combo === 'Escape') { this._stopListening(); return; }
      const problem = comboProblem(combo);
      note.hidden = false;
      if (problem) { note.textContent = problem; return; }
      this._stopListening();
      const list = hotkeysOf(this.v.prefs.get('hotkeys'));
      const label = comboLabel(combo, { apple: this.v.apple });
      if (list.some(h => h.combo === combo)) {
        note.textContent = `${label} is already a shortcut: change what it does below.`;
      } else {
        this._set('hotkeys', cleanHotkeys([...list, { combo, to: 'act:settings' }]));
        note.textContent = `${label} added. Choose what it does.`;
      }
      this._renderHotkeys();
      const rows = this.$('ceHotkeys').querySelectorAll('.ce-hotkey');
      [...rows].find(r => r.querySelector('kbd').textContent === label)?.querySelector('select')?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', this.listen, true);
  }

  _stopListening() {
    if (!this.listen) return;
    window.removeEventListener('keydown', this.listen, true);
    this.listen = null;
    this.v.hotkeyListen = false;
    const b = this.$('ceAddHotkey');
    b.textContent = 'Add a shortcut: press it';
    b.setAttribute('aria-pressed', 'false');
  }

  _renderBars() {
    // The phone sheet, and the shortcut ring: ticked ones in their order (with buttons to move them), then the rest.
    const tiles = tilesOf(this.v.prefs.get('tiles'));
    this._orderList('ceTiles', tiles, TILE_CHOICES, next => { this._set('tiles', next); this._renderBars(); });
    const ring = ringOf(this.v.prefs.get('ring'));
    this.$('ceRingEdit').hidden = !this.v.phone;
    this._orderList('ceRing', ring, RING_CHOICES, next => { this._set('ring', next); this._renderBars(); }, RING_MAX);
    // The toolbar: which buttons are on it.
    const hidden = barHideOf(this.v.prefs.get('barHide'));
    this.$('ceBar').replaceChildren(...BAR_BUTTONS.map(([id, name]) => {
      const box = el('input', { type: 'checkbox', checked: !hidden.includes(id) });
      box.addEventListener('change', () => this._set('barHide', box.checked ? hidden.filter(x => x !== id) : [...hidden, id]));
      return el('label', { className: 'ke-item' }, box, el('span', { className: 'ce-tile-name', textContent: name }));
    }));
  }

  // A list of actions to tick and put in order; at most `max` ticked.
  _orderList(id, shown, all, save, max = Infinity) {
    const order = [...shown, ...all.filter(x => !shown.includes(x))];
    this.$(id).replaceChildren(...order.map(aid => {
      const a = ACTION_BY_ID.get(aid);
      const on = shown.includes(aid);
      // (A Mac shortcut on the wheel: by its name, or its keys if it's one of the person's own that has gone.)
      const name = a ? a.short ?? a.label : findShortcut(aid.slice(4), cleanCustom(this.v.prefs.get('customKeys')))?.title ?? aid.slice(6);
      const box = el('input', { type: 'checkbox', checked: on, disabled: !on && shown.length >= max });
      box.addEventListener('change', () => save(box.checked ? [...shown, aid] : shown.filter(x => x !== aid)));
      const item = el('label', { className: 'ke-item' }, box, el('span', { className: 'ce-tile-name', textContent: name }));
      const row = el('div', { className: 'ce-order' }, item);
      row.dataset.id = aid;
      if (on) {
        const i = shown.indexOf(aid);
        const move = (d, text, label) => {
          const b = el('button', { type: 'button', className: 'ce-move', textContent: text, disabled: i + d < 0 || i + d >= shown.length });
          b.setAttribute('aria-label', `${label}: ${name}`);
          b.addEventListener('click', () => {
            const next = [...shown];
            [next[i], next[i + d]] = [next[i + d], next[i]];
            save(next);
            this.$(id).querySelector(`[data-id="${aid}"] .ce-move[data-d="${d}"]`)?.focus({ preventScroll: true });
          });
          b.dataset.d = String(d);
          return b;
        };
        row.append(move(-1, '↑', 'Move up'), move(1, '↓', 'Move down'));
      }
      return row;
    }));
  }

  // --- Share ---

  async _copy() {
    const code = this.$('ceCode');
    code.value = exportCode(this.v.prefs.values);
    let ok = false;
    try { await navigator.clipboard.writeText(code.value); ok = true; } catch {
      code.select();
      try { ok = document.execCommand('copy'); } catch {}
    }
    this._say(ok ? 'Copied. Paste it into Controls, Share, on the other device.' : 'Select the code and copy it.');
  }

  _apply() {
    const got = importCode(this.$('ceImport').value);
    if (!got) return this._say('That isn’t a Perch controls code. Copy the whole code from Share on the other device.');
    const clean = {
      gestures: v => cleanBindings(GESTURES, v),
      mouseButtons: v => cleanBindings(MOUSE_BUTTONS, v),
      hotkeys: v => cleanHotkeys(v),
      tiles: v => (Array.isArray(v) ? tilesOf(v) : null),
      barHide: v => barHideOf(v),
      customKeys: v => cleanCustom(v),
      keysBar: v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 80) : null),
      keyRemap: v => cleanRemap(v),
      swapCtrlCmd: v => (typeof v === 'boolean' ? v : undefined),
      swipe: v => (v in SWIPE_ACTIONS ? v : undefined),
      padSwipe: v => (v in SWIPE_ACTIONS ? v : undefined),
      ring: v => (Array.isArray(v) ? ringOf(v) : null),
      pads: v => (Array.isArray(v) ? cleanLayouts(v) : undefined),
    };
    // Custom keys first: the keys bar can name them.
    for (const k of ['customKeys', ...SHARED.filter(k => k !== 'customKeys')]) {
      if (!(k in got)) continue;
      let v = clean[k](got[k]);
      // Game layouts are added to this device's, not put in their place (a layout of the same id is replaced).
      if (k === 'pads' && v) v = cleanLayouts([...cleanLayouts(this.v.prefs.get('pads')).filter(l => !v.some(x => x.id === l.id)), ...v]);
      if (v !== undefined) this.v.prefs.set(k, k === 'keysBar' ? cleanBar(v, cleanCustom(this.v.prefs.get('customKeys'))) : v);
    }
    this.v._controlsChanged?.('all');
    this.render();
    this.$('ceImport').value = '';
    this.$('ceCode').value = exportCode(this.v.prefs.values);
    this._say('Done: this device now uses that setup.');
  }

  _resetAll() {
    const d = defaultPrefs({ apple: this.v.apple });
    // (Game layouts are things made, not settings: they stay.)
    for (const k of SHARED) if (k !== 'pads') this.v.prefs.set(k, d[k]);
    this.v._controlsChanged?.('all');
    this.render();
    this.$('ceCode').value = exportCode(this.v.prefs.values);
    this._say('Every control is back as it was.');
  }

  _say(text) {
    const m = this.$('ceShareMsg');
    m.hidden = false;
    m.textContent = text;
  }
}
