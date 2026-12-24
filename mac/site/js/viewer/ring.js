// The shortcut wheel: hold the bird on a phone and a fan of the person's favourite actions opens around it. Slide the
// finger onto one and let go to do it, all in one touch; or let go on the bird and tap one. Nothing more on screen
// until then. The pencil in the middle, or holding a button, changes what's on it, there and then (ring-editor.js; also
// in Settings > Controls > Bars).
// fan() is pure (tested in Node); Ring draws it.
import { icon } from '../ui/icons.js';

// Where n items go around a point (x, y) on a w × h screen: a fan on the open side of it (away from the edges it's
// near), far enough out that neighbours don't touch, and every item whole on screen. Item centres, in pixels.
// It tries the smallest circle first and a bigger one while the items don't fit on the part of it that's on screen.
export function fan(n, x, y, w, h, { item = 56, margin = 8, label = 18 } = {}) {
  if (!(n > 0)) return [];
  // Each item's name sits under it: room for that below it, and between neighbours.
  const half = item / 2 + margin, gap = item + label + 4;
  const inside = (a, r) => {
    const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r;
    return px >= half + label && px <= w - half - label && py >= half && py <= h - half - label;
  };
  const STEP = Math.PI / 180;
  // n items on the on-screen part of the circle of radius r, or null when they don't fit there.
  const arc = (count, r) => {
    const ok = Array.from({ length: 360 }, (_, i) => inside(i * STEP - Math.PI, r));
    if (ok.every(Boolean)) return around(count, x, y, r, Math.atan2(h / 2 - y, w / 2 - x), count === 1 ? 0 : Math.min(Math.PI * 1.2, (count - 1) * gap / r));
    // The longest run of angles, all the way round, whose point on this circle is on screen.
    let best = null;
    for (let i = 0; i < 360; i++) {
      if (!ok[i] || ok[(i + 359) % 360]) continue; // the start of a run
      let len = 0;
      while (len < 360 && ok[(i + len) % 360]) len++;
      if (!best || len > best.len) best = { start: i, len };
    }
    if (!best) return null;
    const open = (best.len - 1) * STEP;
    const need = count === 1 ? 0 : (count - 1) * gap / r;
    if (open + 1e-9 < need) return null;
    // Centred on the open run, no wider than needed (a little more when there's room).
    const spread = count === 1 ? 0 : Math.min(open, Math.max(need, Math.min(Math.PI * 0.6, open)));
    return around(count, x, y, r, best.start * STEP - Math.PI + open / 2, spread);
  };
  // One row if it fits on screen, else two (or three) rows, one outside the other: the smallest circle that works.
  for (let rows = 1; rows <= 3; rows++) {
    for (let r = item * 1.55; r < Math.max(w, h); r *= 1.12) {
      const out = [];
      let left = n;
      for (let k = 0; k < rows && out; k++) {
        const count = Math.ceil(left / (rows - k));
        const row = arc(count, r + k * gap);
        if (!row) { out.length = 0; out.push(null); break; }
        out.push(...row);
        left -= count;
      }
      if (out.length === n && !out.includes(null)) return out;
    }
  }
  return around(n, x, y, item * 1.55, Math.atan2(h / 2 - y, w / 2 - x), Math.PI);
}

function around(n, x, y, r, mid, spread) {
  return Array.from({ length: n }, (_, i) => {
    const a = mid + (n === 1 ? 0 : -spread / 2 + spread * i / (n - 1));
    return { x: x + Math.cos(a) * r, y: y + Math.sin(a) * r };
  });
}

// Which item a finger at (px, py) points to: the nearest, once the finger is some way from the bird and not too far
// from that item. -1 for none.
export function aimed(spots, x, y, px, py, { start = 30, reach = 70 } = {}) {
  if (Math.hypot(px - x, py - y) < start) return -1;
  let best = -1, bestD = Infinity;
  spots.forEach((s, i) => {
    const d = Math.hypot(s.x - px, s.y - py);
    if (d < bestD) { best = i; bestD = d; }
  });
  return bestD <= reach ? best : -1;
}

const HOLD_EDIT_MS = 450; // a button on the open wheel held this long: change it

// A tick under the finger, where the phone has one. (Chrome won't before the page's first tap, and says so in its log.)
export const buzz = ms => { if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(ms); };

