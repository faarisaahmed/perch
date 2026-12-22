// The launcher file: a small HTML file to keep on a computer that can't use passkeys (a school Chromebook, say).
// Opened, it starts Perch in an about:blank tab, the same way the website's own about:blank button does (site/js/blank.js),
// with this Mac's name filled in and its Worker relay named (connect.html#mac=…&relay=…, site/js/ui/pairlink.js
// parseHints): a frame opened by a local file keeps nothing between visits, so it can't remember either. Passkeys
// don't work in such a frame, so it is for the backup sign-in. The file holds no secret: the name and the relay's
// address only say where to look.

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// `url`: the official site's connect page. `relay`: the Worker relay's address, or null.
export function launcherTarget({ url, name, relay = null }) {
  const parts = [`mac=${encodeURIComponent(name)}`];
  if (relay) parts.push(`relay=${encodeURIComponent(relay)}`);
  return `${url.split('#')[0]}#${parts.join('&')}`;
}

export function launcherFileName(name) {
  return `Perch - ${String(name).replace(/[^a-z0-9-]/gi, '')}.html`;
}

export function launcherHtml({ url, name, relay = null }) {
  const target = launcherTarget({ url, name, relay });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Perch · ${esc(name)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 30em; padding: 32px 24px; }
  h1 { margin: 0 0 8px; font-size: 1.6rem; }
  code { font-size: 1.05em; }
  button { font: inherit; font-weight: 650; padding: 12px 22px; border-radius: 999px; border: 0; cursor: pointer;
    background: #1a7f64; color: #fff; }
  .muted { opacity: .75; font-size: .92rem; }
</style>
</head>
<body>
<main>
  <h1>Perch</h1>
  <p>Opens Perch for <code>${esc(name)}</code> in an about:blank tab.</p>
  <p><button type="button" id="go">Open Perch</button></p>
  <p class="muted" id="status" role="status"></p>
  <p class="muted">Sign in with the backup sign-in: the Mac's name (already filled in), its backup password and the 6-digit
    code. Passkeys don't work in a tab opened from a file. <a href="${esc(target)}" target="_blank" rel="noopener">Open it
    in a normal tab instead</a>.</p>
</main>
<script>
  // Made by Perch's setup page on the Mac. The tab is filled with DOM calls, not document.write(), so it stays about:blank.
  const target = ${JSON.stringify(target).replace(/</g, '\\u003c')};
  const allow = 'fullscreen; autoplay; publickey-credentials-get; publickey-credentials-create; clipboard-read; ' +
    'clipboard-write; keyboard-map; screen-wake-lock; microphone';
  document.getElementById('go').addEventListener('click', () => {
    const status = document.getElementById('status');
    const tab = window.open('about:blank', '_blank');
    if (!tab) { status.textContent = 'Your browser blocked the new tab. Allow pop-ups for this file and try again.'; return; }
    try {
      const doc = tab.document;
      doc.title = 'Perch';
      const style = doc.createElement('style');
      style.textContent = 'html,body{margin:0;height:100%;background:#000}iframe{border:0;width:100%;height:100%;display:block}';
      doc.head.append(style);
      const frame = doc.createElement('iframe');
      frame.setAttribute('allow', allow);
      frame.allowFullscreen = true;
      frame.title = 'Perch';
      frame.src = target;
      doc.body.append(frame);
      frame.focus();
      status.textContent = 'Opened Perch in a new about:blank tab.';
    } catch (e) {
      tab.location.href = target;
      status.textContent = 'Opened Perch in a new tab.';
    }
  });
</script>
</body>
</html>
`;
}
