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

if (allowedHere()) {
  import('./ui/app.js').then(m => m.start()).catch(e => {
    const p = document.getElementById('bootText');
    p.textContent = "Roost couldn't start in this browser. Try reloading the page, or a recent Safari, Chrome, Edge or Firefox.";
    console.error(e);
  });
} else {
  refuse();
}
