// The website's icons, drawn once here and exported as every file a browser asks for: the tab icon and the brand
// mark (img/icon.svg), the home-screen icons an iPhone or iPad uses (img/touch-v5-*.png: square, as iOS rounds
// the corners itself), and the installed-app icons in app.webmanifest (img/app-v5-*.png, one of them "maskable", with
// the bird inside the middle 80% so Android can cut it to any shape).
//
//   node mac/host/scripts/site-icons.mjs     (needs Google Chrome; macOS's sips does the resizing)
//
// The file names carry a version: an iPhone never fetches the icon of something already on its home screen again,
// and browsers keep icons for a long time, so a new drawing gets new names (and every page and the manifest point at
// them). The old names get the new drawing too, for any page still cached that asks for them.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from '../../tests/e2e/cdp.mjs';

const IMG = join(dirname(fileURLToPath(import.meta.url)), '../../site/img');
// Perch's blue-green, a touch lighter at the top, as on the Mac app's own icon; a white bird with a golden beak,
// twig and legs, its eye and shading in a deep shade of the ground (December 2026: richer than the first flat
// #0f766e with #ffd38a).
const TOP = '#14877e', BOTTOM = '#0b625b', DEEP = '#0a5751', EYE = '#08332f';
const WHITE = '#fff', TAIL = '#f3faf8', GOLD = '#f6c77f', BEAK = '#ffb648';

// The singing finch on its twig, in a 100×100 box: the same drawing as the viewer's connection light, with all three
// of its notes.
const GLYPH = `<g transform="translate(0.2 20.1) scale(.78)">
  <path d="M20 66C44 63 76 64 106 61" fill="none" stroke="${GOLD}" stroke-width="3.8" stroke-linecap="round"/>
  <path d="M84 63l10-7" fill="none" stroke="${GOLD}" stroke-width="3" stroke-linecap="round"/>
  <path d="M60 55l-2 9M67 55l-2 9" fill="none" stroke="${GOLD}" stroke-width="2.8" stroke-linecap="round"/>
  <path d="M52 40 10 49l3 4-4 3 41-8z" fill="${TAIL}"/>
  <path d="M92 24C90 17 83 13 77 14 70 15 66 20 62 26 56 33 50 37 44 41.6c3 8 12 15 20 15 12-1 22-9 26-19 1-3 2-6 2-8z" fill="${WHITE}"/>
  <path d="M41 45C50 31 66 29 76 36 70 45 58 49 41 45z" fill="${DEEP}" fill-opacity=".26"/>
  <path d="M66 19c4-5 14-7 21-3 3 2 4 5 5 8-8-4-18-5-26-5z" fill="${DEEP}" fill-opacity=".16"/>
  <path d="M91 21.5 101.5 19 92 26zM92 27l8.5 4.5-9.5-1z" fill="${BEAK}"/>
  <circle cx="83" cy="22" r="2.9" fill="${EYE}"/>
  <path d="M105.9 20.2a9 9 0 0 1 0 11.6M111.3 15.7a16 16 0 0 1 0 20.6M116.6 11.2a23 23 0 0 1 0 29.6" fill="none" stroke="${WHITE}" stroke-width="4.6" stroke-linecap="round"/>
</g>`;

const svg = ({ round = false, inset = 1 } = {}) => {
  const pad = (1 - inset) * 50;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<defs><linearGradient id="ground" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="${TOP}"/><stop offset="1" stop-color="${BOTTOM}"/></linearGradient></defs>
<rect width="100" height="100"${round ? ' rx="23"' : ''} fill="url(#ground)"/>
<g transform="translate(${pad} ${pad}) scale(${inset})">${GLYPH}</g>
</svg>
`;
};

const work = mkdtempSync(join(tmpdir(), 'perch-icons-'));
try {
  // Chrome draws each variant large; sips makes the sizes from that.
  const render = (name, source) => {
    const page = join(work, `${name}.html`);
    writeFileSync(page, `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:1024px;height:1024px}</style>${source}`);
    const out = join(work, `${name}.png`);
    execFileSync(CHROME, ['--headless', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000',
      `--screenshot=${out}`, '--window-size=1024,1024', `file://${page}`], { stdio: 'ignore' });
    return out;
  };
  const size = (from, px, to) => execFileSync('sips', ['-z', String(px), String(px), from, '--out', join(IMG, to)], { stdio: 'ignore' });

  writeFileSync(join(IMG, 'icon.svg'), svg({ round: true }));
  const square = render('square', svg());
  for (const px of [180, 167, 152, 120]) size(square, px, `touch-v5-${px}.png`);
  size(square, 180, 'apple-touch-icon.png');
  const round = render('round', svg({ round: true }));
  for (const px of [192, 512]) { size(round, px, `app-v5-${px}.png`); size(round, px, `app-${px}.png`); }
  const maskable = render('maskable', svg({ inset: 0.8 }));
  size(maskable, 512, 'app-v5-maskable-512.png');
  size(maskable, 512, 'app-maskable-512.png');
  console.log(`icons written to ${IMG}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
