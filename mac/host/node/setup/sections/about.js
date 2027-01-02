// About: version and updates, links, and the big switches: a new name (made up, or chosen), Start over and Uninstall.
import { $, setText, show, say, busy } from '../lib/dom.js';
import { confirmInline } from '../lib/confirm.js';
import { normalizeMacName, CUSTOM_MAC_NAME_RE } from '../lib/names.js';

const RELEASES = 'https://github.com/Just-Rice/perch/releases';
const safeReleaseUrl = (url) => (typeof url === 'string' && url.startsWith(`${RELEASES}/`) ? url : RELEASES);

export function about(ctx) {
  const status = $('updateStatus');
  const error = $('aboutError');

  $('checkUpdatesBtn').addEventListener('click', async (e) => {
    setText(status, 'Checking…');
    const r = await busy(e.currentTarget, error, async () => ({ update: await ctx.post('checkForUpdates') }));
    if (!r) { setText(status, ''); return; }
    // false: Perch got no answer from GitHub (null: this is the newest). Don't promise "latest" then, nor while it's offline.
    const servers = Array.isArray(ctx.state?.rendezvous) ? ctx.state.rendezvous : [];
    const offline = servers.length > 0 && !servers.some(s => s.connected);
    setText(status, r.update ? '' : offline ? 'Couldn\'t check: this Mac can\'t reach the internet right now.'
      : r.update === false ? 'Couldn\'t check: GitHub didn\'t answer. Try again in a few minutes.' : 'You have the latest version.');
  });

  $('installUpdateBtn').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    const r = await busy(button, error, async () => { await ctx.post('installUpdate'); return true; });
    if (!r) return;
    button.disabled = true; // once is enough: Perch is about to restart
    setText(status, 'Updating… Perch will close and open again by itself in a minute or two. Then open Setup ' +
      'again from the menu bar. If it doesn\'t, a Restart Perch button appears at the top of this page.');
  });

  $('renameMacBtn').addEventListener('click', (e) => {
    const hasBackup = ctx.state?.backup?.set === true;
    confirmInline(e.currentTarget, {
      text: 'Give this Mac a new name? Your devices keep working.' +
        (hasBackup ? ' The backup password is removed, so you\'ll need to set it again.' : ''),
      yes: 'Get a new name', no: 'Keep this name',
      onYes: async () => { await ctx.post('newMacName'); $('macName').focus(); },
    });
  });

  // A name the owner picks: allowed, but not recommended (it is easier to guess than a made-up one).
  const customName = $('customName');
  const customError = $('customNameError');
  customName.addEventListener('input', () => say(customError, ''));
  $('customNameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = normalizeMacName(customName.value);
    if (!CUSTOM_MAC_NAME_RE.test(name)) {
      say(customError, 'Use 4 to 40 letters or numbers, with single hyphens between words, like jordan-macbook.');
      customName.focus();
      return;
    }
    const hasBackup = ctx.state?.backup?.set === true;
    confirmInline($('customNameBtn'), {
      text: `Rename this Mac to “${name}”? It's easier to guess than a made-up name. Your devices keep working.` +
        (hasBackup ? ' The backup password is removed, so you\'ll need to set it again.' : ''),
      yes: 'Use this name', no: 'Cancel',
      onYes: async () => {
        try {
          await ctx.post('customMacName', { name });
        } catch (err) {
          say(customError, err.message);
          return;
        }
        customName.value = '';
        $('customNameBox').open = false;
        $('macName').focus();
      },
    });
  });

  $('resetBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Start over? Every device is removed, your authenticator app\'s Perch codes stop working and this Mac ' +
        'gets a new name. This can\'t be undone.',
      yes: 'Start over', no: 'Cancel', danger: true,
      onYes: async () => {
        await ctx.post('reset');
        // Everything starts again from the setup steps, with the devices and activity (now empty) under them.
        $('tabSecurity').click();
        window.scrollTo({ top: 0 });
        $('macName').focus();
      },
    });
  });

  $('uninstallBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Uninstall Perch? It stops now, every device is removed and the app goes to the Trash.',
      yes: 'Uninstall Perch', no: 'Cancel', danger: true,
      onYes: async () => { await ctx.post('uninstall'); ctx.farewell(); },
    });
  });
  $('macName').tabIndex = -1;

  return {
    render(st) {
      if (!st) return;
      setText($('aboutVersion'), st.version ?? '');
      const servers = Array.isArray(st.rendezvous) ? st.rendezvous : [];
      setText($('aboutOnline'), servers.length === 0 ? '—'
        : servers.some(r => r.connected) ? 'Connected' : 'Not connected. Perch keeps trying.');
      // Already installed and only waiting for a restart (the note at the top of the page): nothing to install.
      const u = st.update && st.update.version !== st.restart?.version ? st.update : null;
      show($('updateBox'), !!u);
      if (u) {
        setText($('updateVersion'), u.version);
        setText($('updateNotes'), u.notes ?? '');
        $('updateLink').href = safeReleaseUrl(u.url);
      }
    },
  };
}
