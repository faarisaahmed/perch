// The connect page's first script. It has no imports on purpose, so nothing else runs before this check.
//
// Roost runs inside any page that frames it, so a launcher can hold it: another website, a local .html file, or an
// about:blank or blob: tab made by a launcher (js/blank.js, About:Blank Lab and the like). The parent's address doesn't
// matter, so a file:// page or an about:blank tab with an opaque origin works too.
//
// The one frame it refuses is a sandboxed one without allow-same-origin: that gives Roost itself the opaque origin
// 'null', where it can't keep anything or sign in. Inside another site, passkeys don't work (the PC refuses passkeys
// made inside a cross-origin frame, so another page can't use them); the backup password does. Remembered computers
// aren't shared with the top-level site either, since browsers keep a frame's storage apart.
// The rest of the page (js/ui/app.js) is only loaded once the check passes.

window.perchRuns = true; // (js/platform.js loads the page again without it)

function allowedHere() {
  return window.origin !== 'null';
}

function refuse() {
  const real = location.hostname === 'just-rice.github.io';
  const url = real ? 'https://just-rice.github.io/perch/windows/connect.html' : location.href.split('#')[0];
  const p = document.getElementById('bootText');
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = real ? 'just-rice.github.io/perch/windows' : url;
  p.replaceChildren("Roost can't run inside a sandboxed frame. Open it directly, or let the frame keep its origin (allow-same-origin): ", link);
  document.getElementById('boot').classList.add('refused');
  document.title = 'Roost: open it directly';
}

// One of the page's files not loading once is a connection that dropped it, not a browser that can't run it: asked for again, and if that
// doesn't help, the page is loaded again (WebKit keeps to what failed as long as the page is open), three times a minute at most and
// only when the website answers.
async function load() {
  for (const ms of [300, 700, 1500, 3000]) {
    try { return await import('./ui/app.js'); } catch (e) { if (!(e instanceof TypeError)) throw e; }
    await new Promise(r => setTimeout(r, ms));
    if (ms > 300 && await reloads()) return new Promise(() => {});
  }
  return import('./ui/app.js');
}

async function reloads() {
  try {
    const KEY = 'perch.again.v1', now = Date.now(), { at = 0, n = 0 } = JSON.parse(sessionStorage.getItem(KEY)) ?? {};
    const recent = now - at < 60000;
    if (recent && n >= 3) return false;
    if (!(await fetch(location.pathname + location.search, { cache: 'no-cache', signal: AbortSignal.timeout(4000) })).ok) return false;
    sessionStorage.setItem(KEY, JSON.stringify({ at: now, n: recent ? n + 1 : 1 }));
    location.reload();
    return true;
  } catch { return false; } // (no network yet, or a frame that may keep nothing)
}

if (allowedHere()) {
  load().then(m => m.start()).catch(e => {
    const p = document.getElementById('bootText');
    p.textContent = "Roost couldn't start in this browser. Try reloading the page, or a recent Safari, Chrome, Edge or Firefox.";
    console.error(e);
  });
} else {
  refuse();
}
