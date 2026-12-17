// The website's icons, drawn once here and exported as every file a browser asks for: the tab icon and the brand
// mark (img/icon.svg), the home-screen icons an iPhone or iPad uses (img/touch-v2-*.png: square, as iOS rounds
// the corners itself), and the installed-app icons in app.webmanifest (img/app-v2-*.png, one of them "maskable", with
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
// Night blue, the viewer's own dark colour, so the icon and the app it opens look like one thing.
const NIGHT = '#111a2e', WHITE = '#fff', BEAK = '#ffd38a';

// The bird on a screen, in a 100×100 box.
const GLYPH = `<g transform="translate(0 -2.5)">
  <rect x="20" y="44" width="60" height="38" rx="8" fill="none" stroke="${WHITE}" stroke-width="6"/>
  <path d="M50 35l-15-7 5 12z" fill="${WHITE}"/>
  <ellipse cx="58" cy="36" rx="13" ry="9" fill="${WHITE}"/>
  <circle cx="68" cy="27" r="7" fill="${WHITE}"/>
  <path d="M74 26l7 2.5-7 2.5z" fill="${BEAK}"/>
  <circle cx="70" cy="25.5" r="1.6" fill="${NIGHT}"/>
</g>`;

const svg = ({ round = false, inset = 1 } = {}) => {
  const pad = (1 - inset) * 50;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100"${round ? ' rx="23"' : ''} fill="${NIGHT}"/>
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
  for (const px of [180, 167, 152, 120]) size(square, px, `touch-v2-${px}.png`);
  size(square, 180, 'apple-touch-icon.png');
  const round = render('round', svg({ round: true }));
  for (const px of [192, 512]) { size(round, px, `app-v2-${px}.png`); size(round, px, `app-${px}.png`); }
  const maskable = render('maskable', svg({ inset: 0.8 }));
  size(maskable, 512, 'app-v2-maskable-512.png');
  size(maskable, 512, 'app-maskable-512.png');
  console.log(`icons written to ${IMG}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
