// Where a finger or the mouse is on the Mac's screen.
//
// The picture's shape on this screen ("shape"): "fit" shows it whole with `object-fit: contain`, so a picture with a
// different shape from the window gets black bars (letterboxing) and only the middle part is the Mac's screen; "fill"
// covers the window (`object-fit: cover`) and slides to show the part that doesn't fit (`object-position`, the "pan",
// 0..1 each way); "stretch" squeezes it to the window's shape (`object-fit: fill`). On top of that the viewer can zoom in locally
// (pinch on a phone): the box is moved and scaled with a CSS transform `translate(x, y) scale(s)` whose origin is the
// box's top-left corner. These pure functions undo both, turning a pointer position in page (client) pixels into
// display coordinates from 0 to 1, origin top-left, as docs/PROTOCOL.md ("Input and pointer channels") asks for.

export const IDENTITY = Object.freeze({ scale: 1, x: 0, y: 0 });
export const MAX_ZOOM = 5;
export const SHAPES = ['fit', 'fill', 'stretch'];
export const CENTER = Object.freeze({ x: 0.5, y: 0.5 });
export const FIT = Object.freeze({ shape: 'fit', pan: CENTER });

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The rectangle the picture occupies inside a box of `width × height` for each shape (see above); with "fill" it can
// be bigger than the box, starting left of or above it. Until the first frame arrives the picture size is unknown (0):
// treat it as filling the whole box.
export function pictureRect(width, height, videoWidth, videoHeight, shape = 'fit', pan = CENTER) {
  if (!(videoWidth > 0 && videoHeight > 0) || !(width > 0 && height > 0) || shape === 'stretch') return { x: 0, y: 0, width, height };
  const scale = (shape === 'fill' ? Math.max : Math.min)(width / videoWidth, height / videoHeight);
  const w = videoWidth * scale, h = videoHeight * scale;
  const px = shape === 'fill' ? clamp(pan?.x ?? 0.5, 0, 1) : 0.5, py = shape === 'fill' ? clamp(pan?.y ?? 0.5, 0, 1) : 0.5;
  return { x: (width - w) * px + 0, y: (height - h) * py + 0, width: w, height: h }; // + 0: no -0
}

export const containRect = (width, height, videoWidth, videoHeight) => pictureRect(width, height, videoWidth, videoHeight);

// "fill": where the picture should slide so the spot under the pointer is that same fraction of the Mac's screen as of
// the window: the pointer at the window's edge is at the Mac's edge, and nothing is out of reach. Undoes the zoom.
export function followPan(clientX, clientY, box, view = IDENTITY) {
  if (!(box.width > 0 && box.height > 0)) return CENTER;
  const lx = (clientX - box.left - view.x) / view.scale, ly = (clientY - box.top - view.y) / view.scale;
  return { x: round(clamp(lx / box.width, 0, 1)), y: round(clamp(ly / box.height, 0, 1)) };
}

// How many page pixels one picture pixel takes up, for each shape (both ways the same, except when stretched).
export function shownScale(width, height, videoWidth, videoHeight, shape = 'fit') {
  const r = pictureRect(width, height, videoWidth, videoHeight, shape);
  return videoWidth > 0 && videoHeight > 0 ? [r.width / videoWidth, r.height / videoHeight] : [1, 1];
}

// The last page pixels at each side of the picture that are the Mac's very edge (toDisplay's edgePx).
export const EDGE_PX = 2;
// A Chromebook whose shelf hides itself shows it when the pointer touches the bottom of the screen: the same move that
// brings up the Mac's Dock, so both came up (the owner, December 2026). There the Mac's bottom edge starts this far
// above the picture's: the Dock is on its way before the pointer reaches the Chromebook's own edge. (What it costs: the
// Mac's last few rows of pixels, under the Dock's icons, can't be pointed at one by one.)
export const CHROMEBOOK_BOTTOM_PX = 18;
export const edgesFor = (ua = '') => (/\bCrOS\b/.test(ua)
  ? { left: EDGE_PX, right: EDGE_PX, top: EDGE_PX, bottom: CHROMEBOOK_BOTTOM_PX } : EDGE_PX);

