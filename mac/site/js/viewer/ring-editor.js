// Changing the shortcut wheel where it is: the wheel stays open around the bird, one button on it is chosen, and a panel
// beside it shows everything that button could do. Tap one and it's on the wheel at once; drag a button onto another to
// swap them. (Settings > Controls > Bars has the same choices as a list.)
// place(), swap() and panelRect() are pure (tested in Node); RingEditor draws.
import { fan, buzz } from './ring.js';

const HALF = 28, NAME = 22, DRAG_PX = 8, DROP_PX = 60;
const PANEL_MIN = { width: 180, height: 130 }; // smaller than this it's no use

// `id` put at place `at` of the wheel. One that's on it already changes places with what was there.
export function place(ids, at, id, max) {
  const out = [...ids], was = out.indexOf(id);
  if (at >= out.length) return was >= 0 || out.length >= max ? out : [...out, id];
  if (was >= 0) return swap(out, at, was);
  out[at] = id;
  return out;
}

export function swap(ids, a, b) {
  const out = [...ids];
  [out[a], out[b]] = [out[b], out[a]];
  return out;
}

// Where the panel goes: the roomiest side of the wheel (`spots`, its buttons' centres, and the bird's, on a w × h
// screen), right beside it. {side, left, top, width, height} in pixels.
export function panelRect(spots, w, h, { most = 380, margin = 8 } = {}) {
  const xs = spots.map(s => s.x), ys = spots.map(s => s.y);
  const box = { l: Math.min(...xs) - HALF - margin, r: Math.max(...xs) + HALF + margin, t: Math.min(...ys) - HALF - margin, b: Math.max(...ys) + HALF + NAME + margin };
  const sides = [
    { side: 'top', left: margin, top: margin, width: w - 2 * margin, height: box.t - margin },
    { side: 'bottom', left: margin, top: box.b, width: w - 2 * margin, height: h - box.b - margin },
    { side: 'left', left: margin, top: margin, width: box.l - margin, height: h - 2 * margin },
    { side: 'right', left: box.r, top: margin, width: w - box.r - margin, height: h - 2 * margin },
  ];
  const room = s => (s.width < PANEL_MIN.width || s.height < PANEL_MIN.height ? 0 : 1e6) + Math.max(0, s.width) * Math.max(0, s.height);
  const best = sides.reduce((a, s) => (room(s) > room(a) ? s : a));
  if (best.side === 'top' && best.height > most) { best.top += best.height - most; best.height = most; }
  if (best.side === 'bottom') best.height = Math.min(best.height, most);
  if (best.side === 'left' && best.width > most * 1.4) { best.left += best.width - most * 1.4; best.width = most * 1.4; }
  if (best.side === 'right') best.width = Math.min(best.width, most * 1.4);
  return best;
}

// Where the wheel of n buttons, and its panel, go while it's changed: around the bird at (x, y), or, on a small phone with
// the bird halfway up and no room beside the wheel, as near it as leaves some. {x, y, spots, rect}.
export function layout(n, x, y, w, h) {
  let first = null;
  for (let off = 0; off < h; off += 20) {
    for (const at of off ? [y + off, y - off] : [y]) {
      if (off && (at < 40 || at > h - 50)) continue;
      const spots = fan(n, x, at, w, h), rect = panelRect([...spots, { x, y: at }], w, h);
      first ??= { x, y: at, spots, rect };
      if (rect.width >= PANEL_MIN.width && rect.height >= PANEL_MIN.height) return { x, y: at, spots, rect };
    }
  }
  return first;
}

export class RingEditor {
  // root: the viewer. look(id): {label, title, mark (a new element)}. groups(): [{name, ids}], what can go on the wheel.
  // save(ids), or save(null) for the usual ones; ids(): what's on it now. onClose().
  constructor({ root, max, look, groups, ids, save, onClose = () => {} }) {
    Object.assign(this, { root, max, look, groups, ids, save, onClose });
    this.el = null;
  }

  get open() { return !!this.el; }

