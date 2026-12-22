// Moving the toolbar (or the bird it shrinks to) by hand: pure arithmetic, tested in Node; viewer/viewer.js does the rest.
//
// It glides along its edge under the pointer, held by the very spot it was picked up at, and stops at the ends. It used
// to put its middle under the pointer instead: a wide bar has little room to move, so nearly everywhere the pointer went
// put it hard against one end. And it went to whichever edge was nearest, so its grip, which sits at its left end, turned
// it onto the left edge near a corner. Now it stays on its edge until it's pulled well clear of it (fixed December 2026).

export const EDGE_HOLD = 110;

const clamp = (v, lo, hi) => Math.min(Math.max(lo, hi), Math.max(lo, v));

// The edge for a bar on `edge` with the pointer at (x, y) in a window of W by H.
export function edgeFor(edge, x, y, W, H) {
  const away = { top: y, bottom: H - y, left: x, right: W - x };
  const across = edge === 'top' || edge === 'bottom' ? H : W;
  if (away[edge] <= Math.min(EDGE_HOLD, across / 4)) return edge;
  return Object.keys(away).reduce((a, b) => (away[b] < away[a] ? b : a), edge);
}

// Where its middle goes along the edge, as a part of it (0 to 1): the pointer is at `at`, `grab` in from the bar's start.
export function middleFor(at, grab, size, room) {
  if (!(room > 0)) return 0.5;
  return (clamp(at - grab, 0, room - size) + size / 2) / room;
}

// A step along the edge from the keyboard. It starts from where the bar really is, so no press is lost past an end.
export function stepFrom(pos, step, size, room) {
  if (!(room > 0)) return 0.5;
  return middleFor(clamp(pos * room - size / 2, 0, room - size) + step * room, 0, size, room);
}