// Page pixels → display coordinates. `box` is the untransformed box ({left, top, width, height}, what
// getBoundingClientRect() gives for the element that holds the zoomed wrapper), `view` the local zoom and pan.
// Returns {x, y, inside}: x and y are clamped to 0..1 so a drag that leaves the picture still ends on the edge.
// `edgePx`: within this many page pixels of the picture's edge counts as the edge itself. The page's pointer can't go
// past the last row of pixels, which (with the Mac's screen shrunk to fit) is a little short of the Mac's last row, so
// the Dock or a full-screen app's menu bar, which wait for the pointer at the very edge, would never come.
// A number for every side, or {left, right, top, bottom} (pointer.js edgesFor: a Chromebook's bottom edge is wider).
// `layout`: the picture's shape and, for "fill", where it has slid to ({shape, pan}).
export function toDisplay(clientX, clientY, box, videoWidth, videoHeight, view = IDENTITY, edgePx = 0, layout = FIT) {
  const localX = (clientX - box.left - view.x) / view.scale;
  const localY = (clientY - box.top - view.y) / view.scale;
  const pic = pictureRect(box.width, box.height, videoWidth, videoHeight, layout.shape, layout.pan);
  let nx = pic.width > 0 ? (localX - pic.x) / pic.width : 0;
  let ny = pic.height > 0 ? (localY - pic.y) / pic.height : 0;
  const inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;
  const e = typeof edgePx === 'number' ? { left: edgePx, right: edgePx, top: edgePx, bottom: edgePx } : (edgePx ?? {});
  if (pic.width > 0 && pic.height > 0) {
    // The edge the pointer can reach is the window's when the picture is bigger than it ("fill").
    const across = Math.min(pic.width, box.width) * view.scale, down = Math.min(pic.height, box.height) * view.scale;
    if (e.left > 0 && nx < e.left / across) nx = 0; else if (e.right > 0 && nx > 1 - e.right / across) nx = 1;
    if (e.top > 0 && ny < e.top / down) ny = 0; else if (e.bottom > 0 && ny > 1 - e.bottom / down) ny = 1;
  }
  return { x: round(clamp(nx, 0, 1)), y: round(clamp(ny, 0, 1)), inside };
}

// Display coordinates → page pixels (the inverse, used to place things over the picture and in tests).
export function fromDisplay(x, y, box, videoWidth, videoHeight, view = IDENTITY, layout = FIT) {
  const pic = pictureRect(box.width, box.height, videoWidth, videoHeight, layout.shape, layout.pan);
  return {
    x: box.left + view.x + (pic.x + x * pic.width) * view.scale,
    y: box.top + view.y + (pic.y + y * pic.height) * view.scale,
  };
}

// Six decimal places is far finer than any screen (a 6K display is 6016 pixels wide) and keeps messages short.
const round = v => Math.round(v * 1e6) / 1e6;

// Keeps a zoomed view covering the whole box: you can't pan the picture away into empty space.
export function clampView(view, box) {
  const scale = clamp(view.scale, 1, MAX_ZOOM);
  if (scale === 1) return IDENTITY;
  return {
    scale,
    x: clamp(view.x, box.width * (1 - scale), 0),
    y: clamp(view.y, box.height * (1 - scale), 0),
  };
}

// Zooms by `factor` keeping the spot under (clientX, clientY) where it is, like pinching a photo.
export function zoomAround(view, factor, clientX, clientY, box) {
  const scale = clamp(view.scale * factor, 1, MAX_ZOOM);
  const px = clientX - box.left, py = clientY - box.top;
  // The local point under the fingers before the zoom must stay under them after it.
  const lx = (px - view.x) / view.scale, ly = (py - view.y) / view.scale;
  return clampView({ scale, x: px - lx * scale, y: py - ly * scale }, box);
}

export function panView(view, dx, dy, box) {
  return clampView({ scale: view.scale, x: view.x + dx, y: view.y + dy }, box);
}

export const isZoomed = view => view.scale > 1.001;

// The CSS transform for the wrapper (transform-origin: 0 0).
export const viewTransform = view =>
  isZoomed(view) ? `translate(${view.x.toFixed(2)}px, ${view.y.toFixed(2)}px) scale(${view.scale.toFixed(4)})` : '';