  // (x, y): the bird's centre. at: the button chosen to begin with.
  show(x, y, at = 0) {
    this.close(false);
    this.at = { x, y };
    this.chosen = at;
    this.el = document.createElement('div');
    this.el.className = 'ring editing';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Change the shortcut wheel');
    this.el.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); } });
    // A tap beside it all is done with it. (Its own pointer events don't reach the picture.)
    this.el.addEventListener('pointerdown', e => { if (e.target === this.el) { e.preventDefault(); this.close(); } });
    this.wheel = document.createElement('div');
    this.panel = document.createElement('div');
    this.panel.className = 'ring-panel';
    this.el.append(this.wheel, this.panel);
    this.root.append(this.el);
    this._draw();
    this.panel.querySelector('.ring-choice[aria-pressed="true"]')?.scrollIntoView({ block: 'center' });
    this.wheel.querySelector('.chosen')?.focus({ preventScroll: true });
  }

  // The screen turned, or the bird moved.
  move(x, y) { if (this.el) { this.at = { x, y }; this._draw(); } }

  _set(ids, chosen = this.chosen) {
    this.save(ids);
    this.chosen = chosen;
    buzz(6);
    this._draw();
  }

  _draw() {
    // The buttons stay where they are on the wheel itself. Chosen past the last one: adding.
    const ids = this.ids(), more = ids.length < this.max;
    this.chosen = Math.max(0, Math.min(this.chosen, ids.length - (more ? 0 : 1)));
    const r = this.root.getBoundingClientRect();
    const { x, y, spots, rect } = layout(ids.length, this.at.x, this.at.y, r.width, r.height);
    this.spots = spots;
    const items = ids.map((id, i) => {
      const { label, title, mark } = this.look(id);
      const b = this._item(i, mark, label, `${title}. Change it`);
      b.dataset.action = id;
      this._drag(b, i);
      return b;
    });
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'ring-mid done';
    done.style.left = `${x}px`;
    done.style.top = `${y}px`;
    done.textContent = 'Done';
    done.addEventListener('click', e => { e.stopPropagation(); this.close(); });
    this.wheel.replaceChildren(...items, done);
    this._drawPanel(ids, rect);
  }

  _item(i, mark, label, says) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ring-item';
    b.classList.toggle('chosen', i === this.chosen);
    b.setAttribute('aria-pressed', String(i === this.chosen));
    b.setAttribute('aria-label', says);
    b.style.left = `${this.spots[i].x}px`;
    b.style.top = `${this.spots[i].y}px`;
    const name = document.createElement('span');
    name.className = 'ring-name';
    name.textContent = label;
    b.append(mark, name);
    b.addEventListener('click', e => {
      e.stopPropagation();
      if (this.dragged) return;
      this.chosen = i;
      this._draw();
      this.panel.querySelector('.ring-choice[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
      this.wheel.children[i]?.focus({ preventScroll: true });
    });
    return b;
  }

  // Dragged onto another button: the two change places.
  _drag(b, i) {
    let from = null;
    const near = (x, y) => {
      let best = -1, bestD = DROP_PX;
      this.ids().forEach((_, j) => {
        const d = Math.hypot(this.spots[j].x - x, this.spots[j].y - y);
        if (j !== i && d < bestD) { best = j; bestD = d; }
      });
      return best;
    };
    b.addEventListener('pointerdown', e => {
      e.preventDefault();
      from = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, over: -1 };
      try { b.setPointerCapture(e.pointerId); } catch {}
    });
    b.addEventListener('pointermove', e => {
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      if (!from.moved && Math.hypot(dx, dy) < DRAG_PX) return;
      from.moved = true;
      b.classList.add('dragging');
      b.style.transform = `translate(${dx}px, ${dy}px) scale(1.1)`;
      const over = near(this.spots[i].x + dx, this.spots[i].y + dy);
      if (over !== from.over) {
        this.wheel.children[from.over]?.classList.remove('hot');
        this.wheel.children[over]?.classList.add('hot');
        from.over = over;
      }
    });
    const end = e => {
      if (!from || e.pointerId !== from.id) return;
      const { moved, over } = from;
      from = null;
      if (!moved) return;
      // The click that follows isn't one.
      this.dragged = true;
      setTimeout(() => { this.dragged = false; }, 0);
      if (e.type === 'pointerup' && over >= 0) this._set(swap(this.ids(), i, over), over);
      else this._draw();
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
  }

  _drawPanel(ids, rect) {
    const { panel } = this, scrolled = panel.querySelector('.ring-choices')?.scrollTop ?? 0;
    panel.dataset.side = rect.side;
    for (const k of ['left', 'top', 'width', 'height']) panel.style[k] = `${Math.round(rect[k])}px`;
    const now = ids[this.chosen];
    const head = document.createElement('div');
    head.className = 'ring-panel-head';
    const title = document.createElement('strong');
    title.textContent = now ? `Change ${this.look(now).label} to…` : 'Add to the wheel…';
    head.append(title);
    const small = (text, says, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn small quiet';
      b.textContent = text;
      b.setAttribute('aria-label', says);
      b.addEventListener('click', fn);
      head.append(b);
      return b;
    };
    if (now && ids.length < this.max) small('+ Add', 'Add a button to the wheel', () => { this.chosen = ids.length; this._draw(); });
    if (now && ids.length > 1) small('Remove', `Take ${this.look(now).label} off the wheel`, () => this._set(ids.filter((_, i) => i !== this.chosen)));
    small('Reset', 'Back to the usual wheel', () => this._set(null, 0));
    const list = document.createElement('div');
    list.className = 'ring-choices';
    for (const g of this.groups()) {
      if (!g.ids.length) continue;
      const h = document.createElement('h3');
      h.textContent = g.name;
      const grid = document.createElement('div');
      grid.className = 'ring-grid';
      for (const id of g.ids) {
        if (!now && ids.includes(id)) continue; // adding: only what isn't on it yet
        const { label, title: says, mark } = this.look(id);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ring-choice';
        b.dataset.id = id;
        b.classList.toggle('on', ids.includes(id));
        b.setAttribute('aria-pressed', String(id === now));
        b.setAttribute('aria-label', says);
        const name = document.createElement('span');
        name.className = 'ring-choice-name';
        name.textContent = label;
        b.append(mark, name);
        b.addEventListener('click', () => {
          const next = place(ids, this.chosen, id, this.max);
          // One added: still adding, so several can be added in a row.
          this._set(next, next.length > ids.length ? next.length : this.chosen);
        });
        grid.append(b);
      }
      list.append(h, grid);
    }
    panel.replaceChildren(head, list);
    list.scrollTop = scrolled;
  }

  close(tell = true) {
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    if (tell) this.onClose();
  }
}