export class Ring {
  // root: where it's drawn (the viewer). onClose(): it closed, with or without a choice.
  constructor({ root, onClose = () => {} }) {
    this.root = root;
    this.onClose = onClose;
    this.el = null;
  }

  get open() { return !!this.el; }

  // items: [{id, label, mark (an element), run()}]. (x, y): the bird's centre, in the root's pixels. onEdit(i): change
  // the wheel, starting with its button i.
  show(items, x, y, { onEdit = null } = {}) {
    this.close(false);
    const r = this.root.getBoundingClientRect();
    this.spots = fan(items.length, x, y, r.width, r.height);
    this.items = items;
    this.at = { x, y };
    this.hot = -1;
    const wrap = document.createElement('div');
    wrap.className = 'ring';
    wrap.setAttribute('role', 'menu');
    wrap.setAttribute('aria-label', 'Shortcut wheel');
    this.buttons = items.map((it, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ring-item';
      b.setAttribute('role', 'menuitem');
      b.dataset.action = it.id;
      b.style.left = `${this.spots[i].x}px`;
      b.style.top = `${this.spots[i].y}px`;
      b.style.setProperty('--from-x', `${x - this.spots[i].x}px`);
      b.style.setProperty('--from-y', `${y - this.spots[i].y}px`);
      const name = document.createElement('span');
      name.className = 'ring-name';
      name.textContent = it.label;
      b.append(it.mark, name);
      b.addEventListener('click', e => { e.stopPropagation(); this._run(i); });
      if (onEdit) {
        // Held: change this one.
        let timer = null;
        const stop = () => clearTimeout(timer);
        b.addEventListener('pointerdown', () => { stop(); timer = setTimeout(() => { if (this.el === wrap) { this.close(false); onEdit(i); } }, HOLD_EDIT_MS); });
        for (const type of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(type, stop);
        b.addEventListener('contextmenu', e => e.preventDefault());
      }
      return b;
    });
    wrap.append(...this.buttons);
    if (onEdit) wrap.append(editButton(x, y, () => { this.close(false); onEdit(0); }));
    // A tap anywhere else closes it.
    wrap.addEventListener('pointerdown', e => { if (e.target === wrap) { e.preventDefault(); this.close(); } });
    wrap.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); this.close(); }
      const i = this.buttons.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); this.buttons[(i + 1) % this.buttons.length].focus(); }
      if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); this.buttons[(i - 1 + this.buttons.length) % this.buttons.length].focus(); }
    });
    this.el = wrap;
    this.root.append(wrap);
    buzz(8);
  }

  // The finger still down, sliding: light up the item it points to.
  move(px, py) {
    if (!this.el) return;
    const i = aimed(this.spots, this.at.x, this.at.y, px, py);
    if (i === this.hot) return;
    this.buttons[this.hot]?.classList.remove('hot');
    this.hot = i;
    this.buttons[i]?.classList.add('hot');
    if (i >= 0) buzz(4);
  }

  // The finger lifted: on an item, that's the choice. Otherwise the ring stays open for a tap.
  release(px, py) {
    if (!this.el) return false;
    const i = aimed(this.spots, this.at.x, this.at.y, px, py);
    if (i >= 0) { this._run(i); return true; }
    this.buttons[this.hot]?.classList.remove('hot');
    this.hot = -1;
    this.buttons[0]?.focus({ preventScroll: true });
    return false;
  }

  _run(i) {
    const it = this.items[i];
    this.close();
    it?.run();
  }

  close(tell = true) {
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    if (tell) this.onClose();
  }
}

// The pencil in the middle of the open wheel.
function editButton(x, y, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ring-mid';
  b.setAttribute('aria-label', 'Change what’s on the wheel');
  b.style.left = `${x}px`;
  b.style.top = `${y}px`;
  b.append(icon('pencil', { size: 24 }));
  const name = document.createElement('span');
  name.className = 'ring-name';
  name.textContent = 'Change';
  b.append(name);
  // Only for a press of its own: it's right under the finger that held the bird, whose click lands here as it lifts.
  let pressed = false;
  b.addEventListener('pointerdown', () => { pressed = true; });
  b.addEventListener('click', e => { e.stopPropagation(); if (pressed || e.detail === 0) onClick(); });
  return b;
}
