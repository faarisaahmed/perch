// The signed-in screen: the Mac's picture and sound filling the window, an auto-hiding toolbar, status notes, the
// keys bar and connection details. Input goes through viewer/pointer.js and viewer/keyboard.js.
//
// `session` is a ui/connection.js Connection (or the demo's stand-in, ui/demo.js) with send(), sendInput(),
// sendPointer(), getStats(), stream and the onstream / onmessage / onlink hooks.
import { PointerInput } from './pointer.js';
import { KeyboardInput } from './keyboard.js';
import { Banners } from './banners.js';
import { searchActions, matches, ACTIONS, tilesOf, BAR_BUTTONS, barHideOf, ringOf, RING_CHOICES, RING_MAX, ringKeyLook } from './actions.js';
import { GamePad } from './gamepad-ui.js';
import { Ring } from './ring.js';
import { RingEditor } from './ring-editor.js';
import { GESTURES, MOUSE_BUTTONS, bindingOf, clicksFor, comboOf, hotkeysOf } from './bindings.js';
import { edgeFor, middleFor, stepFrom } from './bar.js';
import { ControlsEditor } from './controls-editor.js';
import { HelpUi } from './help-ui.js';
import { readStats, summarize, linkQuality, QUALITY_WORDS, statsLines, selectedRoute, seenReport, noteFreeze, freezesAgo } from './stats.js';
import { IDENTITY, isZoomed, viewTransform, clampView, SHAPES, CENTER, shownScale } from './coords.js';
import { LINK_HINT_MS, knowsKeyboard, linkHint, onlyAtATap, rememberView, wantsFocusTold } from './lastview.js';
import { OwnPointer } from './ownpointer.js';
import { Away, PROBE_MS, PROBE_RENEW_MS, PROBE_MOST_MS } from './away.js';
import { touchpadOn } from './touchpad.js';
import { StallWatch, videoCounts, STALL_CHECK_MS } from './stall.js';
import { arrangement, neighbour, entryPoint, EdgeFlip, EDGE_DWELL_MS } from './displays.js';
import { errorMessage } from '../ui/messages.js';
import { fillIcons, setIcon, icon } from '../ui/icons.js';
import { QUALITY } from '../shared/proto.js';
import { ClipUp } from '../shared/clipup.js';

import { pressMessages, keyMap, ownCode, SHIFT, META } from './keys.js';
import {
  GROUPS, CATALOG, DEFAULT_BAR, FUNCTION_KEYS, CUSTOM_KEYS, SWIPE_ACTIONS, makeCustom, cleanCustom, cleanBar, findShortcut, toggleOnBar,
  makeSnippet, saveCustom, MAC_KEYS, ownKeyName, cleanRemap,
} from './shortcuts.js';

const choiceOf = q => (q === 'fast' ? 'smooth' : q);

const HIDE_AFTER_MS = 3500;  // the toolbar tucks itself away after this long without being used
const EDGE_ZONE_PX = 6;      // a hidden bar comes back when the mouse touches its edge (this close to it), and only then
const EDGES = ['top', 'bottom', 'left', 'right'];
const DOUBLE_ESC_MS = 600;   // Esc twice within this brings back a hidden pointer
const ESC_SEEN_MS = 400;     // an Esc the page saw this recently already went to the Mac
const AUTO_RECONNECT_S = 3;  // a dropped connection reconnects by itself after this many seconds (once online)
// How long the bird is held before the shortcut ring opens (a tap is shorter; a drag moves first).
const RING_HOLD_MS = 320;
const PING_MS = 2000;
const INTRO_DELAY_MS = 900;  // the first-run cards come up this long after the viewer opens
const SEEN_EVERY_MS = 20000;   // how often the viewer tells the Mac what it showed (_seen)
const MAX_CLIP = 30000; // clipboard text, either way (the Mac has the same limit)
const MAX_CLIP_IMAGE = 20 * 1024 * 1024; // clipboard pictures, either way (the Mac has the same limit)
const PLAY_BACK_MS = 1000;               // back at the page: a video still stopped after this long is started again
const PLAY_STOPPED_MS = 5000;            // and one stopped while the page shows (Siri, an alarm): the phone mostly does it itself when that is over
const PASTE_WAIT_MS = 400;               // after ⌘V, how long the browser's paste event gets before the Mac pastes its own

// How long "Tap for sound" shows at the start of a visit when sound is switched off.
const MUTED_HINT_MS = 5000;

const pageBuild = () => globalThis.document?.querySelector?.('meta[name="perch-build"]')?.content;

export class Viewer {
  constructor({ root, session, hi, ready, prefs, env, apple, touchFirst, log = () => {}, onLeave, onReconnect, onHome }) {
    Object.assign(this, { root, session, hi, ready, prefs, env, apple, touchFirst, log, onLeave, onReconnect, onHome });
    this.$ = id => document.getElementById(id);
    this.view = IDENTITY;
    this.timers = [];
    this.listeners = [];
    this.pingN = 0;
    this.away = new Away(); // coming back to the page after a while (away.js)
    this.probeN = 0;
    this.updating = null;      // {version, restart}: Perch is updating, as asked from here (its quitting is that)
    this.pingMs = null;
    this.lastSnap = null;
    this.summary = null;
    this.status = {};
    this.over = false;
    // The phone's keyboard button needs no pointing out to someone who has been here before (_textFocus).
    this.knowsKeyboard = knowsKeyboard(prefs);
    this.guest = ready.guest === true;   // watching through a guest link: never any control
    this.inputAllowed = !this.guest && ready.input !== false;
    this.display = { ...(ready.display || {}) };
    this.hideTimer = null;
  }

  mount() {
    const { root, session } = this;
    root.hidden = false;
    root.classList.toggle('touch', !!this.touchFirst);
    document.body.classList.add('viewing');
    fillIcons(root);
    this.video = this.$('video');
    this.surface = this.$('surface');
    this.zoomEl = this.$('zoom');
    this.banners = new Banners(this.$('banners'));
    this.banners.clear();
    this.$('ended').hidden = true;
    this.$('stats').hidden = !this.prefs.get('stats');
    this.$('tbStats').setAttribute('aria-pressed', String(!this.$('stats').hidden));

    const attach = stream => {
      if (this.video.srcObject !== stream) this.video.srcObject = stream;
      this._play();
    };
    session.onstream = attach; // (a stream there already is attached below, once the first 'view' has gone)
    session.onmessage = m => this._message(m);
    session.onlink = state => {
      if (state === 'disconnected') {
        this.banners.show('link', { kind: 'warn', icon: 'refresh', title: 'Reconnecting…', body: 'The connection to your Mac dropped for a moment.' });
      } else {
        this.banners.hide('link');
      }
    };

    this._wireToolbar();
    const enabled = () => this.inputAllowed && !this.over;
    const activity = e => this._activity(e);
    this.pointer = new PointerInput({
      surface: this.surface, video: this.video, session,
      view: { get: () => this.view, set: v => this.setView(v) },
      layout: { get: () => ({ shape: this._shape(), pan: this.pan }), pan: p => this._setPan(p) },
      size: () => [this.display.width || 0, this.display.height || 0],
      enabled, onActivity: activity, touchpad: () => this._touchpad(),
      onSwipe: (dir, from) => this._swipe(dir, from),
      swipesOn: () => this.inputAllowed && this.prefs.get('padSwipe') in SWIPE_ACTIONS && this.prefs.get('padSwipe') !== 'off',
      ctrlHeld: () => !!this.keys?.ctrlHeld(), pinches: () => !!session.caps?.includes('pinch'),
      mouseSpeed: () => this.prefs.get('mouseSpeed'),
      onEdge: (p, push, locked) => this._edge(p, push, locked),
      claimDown: e => this._captureByClick(e),
      scrollSpeed: () => this.prefs.get('scrollSpeed'),
      onGesture: a => this._gesture(a),
      onButton: e => this._mouseButton(e),
      onMoved: p => this.ownPointer.moved(p.x, p.y),
    });
    // On a phone the page draws the Mac's pointer itself, on Macs that can leave it out of the picture (_drawsPointer).
    this.ownPointer = new OwnPointer({
      parent: this.zoomEl, ping: () => this.pingMs ?? 0, onPlace: p => this.pointer.placed(p),
      picture: () => { const [vw, vh] = this.pointer.pictureSize(); return { width: this.surface.clientWidth, height: this.surface.clientHeight, vw, vh, shape: this._shape(), pan: this.pan }; },
    });
    this.keys = new KeyboardInput({
      surface: this.surface, softkbd: this.$('softkbd'), keysBar: this.$('keysBar'), session,
      swapCtrlCmd: () => !this.apple && this.prefs.get('swapCtrlCmd'), enabled, onActivity: activity,
      remap: () => this.remap,
      shortcut: id => findShortcut(id, this.customKeys),
      onPasteKey: () => this._pasteKey(),
      onScroll: dy => this.pointer.scrollBy(dy),
      modsHeld: () => this.pad?.modsHeld() ?? 0,
    });
    // ⌘V / Ctrl+V on the picture, with the clipboard shared: whatever was copied last, on either side, is pasted.
    this._on(window, 'paste', e => this._onPaste(e), true);
    // When this device's clipboard may have last changed: coming back to this page (from copying elsewhere, say), or
    // a copy in one of this page's own boxes. The Mac's copies are timed as they arrive (_mirrorClip).
    this.localCopyAt = this.macCopyAt = -Infinity;
    const local = () => { this.localCopyAt = performance.now(); };
    this._on(window, 'focus', local);
    this._on(document, 'copy', local);
    this._on(document, 'cut', local);
    // A Mac copy that couldn't be written here is written with the next click on the page; but once the person
    // leaves the page, this device's clipboard is theirs again: nothing old is written over it when they come back.
    this._on(window, 'pointerdown', () => this._retryMirror(), true);
    this._on(window, 'blur', () => { this.pendingMirror = null; });
    // Our own shortcut first, before the keys go to the Mac: Ctrl+Alt+Shift+T reaches the toolbar from the keyboard.
    this._on(window, 'keydown', e => this._ownShortcut(e), true);
    this.pointer.attach();
    this.keys.attach();
    this._wireGame(enabled);
    this._wireKeyboardButton();
    this._wireDock();
    this.controls = new ControlsEditor(this);
    this.controls.wire();
    this.help = new HelpUi(this);
    this.help.wire();
    this._applyBar();
    this._wireKeysBar();
    this._wireRemap();
    this._wirePlacement();
    this._wireShape();

    this._applyStatus({ locked: this.ready.locked, input: this.ready.input });
    this._offerUpdate(this.ready.update);
    // "fast" is Smooth's old name (a Mac or a saved choice from before may still say it).
    const q = choiceOf(this.prefs.get('quality'));
    this.$('tbQuality').value = q in QUALITY && !this.guest ? q : choiceOf(this.ready.quality);
    if (!this.guest && q in QUALITY && q !== this.ready.quality) session.send({ t: 'quality', preset: q });

    this._every(PING_MS, () => this._ping());
    this._every(1000, () => this._stats());
    // A picture stuck on a lost packet asks for a keyframe sooner than the browser itself would (stall.js).
    this.stall = new StallWatch();
    this._every(STALL_CHECK_MS, () => this._checkStall());
    this._ping();
    // Keep this device's screen on while the Mac is on it (phones dim and lock after a minute or so).
    this._keepAwake();
    this._on(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') this._keepAwake(); });
    this._on(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') this._releaseCmd(); // (its timer may not run any more)
      // Out of sight: the computer stops the picture (sound goes on) until the page is back (session.mjs 'away').
      if (!this.over) this.session.send({ t: 'away', on: document.visibilityState === 'hidden' });
      if (this.away.change()) this._probe();
      if (document.visibilityState === 'visible') this.autoTick?.();
    });
    // A call, Siri, an alarm or earphones taken out stop the video on a phone, and the phone doesn't always start it again: a still
    // picture and no sound until the person connected anew (everything still arrives, so nothing else notices).
    this._on(this.video, 'pause', () => { if (!this.cameBack) this._playSoon(PLAY_STOPPED_MS); });
    this._on(document, 'visibilitychange', () => {
      this.cameBack = document.visibilityState === 'visible';
      this._playSoon(PLAY_BACK_MS);
    });
    this._on(document, 'pointerdown', () => this._playAgain(), true);
    if (window.visualViewport) {
      const vv = window.visualViewport;
      const fit = () => {
        // iPhones don't shrink the page for the on-screen keyboard; lift the keys bar above it ourselves.
        const below = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
        root.style.setProperty('--kb-inset', `${Math.round(below)}px`);
      };
      this._on(vv, 'resize', fit);
      this._on(vv, 'scroll', fit);
      fit();
    }
    this._on(window, 'resize', () => { this.setView(this.view); this._reportView(); this.pointer.showPointer(); this.ownPointer.place(); });
    this._on(this.video, 'resize', () => { this._reportView(); this._shapeUi(); this.ownPointer.place(); }); // the picture's own size or shape changed
    this._reportView();
    // Only now the picture that is already here. Attaching it sets up the browser's video player, and everything queued
    // behind that waited about 110 ms, the first 'view' included, which the Mac waits for before it starts the
    // picture: typing the code to the first picture went from 455 to 360 ms on this computer (tests/e2e/latency.bench.mjs,
    // December 2026). The view's timer was set just above, so it runs first.
    if (session.stream) setTimeout(() => { if (!this.over) attach(session.stream); }, 0);
    this._on(document, 'fullscreenchange', () => this._fullscreenChanged());
    this._on(document, 'webkitfullscreenchange', () => this._fullscreenChanged());
    this.surface.focus({ preventScroll: true });
    this._showToolbar();
    // The first time: three cards on clicking, scrolling and where everything is, once the
    // picture has had a moment to come up.
    this.introTimer = setTimeout(() => this.help?.maybeIntro(), INTRO_DELAY_MS);
  }

  // The session ended (the Mac said bye, the network went): freeze the picture and say what happened.
  // auto: the connection dropped, and onAuto() reconnects by itself after a short countdown (which can be stopped).
  ended(m, { canReconnect = true, auto = false, onAuto } = {}) {
    this.gone = true;
    if (this.over) return;
    this._releaseCmd();
    this.over = true;
    this._micOff();
    this._letSleep();
    this._letGoOfMouse();
    this.keys?.releaseAll();
    this.pad?.releaseAll();
    this.ring?.close();
    this.ringEditor?.close(false);
    this._clearTimers();
    this.$('endedTitle').textContent = m.title;
    this.$('endedBody').textContent = m.body;
    const again = this.$('btnReconnect');
    again.hidden = !canReconnect;
    again.onclick = () => this.onReconnect();
    this.$('btnEndHome').onclick = () => this.onHome();
    this.$('ended').hidden = false;
    this.$('soundPrompt').hidden = true;
    this.$('clipSheet').hidden = true;
    this._inviteKeyboard(null);
    this.$('endedTitle').focus();
    this._autoReconnect(auto && canReconnect && onAuto ? onAuto : null);
  }

  _autoReconnect(go) {
    const stop = () => { clearInterval(this.autoTimer); this.autoTick = null; };
    stop();
    const note = this.$('endedAuto');
    note.hidden = !go;
    if (!go) return;
    this.$('endedAutoStop').onclick = () => {
      stop();
      note.hidden = true;
      this.$('btnReconnect').focus();
    };
    // A drop not watched (away.js): straight away, once the page is in view (visibilitychange ticks at once).
    let left = this.away.unseen() ? 0 : AUTO_RECONNECT_S;
    const tick = () => {
      // Offline, or out of sight: wait (trying now would only fail).
      if (navigator.onLine === false) {
        this.$('endedAutoText').textContent = 'Reconnecting once this device is back online.';
        return;
      }
      if (document.visibilityState !== 'visible') return;
      if (left <= 0) {
        stop();
        this.$('endedAutoText').textContent = 'Reconnecting…';
        go();
        return;
      }
      this.$('endedAutoText').textContent = `Reconnecting by itself in ${left}…`;
      left--;
    };
    this.autoTick = tick;
    tick();
    if (this.autoTick) this.autoTimer = setInterval(tick, 1000);
  }

  destroy() {
    this.gone = true;
    this._letSleep();
    this._releaseCmd();
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.placeFrame);
    this._letGoOfMouse();
    clearTimeout(this.escTimer);
    clearInterval(this.autoTimer);
    this.autoTick = null;
    clearTimeout(this.probeTimer);
    clearTimeout(this.hideNoteTimer);
    clearTimeout(this.inviteTimer);
    clearTimeout(this.introTimer);
    this.help?.destroy();
    this.pad?.destroy();
    this.ring?.close();
    this.ringEditor?.close(false);
    this.pointer?.detach();
    this.ownPointer?.remove();
    this.keys?.detach();
    for (const [el, type, fn, opts] of this.listeners) el.removeEventListener(type, fn, opts);
    this.listeners = [];
    this._clearTimers();
    clearTimeout(this.hideTimer);
    clearTimeout(this.viewTimer);
    clearTimeout(this.playTimer);
    this._micOff();
    if (this.session) { this.session.onmessage = this.session.onstream = this.session.onlink = this.session.onmicended = () => {}; }
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    this.setView(IDENTITY);
    this.banners?.clear();
    for (const id of ['ended', 'moreMenu', 'keysBar', 'keysEditor', 'remapEditor', 'soundPrompt', 'clipSheet', 'controlsEditor', 'helpSheet', 'intro']) this.$(id).hidden = true;
    this._stopRemapListen();
    clearTimeout(this.clipNoteTimer);
    this.clipWaiter = null;
    this.$('tbKeys').setAttribute('aria-pressed', 'false');
    this._inviteKeyboard(null);
    // The browser says the mouse is let go only after these listeners are gone: don't leave the pointer hidden.
    this.root.classList.remove('tb-on', 'zoomed', 'captured', 'touchpad', 'tb-pinned', 'tb-vertical', 'tb-mini', 'tb-dragging', 'nocursor', ...EDGES.map(e => `tb-${e}`),
      ...SHAPES.map(s => `shape-${s}`));
    this.root.hidden = true;
    document.body.classList.remove('viewing');
    navigator.keyboard?.unlock?.();
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  }

  // Local zoom: a CSS transform on the picture's wrapper. Nothing changes on the Mac.
  setView(v) {
    const box = this.surface.getBoundingClientRect();
    this.view = clampView(v, box);
    this.zoomEl.style.transform = viewTransform(this.view);
    const zoomed = isZoomed(this.view);
    if (this.pointer) this._reportView();
    this.root.classList.toggle('zoomed', zoomed);
    this.$('optZoom').disabled = !zoomed;
    if (zoomed && !this.wasZoomed && this.touchFirst) this.help?.tip('zoom');
    this.wasZoomed = zoomed;
  }

  // --- messages from the Mac ---

  _message(m) {
    if (m.t === 'pong') {
      if (m.n < 0) { this.clipUp?.pong(m.n); return; }
      if (typeof m.ts === 'number') this.pingMs = Math.max(0, performance.now() - m.ts);
      if (this.probeN && m.n >= this.probeN) { clearTimeout(this.probeTimer); this.probeN = 0; }
    } else if (m.t === 'status') {
      this._rememberLink(m);
      this._applyStatus(m);
    } else if (m.t === 'clip-part') {
      this._clipPartIn(m);
    } else if (m.t === 'clip') {
      if (m.auto) this._mirrorClip(m);
      else {
        this.clipWaiter?.(m);
        this.clipWaiter = null;
      }
    } else if (m.t === 'clip-set') {
      this.clipUp?.done();
      this._clipSetDone(m.ok === true);
    } else if (m.t === 'cur' || m.t === 'curat') {
      this.ownPointer.message(m);
    } else if (m.t === 'textfocus') {
      this._textFocus(m.editable === true, m.secure === true);
    } else if (m.t === 'windows') {
      this._setWindows(Array.isArray(m.list) ? m.list : []);
    } else if (m.t === 'mic') {
      // The Mac couldn't play the microphone (its sound output went away), or stopped it.
      if (m.on === false && this.micOn) {
        this._micOff();
        this.banners.show('mic', { kind: 'warn', icon: 'warn', title: "Your Mac couldn't play your microphone.",
          body: 'Check the sound output chosen in Perch\'s Setup on the Mac.', dismissible: true });
      }
    } else if (m.t === 'fit') {
      if (m.ok === false) {
        this.banners.show('fit', { kind: 'warn', icon: 'warn', title: "That window can't be reshaped.",
          body: 'Some apps fix the size of their windows.', dismissible: true });
      } else {
        this.banners.hide('fit');
      }
    } else if (m.t === 'update') {
      this._updateStarted(m);
    } else if (m.t === 'error') {
      const e = errorMessage(m.code, m.message);
      this.banners.show('error', { kind: 'bad', icon: 'warn', title: e.title + '.', body: e.body });
    }
  }

  // A newer Perch for this Mac ('ready' says: {version, restart}). With automatic updates off (the default) the Mac
  // otherwise stays on the version it was installed with until someone is at it. Two taps: the session ends while
  // Perch updates.
  _offerUpdate(u, sure = false) {
    if (this.guest || !u || typeof u.version !== 'string' || !/^[0-9][0-9A-Za-z.+-]{0,30}$/.test(u.version)) return;
    if (sure) {
      this.banners.show('update', { kind: 'info', icon: 'refresh',
        title: u.restart ? 'Restart Perch now?' : 'Update Perch now?',
        body: u.restart ? 'This session ends for a few seconds while Perch restarts.' : 'This session ends while Perch updates, about a minute.',
        action: { label: u.restart ? 'Restart' : 'Update now', onClick: () => this._askUpdate(u) }, dismissible: true, ms: 15000 });
      return;
    }
    // Offered once on this device for each version, not at every sign-in: someone who stays on the version they
    // have (or updates at the Mac) was shown it over the picture every session.
    const seen = `${u.version}${u.restart ? ' restart' : ''}`;
    if (this.prefs.get('updateNoted') === seen) return;
    this.prefs.set('updateNoted', seen);
    this.banners.show('update', { kind: 'info', icon: 'refresh',
      title: u.restart ? `Perch ${u.version} is installed on your Mac.` : `Perch ${u.version} is out.`,
      body: u.restart ? 'Restart Perch to finish updating.' : 'Your Mac has an older one. Update it from here.',
      action: { label: u.restart ? 'Restart Perch' : 'Update', onClick: () => this._offerUpdate(u, true) }, dismissible: true, ms: 12000 });
  }

  _askUpdate(u) {
    if (this.over) return;
    // (Known now: Perch may quit before its answer gets here.)
    this.updating = { version: u.version, restart: !!u.restart };
    this.session.send({ t: 'update' });
    this.banners.show('update', { kind: 'info', icon: 'refresh', title: 'Starting the update…' });
  }

  // The Mac's answer to 'update'. Started: the session ends soon (Perch quits), and the ended screen says why.
  _updateStarted(m) {
    if (m.ok === true) {
      this.updating = { version: typeof m.version === 'string' ? m.version.slice(0, 32) : '', restart: m.restart === true };
      this.banners.show('update', { kind: 'info', icon: 'refresh',
        title: this.updating.restart ? 'Perch is restarting…' : 'Perch is updating…',
        body: this.updating.restart ? 'Reconnect in a few seconds.' : 'Reconnect in about a minute.' });
    } else {
      this.updating = null;
      this.banners.show('update', { kind: 'bad', icon: 'warn', title: "Perch couldn't update.",
        body: typeof m.message === 'string' ? m.message.slice(0, 200) : '', dismissible: true });
    }
  }

  _applyStatus(st) {
    Object.assign(this.status, st);
    if ('locked' in st) {
      if (st.locked) {
        this.banners.show('locked', { kind: 'info', icon: 'lock', title: 'Your Mac is locked.',
          body: "You can try typing its password here; if that doesn't work, unlock it at the Mac." });
        if (this.touchFirst && this.inputAllowed !== false && document.activeElement !== this.$('softkbd')) {
          this._inviteKeyboard('Tap to type the password', { stay: true });
        }
      } else {
        this.banners.hide('locked');
        if (this.wasLocked) this._inviteKeyboard(null);
      }
      this.wasLocked = !!st.locked;
    }
    if ('input' in st) {
      this.inputAllowed = !this.guest && st.input !== false;
      this.root.classList.toggle('view-only', !this.inputAllowed);
      this._syncKeyboardButton();
      if (this.guest) {
        if (!this.guestNoted) {
          this.guestNoted = true;
          this.banners.show('guest', { kind: 'info', icon: 'eye', title: "You're watching as a guest.",
            body: "You can see and hear this Mac, but you can't control it.", dismissible: true });
        }
      } else if (!this.inputAllowed) {
        this.banners.show('viewonly', { kind: 'warn', icon: 'eye', title: 'View only.',
          body: "Your Mac hasn't let Perch control it yet. On the Mac, open System Settings › Privacy & Security › " +
            'Accessibility and turn on Perch.' });
      } else {
        this.banners.hide('viewonly');
      }
    }
    if ('link' in st) {
      // Once a session: on Wi-Fi that comes and goes the note came back each time the link did, over the picture.
      if (st.link === 'slow' && !this.slowNoted) {
        this.slowNoted = true;
        const smooth = this.$('tbQuality').value === 'smooth';
        this.banners.show('slow', { kind: 'warn', icon: 'warn', title: 'The connection is slow.',
          body: smooth ? 'The picture may lag or look blurry.' : 'The picture may lag. Smooth keeps it moving by sending a smaller picture.',
          action: smooth ? undefined : { label: 'Use Smooth', onClick: () => this._setQuality('smooth') },
          dismissible: true });
      } else if (st.link !== 'slow') {
        this.banners.hide('slow');
      }
    }
    if (st.width > 0 && st.height > 0) { this.display.width = st.width; this.display.height = st.height; }
    if (Array.isArray(st.displays)) this._setDisplays(st.displays, st.display);
    if (st.levels && typeof st.levels === 'object') this._showLevels(st.levels);
    if (st.hide && typeof st.hide === 'object') this._showHidden(st.hide);
    // Which window is being shown, if any. Just after choosing one here the Mac's older notes still say otherwise.
    if ('window' in st && performance.now() >= (this.windowChosenAt ?? -Infinity) + 1500) this._showWindow(st.window ?? null);
  }

  // --- clipboard text ---

  // Paste this device's clipboard on the Mac: straight away where the browser lets the page read it, otherwise
  // through a box to paste into (iPhones without a prompt, Firefox, a refusal).
  async _pasteToMac() {
    this._toggleMenu(false);
    // Pictures too, where the browser lets the page read them.
    if (this.clipImg && navigator.clipboard?.read) {
      try {
        let file = null, t = '';
        for (const item of await navigator.clipboard.read()) {
          const type = item.types.find(x => x.startsWith('image/'));
          if (type && !file) file = await item.getType(type);
          if (!t && item.types.includes('text/plain')) t = await (await item.getType('text/plain')).text();
        }
        if (file || t) return this._pasteHere(t, file);
      } catch { /* refused or not offered: text only, below */ }
    }
    let text = null;
    try { text = await navigator.clipboard.readText(); } catch { text = null; }
    if (typeof text === 'string' && text.length > 0 && text.length <= MAX_CLIP) return this._sendClip(text, true);
    this._openClip('send', typeof text === 'string' && text.length > MAX_CLIP ? 'That text is too long to send in one go.' : '');
  }

  _sendClip(text, paste) {
    if (!text) { this._clipStatus('There\u2019s no text to send.'); return; }
    if (text.length > MAX_CLIP) { this._clipStatus('That text is too long to send in one go.'); return; }
    this.clipPasting = paste;
    this.session.send({ t: 'clip-set', text, paste });
  }

  _clipSetDone(ok) {
    if (this.clipPasting === 'key') {
      // From ⌘V or Paste on the Mac: now the Mac pastes it.
      this.clipPasting = null;
      if (ok) {
        this.keys.pasteKey();
        this._clipNote('Pasted from this device.', 'paste', 1500);
      } else {
        this.keys.pasteOver();
        this._clipNote('Your Mac didn\u2019t take that.', 'paste');
      }
      return;
    }
    if (!ok) {
      if (this.$('clipSheet').hidden) this._openClip('send', '');
      this._clipStatus('Your Mac didn\u2019t take that text.');
      return;
    }
    this._closeClip();
    this.banners.show('clip', { kind: 'info', icon: this.clipPasting ? 'paste' : 'copy',
      title: this.clipPasting ? 'Pasted on your Mac.' : 'On your Mac\u2019s clipboard.', dismissible: true });
    clearTimeout(this.clipNoteTimer);
    this.clipNoteTimer = setTimeout(() => this.banners.hide('clip'), 3000);
  }

  // --- the clipboard without the box: ⌘V pastes this device's clipboard, and copies on the Mac come here ---

  // ⌘V on the picture. False: the Mac pastes its own clipboard, as it is (formatting, files). True: wait for the
  // browser's paste event with this device's clipboard (and if none comes, the Mac pastes its own).
  // With the clipboard shared, the newest copy wins: a copy on the Mac since this device's clipboard last could have
  // changed is pasted as the Mac has it. Not shared: two clipboards, and ⌘V on the Mac is always the Mac's.
  _pasteKey() {
    if (!this.clipImg || this.guest || !this.prefs.get('clipSync')) return false;
    if (this.macCopyAt > this.localCopyAt) return false;
    clearTimeout(this.pasteTimer);
    this.pasteWaiting = true;
    this.pasteTimer = setTimeout(() => {
      if (!this.pasteWaiting) return;
      this.pasteWaiting = false;
      this.keys.pasteKey();
    }, PASTE_WAIT_MS);
    return true;
  }

  _onPaste(e) {
    if (!this.pasteWaiting) return; // a paste into one of our own text boxes stays there
    this.pasteWaiting = false;
    clearTimeout(this.pasteTimer);
    e.preventDefault();
    e.stopPropagation();
    const dt = e.clipboardData;
    let file = null;
    for (const item of dt?.items ?? []) {
      if (item.kind === 'file' && item.type.startsWith('image/')) { file = item.getAsFile(); break; }
    }
    const text = dt?.getData('text/plain') ?? '';
    // Still just the Mac's last copy (it came here, and nothing new was copied since): the Mac pastes the original.
    if (!file && text && text === this.macCopyText) { this.keys.pasteKey(); return; }
    this._pasteHere(text, file);
  }

  // Puts text and/or a picture on the Mac's clipboard, then presses ⌘V there. Nothing here: the Mac pastes its own.
  async _pasteHere(text, file) {
    if (text && text.length > MAX_CLIP) text = '';
    if (file && file.size > MAX_CLIP_IMAGE) {
      this._clipNote('That picture is too big to send (20 MB at most).', 'paste');
      file = null;
      if (!text) return this.keys.pasteOver();
    }
    if (!text && !file) { this.keys.pasteKey(); return; }
    const turn = this.pasteTurn = (this.pasteTurn ?? 0) + 1; // (the newest one counts)
    this.clipUp?.stop();
    this.clipUp = null;
    const msg = { t: 'clip-set', paste: false };
    if (text) msg.text = text;
    if (file) {
      if (file.size > 1024 * 1024) this._clipNote('Sending the picture\u2026', 'paste', 0);
      let b64;
      try { b64 = await blobToBase64(file); } catch { if (turn !== this.pasteTurn) return; this._clipNote('Couldn\u2019t read that picture.', 'paste'); return this.keys.pasteOver(); }
      if (this.gone || turn !== this.pasteTurn) return;
      const up = this.clipUp = new ClipUp({ send: m => this.session.send(m), path: () => (this.session.path ? this.session.path() : 0), over: () => this.gone,
        direct: !!this.session.via && this.session.via !== 'relay' });
      const got = await up.run(b64, id => {
        this.clipPasting = 'key';
        this.clipSentImage = true;
        return { ...msg, img: { id, mime: file.type || 'image/png' } };
      });
      if (this.clipUp !== up) return;
      this.clipUp = null;
      if (!got && !this.gone) { this.clipPasting = null; this._clipNote('The picture didn\u2019t get there. Try again.', 'paste'); this.keys.pasteOver(); }
      return;
    }
    this.clipPasting = 'key';
    this.clipSentImage = false;
    this.session.send(msg);
  }

  _clipPartIn(m) {
    if (typeof m.id !== 'string' || !Number.isInteger(m.i) || !Number.isInteger(m.n) || typeof m.data !== 'string') return;
    if (m.i === 0) this.clipIn = { id: m.id, n: m.n, parts: [] };
    const c = this.clipIn;
    if (!c || c.id !== m.id || c.parts.length !== m.i) { this.clipIn = null; return; }
    c.parts.push(m.data);
  }

  // The picture a {t:'clip'} names, put back together, or null.
  _clipImageOf(m) {
    const c = this.clipIn;
    this.clipIn = null;
    if (!m.img || !c || c.id !== m.img.id || c.parts.length !== c.n) return null;
    try {
      const bin = atob(c.parts.join(''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: 'image/png' });
    } catch { return null; }
  }

  // Just copied on the Mac: onto this device's clipboard too.
  _mirrorClip(m) {
    const img = this._clipImageOf(m);
    const text = m.ok && typeof m.text === 'string' ? m.text : '';
    if (!img && !text) return;
    this.macCopyAt = performance.now();
    this.macCopyText = text || null;
    const write = async () => {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const items = {};
        if (img) items['image/png'] = img;
        if (text) items['text/plain'] = new Blob([text], { type: 'text/plain' });
        try { return await navigator.clipboard.write([new ClipboardItem(items)]); } catch (err) { if (!text || !img) throw err; }
      }
      if (!text) throw new Error('no picture clipboard here');
      await navigator.clipboard.writeText(text);
    };
    const note = img ? 'Picture copied from your Mac.' : 'Copied from your Mac.';
    this.pendingMirror = null;
    write().then(() => this._clipNote(note, 'copy', 1500), () => {
      // This browser wouldn't write it now. The next click on the page tries again; this button does it for sure
      // (or shows the text to copy by hand).
      this.pendingMirror = { write, note };
      this.banners.show('clip', { kind: 'info', icon: 'copy', title: 'Copied on your Mac.',
        body: 'This browser didn\u2019t put it on this device\u2019s clipboard yet.', dismissible: true, ms: 10000,
        action: { label: 'Copy it here', onClick: () => { this.pendingMirror = null; this.banners.hide('clip'); this._copyFromMac(); } } });
      clearTimeout(this.clipNoteTimer);
    });
  }

  _retryMirror() {
    const p = this.pendingMirror;
    if (!p) return;
    this.pendingMirror = null;
    p.write().then(() => this._clipNote(p.note, 'copy', 1500), () => {});
  }

  _clipNote(title, icon, ms = 3000) {
    this.banners.show('clip', { kind: 'info', icon, title, dismissible: true });
    clearTimeout(this.clipNoteTimer);
    if (ms) this.clipNoteTimer = setTimeout(() => this.banners.hide('clip'), ms);
  }

  // Copy the Mac's clipboard to this device. Browsers only let a page write the clipboard during a click, and the
  // Mac's answer comes a moment later, so the write is started now with the text still on its way (ClipboardItem
  // takes a promise); where that isn't possible the text is shown, selected, to copy by hand.
  _copyFromMac() {
    this._toggleMenu(false);
    const answer = new Promise(resolve => {
      this.clipWaiter = resolve;
      setTimeout(() => resolve({ ok: false, timeout: true }), 5000);
    });
    this.session.send({ t: 'clip-get' });
    // An empty Mac clipboard leaves this device's clipboard as it is.
    const text = answer.then(m => (m.ok && typeof m.text === 'string' && m.text ? m.text : Promise.reject(new Error('no text'))));
    const done = n => {
      this.banners.show('clip', { kind: 'info', icon: 'copy', title: n ? 'Copied from your Mac.' : 'Your Mac\u2019s clipboard has no text.', dismissible: true });
      clearTimeout(this.clipNoteTimer);
      this.clipNoteTimer = setTimeout(() => this.banners.hide('clip'), 3000);
    };
    const byHand = async () => {
      let t = '';
      try { t = await text; } catch { /* none */ }
      if (!t) return done(0);
      this._openClip('show', '', t);
    };
    let writing;
    try {
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) throw new Error('no ClipboardItem');
      writing = navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(t => new Blob([t], { type: 'text/plain' })) })]);
    } catch {
      writing = text.then(t => navigator.clipboard.writeText(t));
    }
    // A browser that neither writes nor refuses within a few seconds gets the text shown instead.
    const stuck = new Promise((_, reject) => setTimeout(() => reject(new Error('stuck')), 6000));
    Promise.race([writing, stuck]).then(async () => done((await text).length), () => byHand());
  }

  // The box for clipboard text: 'send' (to the Mac) or 'show' (the Mac's text, to copy by hand).
  _openClip(mode, error, text = '') {
    const $ = this.$;
    const show = mode === 'show';
    $('clipTitle').textContent = show ? 'Your Mac\u2019s clipboard' : 'Send text to your Mac';
    $('clipHelp').textContent = show ? 'This browser can\u2019t copy it by itself. It\u2019s selected: copy it from here.'
      : 'Paste or type it here.';
    $('clipText').value = text;
    $('clipText').readOnly = show;
    $('clipGo').hidden = $('clipOnly').hidden = show;
    $('clipClose').textContent = show ? 'Done' : 'Cancel';
    this._clipStatus(error);
    $('clipSheet').hidden = false;
    $('clipText').focus({ preventScroll: true });
    if (show) $('clipText').select();
  }

  _clipStatus(text) {
    const el = this.$('clipStatus');
    el.textContent = text || '';
    el.hidden = !text;
  }

  _closeClip() {
    this.$('clipSheet').hidden = true;
    this.$('clipText').value = '';
    this.surface.focus({ preventScroll: true });
  }

  // --- the microphone: what you say here is played on the Mac ---

  async _toggleMic() {
    if (this.micOn) {
      this._micOff();
      this.session.send({ t: 'mic', on: false });
      return;
    }
    if (this.micBusy) return;
    this.micBusy = true;
    this._toggleMenu(false);
    try {
      await this.session.startMic();
    } catch (e) {
      const refused = e?.name === 'NotAllowedError' || e?.name === 'SecurityError';
      this.banners.show('mic', { kind: 'warn', icon: 'warn',
        title: refused ? "The microphone isn't allowed here." : "Couldn't start the microphone.",
        body: refused ? "Allow the microphone for this site in your browser's settings, then try again."
          : 'Check that this device has a microphone and nothing else is using it.', dismissible: true });
      return;
    } finally {
      this.micBusy = false;
    }
    if (this.over) { this.session.stopMic?.(); return; }
    this.micOn = true;
    this.session.send({ t: 'mic', on: true });
    this.$('optMic').setAttribute('aria-pressed', 'true');
    this.$('optMic').lastChild.textContent = 'Stop talking through your Mac';
    this.banners.show('mic', { kind: 'info', icon: 'mic', title: 'Your microphone is on.',
      body: 'Your Mac is playing what you say.', action: { label: 'Turn off', onClick: () => this._toggleMic() } });
  }

  // Off on this side (the Mac is told separately, when it doesn't already know).
  _micOff() {
    if (!this.micOn) return;
    this.micOn = false;
    this.session.stopMic?.();
    this.$('optMic').setAttribute('aria-pressed', 'false');
    this.$('optMic').lastChild.textContent = 'Talk through your Mac';
    this.banners.hide('mic');
  }

  // --- one window ---

  // The windows on the Mac right now, asked for each time the menu opens.
  _setWindows(list) {
    const sel = this.$('optWindow');
    const whole = document.createElement('option');
    whole.value = '';
    whole.textContent = 'The whole screen';
    sel.replaceChildren(whole, ...list.filter(w => Number.isInteger(w?.id)).map(w => {
      const o = document.createElement('option');
      o.value = String(w.id);
      const app = String(w.app ?? '').trim(), title = String(w.title ?? '').trim();
      o.textContent = (title && title !== app ? `${app || 'Window'}: ${title}` : app || 'Window').slice(0, 60);
      return o;
    }));
    // The one being shown may have gone from the list (it was closed); the Mac says so in its next note.
    sel.value = this.windowId != null && [...sel.options].some(o => o.value === String(this.windowId)) ? String(this.windowId) : '';
  }

  _showWindow(id) {
    if (id === (this.windowId ?? null)) return;
    this.windowId = id;
    const sel = this.$('optWindow');
    if (id != null && ![...sel.options].some(o => o.value === String(id))) {
      const o = document.createElement('option');
      o.value = String(id);
      o.textContent = 'One window';
      sel.append(o);
    }
    sel.value = id == null ? '' : String(id);
    this.$('optFit').hidden = id == null;
    this.setView(IDENTITY);
  }

  _chooseWindow(value) {
    const id = value === '' ? null : Number(value);
    if (id !== null && !Number.isInteger(id)) return;
    this.windowChosenAt = performance.now();
    this._showWindow(id);
    this.session.send({ t: 'window', id });
  }

  // Reshape the window on the Mac to this screen's shape, so it fills the screen here.
  _fitWindow() {
    const box = this.surface.getBoundingClientRect();
    if (this.windowId == null || !(box.width > 0 && box.height > 0)) return;
    this.session.send({ t: 'fit', w: Math.round(box.width), h: Math.round(box.height) });
    this._toggleMenu(false);
  }

  // --- regular checks ---

  _ping() {
    this.session.send({ t: 'ping', n: ++this.pingN, ts: Math.round(performance.now() * 10) / 10 });
  }

  // Back after a while away (away.js): is the connection still there? No pong in PROBE_MS and it is lost now, not
  // once the browser gives up on it.
  _probe() {
    if (this.over) return;
    this._ping();
    this.probeN = this.pingN;
    clearTimeout(this.probeTimer);
    const n = this.probeN, since = performance.now(), waiting = () => !this.over && this.probeN === n;
    // (What came in the last second, not since the return: what was still waiting here from before proves nothing.)
    const look = async before => {
      if (!waiting()) return;
      const now = await this._received();
      if (!waiting()) return;
      if (before === null || (now > before && performance.now() - since < PROBE_MOST_MS)) {
        this.probeTimer = setTimeout(() => look(now), 1000);
        return;
      }
      this.log?.('no answer from the connection after coming back to the page: lost');
      this.session.lost?.('no answer');
    };
    this.probeTimer = setTimeout(() => look(null), (this.session.canRenew?.() ? PROBE_RENEW_MS : PROBE_MS) - 1000);
  }

  // Bytes this connection has received so far, picture and sound included.
  async _received() {
    if (this.session.via === 'relay') return this.session.received?.() ?? 0; // (its statistics have no such entries)
    let most = 0;
    try { (await this.session.getStats()).forEach(r => { if (r.type === 'transport' || r.type === 'candidate-pair') most = Math.max(most, r.bytesReceived ?? 0); }); } catch { /* closed */ }
    return most;
  }

  async _checkStall() {
    // Over the relay Worker, RelayMedia does its own asking; a hidden page's timers run too seldom to judge by.
    if (this.session.via === 'relay' || document.hidden) { this.stall.last = null; return; }
    let report;
    try { report = await this.session.getStats(); } catch { return; }
    const c = videoCounts(report);
    if (c && this.stall.check(c.packets, c.frames)) this.session.send({ t: 'keyframe' });
  }

  // Every SEEN_EVERY_MS, what this screen showed, for the Mac's log (stats.js seenReport). Not while the page is
  // hidden: a hidden page shows nothing, and the stretch starts again when it is back.
  _seen(snap) {
    if (document.hidden) { this.seenFrom = null; return; }
    if (!this.seenFrom) {
      this.seenFrom = snap;
      this.frozeAt = [];
      if (this.legs === undefined && !this.guest) {
        this.legs = null;
        this.session.relayLegs?.().then(l => { this.legs = l; }, () => {});
      }
      return;
    }
    if (snap.t - this.seenFrom.t < SEEN_EVERY_MS) return;
    const report = seenReport(this.seenFrom, snap, { pingMs: this.pingMs });
    this.seenFrom = snap;
    // (The first one also says which version of the page this is: a tab left open keeps the one it was loaded with.)
    if (report) { this.session.send({ ...report, ...freezesAgo(this.frozeAt, snap.t), ...this.legs, ...this._soundState(), ...(this.pageSaid ? {} : { page: pageBuild() }) }); this.legs = null; this.frozeAt = []; this.pageSaid = true; }
  }

  // For the report: whether sound over the relay is heard here ('on', 'paused' by the browser until a tap, 'none': no
  // decoder, 'muted' here), how many sound packets were played since the last report, and sndW when the page decodes
  // the sound itself (relaymedia.js: the WebAssembly decoder, for a browser without its own, as on an iPhone). sndG: how
  // often it ran out (a gap), sndC: how many packets were shortened to catch up. sndH: how much is
  // kept waiting (ms, relaymedia.js _learnHold).
  _soundState() {
    const m = this.session.via === 'relay' ? this.session.media : null;
    if (!m) return {};
    if (this.prefs.get('muted')) return { snd: 'muted' };
    if (!m.audio || (!m.audio.decoder && !m.audio.opus)) return { snd: 'none' };
    const played = m.stats?.audio ?? 0, was = this.sndFrom ?? 0;
    this.sndFrom = played;
    const gaps = m.audio.gaps ?? 0, cuts = m.audio.cuts ?? 0, before = this.sndBad ?? { gaps: 0, cuts: 0 };
    this.sndBad = { gaps, cuts };
    return { snd: m.soundPaused ? 'paused' : 'on', sndN: Math.max(0, played - was), ...(m.audio.opus ? { sndW: true } : {}),
      ...(m.audio.hold ? { sndH: Math.round(m.audio.hold * 1000) } : {}),
      ...(gaps > before.gaps ? { sndG: gaps - before.gaps } : {}), ...(cuts > before.cuts ? { sndC: cuts - before.cuts } : {}) };
  }

  async _stats() {
    let report;
    try { report = await this.session.getStats(); } catch { return; }
    const snap = readStats(report);
    if (snap.video) {
      this.summary = summarize(this.lastSnap, snap);
      this.frozeAt = noteFreeze(this.frozeAt ?? [], this.lastSnap, snap);
      this.lastSnap = snap;
      this._seen(snap);
    }
    const sum = this.summary || summarize(null, snap);
    const q = linkQuality({ rttMs: this.pingMs ?? sum.rttMs, lossPct: sum.lossPct, macSaysSlow: this.status.link === 'slow' });
    const dot = this.$('dot');
    dot.className = `dot ${q}`;
    dot.setAttribute('aria-label', QUALITY_WORDS[q]);
    dot.title = QUALITY_WORDS[q];
    this._showLink(q);
    const panel = this.$('stats');
    if (panel.hidden) return;
    const route = this.session.via === 'relay' ? 'worker' : selectedRoute(report);
    const lines = statsLines(sum, { pingMs: this.pingMs, decoder: snap.video?.decoder, route });
    if (this.status.fps != null || this.status.kbps != null) {
      lines.push(['Mac sends', `${this.status.fps ?? '–'} fps, ${this.status.kbps ?? '–'} kbit/s`]);
    }
    const dl = document.createElement('dl');
    for (const [k, v] of lines) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    panel.replaceChildren(dl);
  }

  // --- sound ---

  async _play() {
    const v = this.video;
    const hasAudio = this.ready.audio !== false && (v.srcObject?.getAudioTracks?.().length ?? 0) > 0;
    v.muted = !hasAudio || this.prefs.get('muted') || !!this.soundStopped;
    try { v.volume = this.prefs.get('volume'); } catch {}
    try {
      await v.play();
      if (!v.muted) this.$('soundPrompt').hidden = true;
    } catch (e) {
      if (e.name !== 'NotAllowedError') return;
      // The browser wants a tap before it plays sound: play silently now, and offer the tap.
      v.muted = true;
      try { await v.play(); } catch {}
      if (hasAudio && !this.prefs.get('muted')) this.$('soundPrompt').hidden = false;
    }
    // Over the Worker relay the picture plays but the sound waits for a tap (the browser paused its audio context):
    // say so, the same way. Any tap or key starts it; the prompt goes once it has.
    if (hasAudio && !this.prefs.get('muted') && this.session.media?.soundPaused) {
      this.$('soundPrompt').hidden = false;
      const check = () => {
        if (this.session.media?.soundPaused) return;
        if (!this.video.muted) this.$('soundPrompt').hidden = true;
        clearInterval(this.soundCheck);
      };
      clearInterval(this.soundCheck);
      this.soundCheck = setInterval(check, 500);
      this.timers.push(this.soundCheck);
    }
    // Sound switched off (the setting is kept from one visit to the next, and a shortcut ring can switch it): say so
    // for a moment at the start, with the same button to turn it back on. Without this, sound stayed off for good
    // without a word: every report from a phone said "sound muted in the viewer" while it seemed broken.
    if (hasAudio && this.prefs.get('muted') && !this.mutedShown) {
      this.mutedShown = true;
      this.$('soundPrompt').hidden = false;
      this.timers.push(setTimeout(() => { if (this.prefs.get('muted')) this.$('soundPrompt').hidden = true; }, MUTED_HINT_MS));
    }
    this._soundUi();
  }

  _playSoon(ms) {
    clearTimeout(this.playTimer);
    this.playTimer = setTimeout(() => { this._playAgain(); this.cameBack = false; }, ms);
  }

  // Back from another app: as it was. Stopped while the person was looking: without sound, and the tap for it is offered
  // (out of a phone's speaker because the earphones came out, nobody wants it), until they ask for it.
  _playAgain() {
    const v = this.video;
    if (this.over || !v.srcObject || !v.paused || document.visibilityState === 'hidden') return;
    if (!this.cameBack && !v.muted) {
      this.soundStopped = true;
      this.soundBlocked();
    }
    this._play();
  }

  soundBlocked() {
    this.video.muted = true;
    this.$('soundPrompt').hidden = false;
    this._soundUi();
  }

  _soundUi() {
    const v = this.video;
    const has = this.ready.audio !== false;
    const b = this.$('tbSound');
    b.hidden = !has;
    this.$('tbVolumeWrap').hidden = !has || this.touchFirst;
    setIcon(b, v.muted ? 'muted' : 'sound');
    b.setAttribute('aria-label', v.muted ? 'Turn sound on' : 'Mute');
    b.title = v.muted ? 'Sound is off' : 'Sound is on';
    this.$('tbVolume').value = String(v.volume ?? 1);
  }

  _setMuted(muted) {
    const v = this.video;
    v.muted = muted;
    this.soundStopped = false;
    this.prefs.set('muted', muted);
    if (!muted) v.play().catch(() => {});
    // Over the Worker relay the sound comes from an audio context the browser may have paused: this tap starts it.
    if (!muted) this.session.media?.resume?.();
    this.$('soundPrompt').hidden = true;
    this._soundUi();
  }

  // --- toolbar ---

  _wireToolbar() {
    const $ = this.$;
    $('tbName').textContent = this.ready.name || this.hi.name || 'your Mac';
    const on = (id, type, fn) => this._on($(id), type, fn);

    on('tbQuality', 'change', e => this._setQuality(e.target.value));

    // A guest only watches: nothing here that would change the Mac or what it sends.
    for (const id of ['tbKeys', 'tbMore', 'tbSearch']) $(id).hidden = this.guest;
    $('tbQuality').closest('label').hidden = this.guest;

    // Which display: a button for each (shaped like it), a map of how they're arranged, and the edge flip.
    this.edgeFlip = new EdgeFlip((edge, along) => (this.guest ? null : neighbour(this.displays ?? [], this._shownDisplay(), edge, along)));
    this._setDisplays(Array.isArray(this.ready.displays) ? this.ready.displays : [], this.display.id);
    on('tbDisplayMap', 'click', () => this._toggleDisplayMap());
    this._on($('displayMap'), 'keydown', e => { if (e.key === 'Escape') { e.preventDefault(); this._toggleDisplayMap(false); $('tbDisplayMap').focus(); } });
    this._on(document, 'pointerdown', e => {
      if (!$('displayMap').hidden && !e.target.closest?.('#displayMap, #tbDisplayMap')) this._toggleDisplayMap(false);
    }, true);

    // On a phone the toolbar can't hold everything, so the two pickers live in the More menu there.
    // So do they when the bar stands up on the left or right.
    const narrow = window.matchMedia('(max-width: 640px)');
    this._placePickers = () => {
      const pickers = [$('tbQuality').closest('label'), $('tbDisplayWrap')];
      const menu = (narrow.matches || this.root.classList.contains('tb-vertical') || this.phone) && !this.guest;
      // In Settings they go first, under Picture.
      if (menu && pickers[0].parentElement !== $('moreMenu')) $('headPicture').after(...pickers);
      else if (!menu && pickers[0].parentElement !== $('toolbar')) $('tbKeyboard').before(...pickers);
    };
    this._placePickers();
    this._on(narrow, 'change', () => this._placeToolbar());

    $('tbKeyboard').hidden = !this.touchFirst;
    // pointerdown keeps the phone keyboard's focus while the button is pressed, so the button can toggle it.
    on('tbKeyboard', 'pointerdown', e => e.preventDefault());
    on('tbKeyboard', 'click', () => {
      if (this.keys.softKeyboardOpen) this.keys.hideSoftKeyboard(); else this.keys.showSoftKeyboard();
    });
    on('tbKeys', 'click', () => {
      const bar = $('keysBar');
      bar.hidden = !bar.hidden;
      $('tbKeys').setAttribute('aria-pressed', String(!bar.hidden));
      if (bar.hidden) this._closeKeysEditor();
    });

    on('tbSound', 'click', () => this._setMuted(!this.video.muted));
    on('tbVolume', 'input', e => {
      const vol = Number(e.target.value);
      try { this.video.volume = vol; } catch {}
      this.prefs.set('volume', vol);
      if (vol > 0 && this.video.muted) this._setMuted(false);
    });
    on('soundPrompt', 'click', () => this._setMuted(false));

    const canFull = document.fullscreenEnabled || document.webkitFullscreenEnabled;
    $('tbFull').hidden = !canFull;
    on('tbFull', 'click', () => this._toggleFullscreen());

    // Capture the mouse, as games do: this computer's pointer disappears and the mouse moves only the Mac's.
    const canCapture = this.canCapture = !this.touchFirst && !this.guest && 'requestPointerLock' in this.surface;
    $('tbCapture').hidden = !canCapture;
    $('captureClickWrap').hidden = !canCapture;
    $('escToMacWrap').hidden = !canCapture;
    $('mouseSpeedWrap').hidden = !canCapture;
    // The speed sliders: the value as "1.25×" beside each.
    const slider = (id, outId, pref) => {
      const el = $(id), show = () => { $(outId).textContent = `${Number(el.value).toFixed(2).replace(/0$/, '')}×`; };
      el.value = String(this.prefs.get(pref));
      show();
      on(id, 'input', () => { this.prefs.set(pref, Number(el.value)); show(); });
    };
    slider('optMouseSpeed', 'mouseSpeedValue', 'mouseSpeed');
    slider('optScrollSpeed', 'scrollSpeedValue', 'scrollSpeed');
    $('scrollSpeedWrap').hidden = this.guest || !this.inputAllowed;
    $('optAutoReconnect').checked = !!this.prefs.get('autoReconnect');
    on('optAutoReconnect', 'change', e => this.prefs.set('autoReconnect', e.target.checked));
    const autoBox = $('optCaptureClick');
    autoBox.checked = !!this.prefs.get('captureOnClick');
    on('optCaptureClick', 'change', e => this.prefs.set('captureOnClick', e.target.checked));
    $('optEscToMac').checked = !!this.prefs.get('escToMac');
    on('optEscToMac', 'change', e => this.prefs.set('escToMac', e.target.checked));
    on('tbCapture', 'click', () => (this.pointer?.locked ? this._letGoOfMouse() : this._capture()));
    this._on(document, 'pointerlockchange', () => {
      const locked = document.pointerLockElement === this.surface;
      $('tbCapture').setAttribute('aria-pressed', String(locked));
      $('tbCapture').setAttribute('aria-label', locked ? 'Let go of the mouse' : 'Capture the mouse');
      this.root.classList.toggle('captured', locked);
      if (locked) {
        this.letGo = false;
        this._hideToolbar(true);
        // Said once a session: capturing again after every Esc would bring it back each time.
        if (this.captureNoted) return;
        this.captureNoted = true;
        this.banners.show('capture', { kind: 'info', icon: 'pointer', title: 'The mouse is captured.', body: this._captureHint(),
          dismissible: true, ms: this.keysLocked ? 5000 : 4000 });
        return;
      }
      this.banners.hide('capture');
      if (this.letGo) this.letGo = false; // Perch let go itself (the toolbar's button, the end of the session)
      else this._lostCapture();
    });
    this._on(document, 'pointerlockerror', () => {
      this.banners.show('capture', { kind: 'warn', icon: 'warn', title: "This browser didn't let Perch capture the mouse.",
        body: 'Click the Mac\u2019s screen first, then try again.', dismissible: true });
    });

    on('tbStats', 'click', () => {
      const panel = $('stats');
      panel.hidden = !panel.hidden;
      this.prefs.set('stats', !panel.hidden);
      $('tbStats').setAttribute('aria-pressed', String(!panel.hidden));
      if (!panel.hidden) this._stats();
    });

    on('tbMore', 'click', () => this._toggleMenu());
    this._wirePanel();
    // "Ctrl acts as ⌘" (in Remap keys, with the rest of what this keyboard's keys are on the Mac).
    $('swapWrap').hidden = $('swapHelp').hidden = this.apple;
    $('optSwap').checked = !!this.prefs.get('swapCtrlCmd');
    on('optSwap', 'change', e => {
      this.keys.releaseAll();
      this.prefs.set('swapCtrlCmd', e.target.checked);
      this._renderRemap();
    });
    on('optZoom', 'click', () => { this.setView(IDENTITY); this._toggleMenu(false); });
    // Force Quit: the Mac's own Force Quit window (⌘⌥Esc), to pick the app that has stopped responding.
    $('optForceQuit').hidden = this.guest;
    on('optForceQuit', 'click', () => {
      this._toggleMenu(false);
      if (!this.inputAllowed) return;
      this.keys._press(findShortcut('forceQuit', this.customKeys));
      this.surface.focus({ preventScroll: true });
    });
    // Touchpad mode, on phones and tablets.
    $('touchpadWrap').hidden = $('touchpadHelp').hidden = !this.touchFirst || this.guest;
    $('optTouchpad').checked = this._touchpad();
    on('optTouchpad', 'change', e => {
      this.prefs.set('touchpad', e.target.checked);
      this.root.classList.toggle('touchpad', e.target.checked);
      this._reportView();
    });
    this.root.classList.toggle('touchpad', this._touchpad());

    // Clipboard text both ways, on Macs that offer it.
    const canClip = !this.guest && !!this.session.caps?.includes('clipboard');
    $('optPaste').hidden = $('optCopy').hidden = !canClip;
    // Pictures, ⌘V without the box, and copies on the Mac coming here by themselves, on Macs that offer them.
    this.clipImg = canClip && !!this.session.caps?.includes('clipimg');
    $('clipSyncWrap').hidden = !this.clipImg;
    $('optClipSync').checked = !!this.prefs.get('clipSync');
    if (this.clipImg && this.prefs.get('clipSync')) this.session.send({ t: 'clip-sync', on: true });
    // Shared: one clipboard, nothing to carry across by hand (copying here happens by itself). Not shared: two, and
    // the buttons carry things across.
    const clipMode = () => {
      const shared = this.clipImg && !!this.prefs.get('clipSync');
      $('optCopy').hidden = !canClip || shared;
      $('clipModeHelp').hidden = !this.clipImg;
      $('clipModeHelp').textContent = shared
        ? 'One clipboard: copy on either side, and pasting gives whatever you copied last.'
        : 'Two clipboards: pasting on the Mac gives the Mac\u2019s own. Use the buttons below to carry things across.';
    };
    clipMode();
    on('optClipSync', 'change', e => {
      this.prefs.set('clipSync', e.target.checked);
      this.session.send({ t: 'clip-sync', on: e.target.checked });
      if (!e.target.checked) this.macCopyAt = -Infinity; // nothing more comes from the Mac
      clipMode();
    });
    on('optPaste', 'click', () => this._pasteToMac());
    on('optCopy', 'click', () => this._copyFromMac());
    on('clipGo', 'click', () => this._sendClip($('clipText').value, true));
    on('clipOnly', 'click', () => this._sendClip($('clipText').value, false));
    on('clipClose', 'click', () => this._closeClip());
    this._on($('clipSheet'), 'keydown', e => { if (e.key === 'Escape') { e.preventDefault(); this._closeClip(); } });

    // Sound levels, set on the Mac: what is sent here (0–150%) and its own speakers (0–100%, 0 = silent). Sent while
    // a slider moves (at most a few times a second) and once more when it's let go; the Mac's status echoes them back.
    this._showLevels(this.ready.levels);
    this._showHidden(this.ready.hide);
    on('tbBlack', 'click', () => this._setHidden(!this.hidden?.on));
    on('optBlack', 'change', e => this._setHidden(e.target.checked));
    const sendLevels = (final) => {
      const now = performance.now();
      if (!final && now - (this.levelsSentAt ?? 0) < 150) return;
      this.levelsSentAt = now;
      this.session.send({ t: 'levels', stream: Number($('optStream').value) / 100, speakers: Number($('optSpeakers').value) / 100 });
    };
    for (const id of ['optStream', 'optSpeakers']) {
      on(id, 'input', () => { this._levelText(); sendLevels(false); });
      on(id, 'change', () => { this.levelsDragged = performance.now(); sendLevels(true); });
    }

    // Talking through the Mac, where the Mac, the browser and the connection all can.
    this.micOn = false;
    $('optMic').hidden = this.guest || !this.session.canMic;
    on('optMic', 'click', () => this._toggleMic());
    this.session.onmicended = () => {
      if (!this.micOn) return;
      this._micOff();
      this.session.send({ t: 'mic', on: false });
    };
    // One window at a time, on Macs that offer it.
    const canWindow = !this.guest && !!this.session.caps?.includes('window');
    $('windowWrap').hidden = !canWindow;
    $('optFit').hidden = true;
    this.windowId = null;
    this._setWindows([]);
    on('optWindow', 'change', e => this._chooseWindow(e.target.value));
    on('optFit', 'click', () => this._fitWindow());
    on('optKeyframe', 'click', () => { this.session.send({ t: 'keyframe' }); this._toggleMenu(false); });
    on('tbBye', 'click', () => this.onLeave());

    on('handle', 'click', () => this._showToolbar());
    const tb = $('toolbar');
    this._on(tb, 'focusin', () => this._showToolbar());
    this._on(tb, 'pointerenter', () => this._showToolbar());
    this._on(tb, 'pointerleave', () => this._showToolbar());
    this._on(tb, 'keydown', e => this._toolbarKey(e));
    this._on($('moreMenu'), 'keydown', e => this._toolbarKey(e));
    // On the whole viewer, not just the picture: at the top in the middle the mouse is over the handle instead.
    this._on(this.root, 'pointermove', e => {
      if (e.pointerType === 'touch' || this.pointer?.locked || !this._autoHide()) return;
      const box = this.root.getBoundingClientRect();
      const near = { top: e.clientY - box.top < EDGE_ZONE_PX, bottom: box.bottom - e.clientY < EDGE_ZONE_PX,
        left: e.clientX - box.left < EDGE_ZONE_PX, right: box.right - e.clientX < EDGE_ZONE_PX };
      if (near[this.prefs.get('tbEdge')]) this._showToolbar();
    });
    this._on(this.surface, 'pointerdown', () => { this._toggleMenu(false); this._closeKeysEditor(); });
  }

  // The sound sliders, from the Mac's own levels (ready, then status). Only the owner's viewer, and only where the Mac
  // knows about them; the speakers slider only where the Mac can keep its speakers quiet.
  _showLevels(levels) {
    const wrap = this.$('levelsWrap');
    const ok = !this.guest && !!levels && this.session.caps?.includes('levels');
    wrap.hidden = !ok;
    if (!ok) return;
    // Just let go of: the Mac's echo of the previous value mustn't pull the slider back.
    const settling = performance.now() - (this.levelsDragged ?? -Infinity) < 600;
    const active = document.activeElement;
    if (typeof levels.stream === 'number' && !settling && active !== this.$('optStream')) this.$('optStream').value = String(Math.round(levels.stream * 100));
    if (typeof levels.speakers === 'number' && !settling && active !== this.$('optSpeakers')) this.$('optSpeakers').value = String(Math.round(levels.speakers * 100));
    this.$('optSpeakers').disabled = levels.speakersAvailable !== true;
    this.$('speakersNote').hidden = levels.speakersAvailable === true;
    this.$('speakersHelp').hidden = levels.speakersAvailable !== true;
    this._levelText();
  }

  // The Mac hidden: its own screens black and its speakers off, while this viewer goes on seeing and hearing it. One
  // button, only for this session and only if pressed; nothing ever asks for it.
  _setHidden(on) {
    this.hiddenAt = performance.now();
    this.session.send({ t: 'hide', on });
    this._showHidden({ ...this.hidden, on, failed: undefined }, true);
  }

  _showHidden(h, mine = false) {
    const ok = !this.guest && !!h && !!this.session.caps?.includes('hide');
    const b = this.$('tbBlack'), box = this.$('optBlack');
    b.hidden = this.$('blackWrap').hidden = !ok;
    if (!ok) return;
    // The Mac's answer to the press before this one.
    if (!mine && h.on !== this.hidden?.on && performance.now() - (this.hiddenAt ?? -Infinity) < 600) return;
    this.hidden = h;
    const what = h.sound ? 'screen and sound' : 'screen';
    const label = h.on ? `Turn the Mac's ${what} back on` : `Turn off the Mac's own ${what} (you still see${h.sound ? ' and hear' : ''} it here)`;
    b.setAttribute('aria-pressed', String(!!h.on));
    b.setAttribute('aria-label', label);
    b.title = label;
    box.checked = !!h.on;
    this.$('blackText').textContent = `Turn off the Mac's own ${what}`;
    // While it is off, the speakers' level only says what it goes back to.
    this.$('optSpeakers').disabled = this.ready.levels?.speakersAvailable !== true || (!!h.on && !!h.sound);
    if (h.failed) {
      this.banners.show('hide', { kind: 'bad', icon: 'warn', title: `The Mac's screen couldn't be turned off.`,
        body: 'People near it can still see it.', dismissible: true });
    } else this.banners.hide('hide');
  }

  _levelText() {
    this.$('optStreamOut').textContent = `${this.$('optStream').value}%`;
    this.$('optSpeakersOut').textContent = Number(this.$('optSpeakers').value) === 0 ? 'Silent' : `${this.$('optSpeakers').value}%`;
  }

  // The display picker. Called again when the Mac says its displays changed (one was unplugged or plugged in).
  _setDisplays(displays, shownId) {
    const ids = (list) => (list ?? []).map(d => `${d.id}:${d.x},${d.y},${d.width},${d.height}`).join(' ');
    if (ids(displays) !== ids(this.displays)) this.edgeFlip?.reset();
    this.displays = displays;
    const shown = displays.find(d => d.id === shownId) ?? displays[0];
    if (shown && this.display.id !== shown.id) {
      this.display = { id: shown.id, width: shown.width, height: shown.height };
      this.setView(IDENTITY);
    }
    // A guest can't switch displays (the Mac ignores it), so they aren't offered the picker.
    this.$('tbDisplayWrap').hidden = displays.length < 2 || !!this.guest;
    if (displays.length < 2) this._toggleDisplayMap(false);
    this._renderDisplayPicker();
  }

  _shownDisplay() { return (this.displays ?? []).find(d => d.id === this.display.id) ?? null; }

  // One button per display, numbered, each with a small outline in its own shape; and the map, when it is open.
  _renderDisplayPicker() {
    const list = this.displays ?? [];
    // Only when something changed: rebuilding would take keyboard focus off a button.
    const key = `${this.display.id}|${list.map(d => `${d.id}:${d.name}:${d.width}x${d.height}:${d.main}`).join(',')}`;
    if (key === this.pickerKey) { if (!this.$('displayMap').hidden) this._renderDisplayMap(); return; }
    this.pickerKey = key;
    const biggest = Math.max(1, ...list.map(d => Math.max(d.width || 0, d.height || 0)));
    const chips = list.map((d, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tb-chip';
      b.title = d.name || `Display ${i + 1}`;
      b.setAttribute('aria-label', `${d.name || `Display ${i + 1}`}${d.main ? ' (has the menu bar)' : ''}`);
      b.setAttribute('aria-pressed', String(d.id === this.display.id));
      const shape = document.createElement('span');
      shape.className = 'shape';
      // A wider display draws a wider outline; the largest is 18 px across.
      const k = 18 / biggest;
      shape.style.width = `${Math.max(8, Math.round((d.width || biggest) * k))}px`;
      shape.style.height = `${Math.max(6, Math.round((d.height || biggest * 0.6) * k))}px`;
      b.append(shape, String(i + 1));
      b.addEventListener('click', () => this._showDisplay(d.id)); // replaced with the button, so not in this.listeners
      return b;
    });
    const box = this.$('tbDisplays');
    const focused = [...box.children].indexOf(document.activeElement);
    box.replaceChildren(...chips);
    if (focused >= 0) chips[focused]?.focus();
    if (!this.$('displayMap').hidden) this._renderDisplayMap();
  }

  _renderDisplayMap() {
    const area = this.$('displayMapArea');
    const all = arrangement(this.displays ?? []);
    if (!all.length) { area.replaceChildren(); return; }
    const minX = Math.min(...all.map(d => d.x)), minY = Math.min(...all.map(d => d.y));
    const spanX = Math.max(...all.map(d => d.x + d.width)) - minX, spanY = Math.max(...all.map(d => d.y + d.height)) - minY;
    const boxW = area.clientWidth || 260, boxH = 120;
    const k = Math.min(boxW / (spanX || 1), boxH / (spanY || 1));
    const offX = (boxW - spanX * k) / 2, offY = (boxH - spanY * k) / 2;
    area.replaceChildren(...all.map((d, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `map-display${d.id === this.display.id ? ' on' : ''}${d.main ? ' main' : ''}`;
      b.setAttribute('aria-pressed', String(d.id === this.display.id));
      b.title = `${d.name || `Display ${i + 1}`}${d.main ? ' (has the menu bar)' : ''}`;
      b.textContent = `${i + 1}`;
      Object.assign(b.style, {
        left: `${offX + (d.x - minX) * k + 2}px`, top: `${offY + (d.y - minY) * k + 2}px`,
        width: `${Math.max(14, d.width * k - 4)}px`, height: `${Math.max(12, d.height * k - 4)}px`,
      });
      b.addEventListener('click', () => { this._showDisplay(d.id); this.$('tbDisplayMap').focus(); });
      return b;
    }));
  }

  _toggleDisplayMap(open) {
    const map = this.$('displayMap');
    const show = (open ?? map.hidden) && (this.displays ?? []).length > 1 && !this.guest;
    map.hidden = !show;
    this.$('tbDisplayMap').setAttribute('aria-expanded', String(show));
    if (show) {
      this._toggleMenu(false);
      this._showToolbar();
      this._renderDisplayMap();
    }
  }

  // Show another of the Mac's displays.
  _showDisplay(id) {
    const d = (this.displays ?? []).find(x => x.id === id);
    if (!d || this.guest || d.id === this.display.id) return;
    this.display = { id: d.id, width: d.width, height: d.height };
    this._showWindow(null); // a window chosen on the other display doesn't carry over
    this.session.send({ t: 'display', id: d.id });
    this.setView(IDENTITY);
    this._renderDisplayPicker();
  }

  // The edge flip (displays.js): the pointer waiting at an edge of the picture shows which display is beyond it, and
  // after EDGE_DWELL_MS (or a captured mouse pushed on past the edge) the view moves there. A captured mouse then comes
  // in at the facing edge of the new display; an uncaptured one stays where the page's pointer is.
  _edge(p, push, locked) {
    clearTimeout(this.edgeTimer);
    if (!this.edgeFlip) return null;
    if (!p) { this.edgeFlip.reset(); this._edgeHint(null); return null; }
    const r = this.edgeFlip.move(p, performance.now(), push);
    if (r?.flip) return this._edgeFlip(r.flip);
    this._edgeHint(r?.hint ?? null);
    if (r?.hint) {
      const wait = Math.max(0, EDGE_DWELL_MS - (performance.now() - r.hint.since)) + 10;
      this.edgeTimer = setTimeout(() => {
        const t = this.edgeFlip.tick(performance.now());
        if (t?.flip) {
          const across = this._edgeFlip(t.flip);
          if (across && this.pointer?.locked) { this.pointer.last = across; this.pointer._followLast(); }
        }
      }, wait);
    }
    return null;
  }

  _edgeFlip(f) {
    this._edgeHint(null);
    const from = this._shownDisplay();
    this._showDisplay(f.target.id);
    return from ? entryPoint(this.displays, from, f.target, f.edge, f.along) : null;
  }

  _edgeHint(hint) {
    const el = this.$('edgeHint');
    if (!hint) { el.hidden = true; this.edgeHintKey = null; return; }
    const key = `${hint.edge}:${hint.target.id}:${hint.since}`;
    if (key === this.edgeHintKey) return;
    this.edgeHintKey = key;
    const name = hint.target.name || 'the next display';
    const arrow = { right: '→', left: '←', top: '↑', bottom: '↓' }[hint.edge];
    this.$('edgeHintText').textContent = hint.edge === 'left' || hint.edge === 'top' ? `${arrow} ${name}` : `${name} ${arrow}`;
    el.className = `edge-hint at-${hint.edge}`;
    el.hidden = false;
    void el.offsetWidth; // start the fill from empty
    el.classList.add('charging');
  }

  // Tells the Mac how big its picture is on this screen, in real pixels, so it doesn't send more than can be shown
  // (a phone needs far fewer than a desktop monitor, and fewer pixels means a smoother picture on the same link).
  // Zooming in asks for up to twice as many. Sent a moment after things settle, and only when it changed. The first
  // goes almost at once: the Mac waits for it before starting the picture, so that its first frame is already the
  // right size (not a full-size one, the biggest frame of the session, followed by a new start at the right size).
  _reportView() {
    if (this.guest || !this.session.caps?.includes('view')) return;
    clearTimeout(this.viewTimer);
    this.viewTimer = setTimeout(() => {
      if (this.over) return;
      const box = this.surface.getBoundingClientRect();
      const [vw, vh] = this.pointer.pictureSize();
      if (!(box.width > 0 && box.height > 0 && vw > 0 && vh > 0)) return;
      const shown = Math.max(...shownScale(box.width, box.height, vw, vh, this._shape())); // CSS pixels per picture pixel
      const zoom = Math.min(2, Math.max(1, this.view.scale ?? 1));
      const edge = Math.round(Math.max(vw, vh) * shown * (window.devicePixelRatio || 1) * zoom);
      const own = this._drawsPointer();
      if (this.lastViewEdge && this.saidOwn === own && Math.abs(edge - this.lastViewEdge) < this.lastViewEdge * 0.08) return;
      this.saidOwn = own;
      // The first also says what this device's link carried last time (by the same way: WebRTC or the relay), so the
      // Mac doesn't start the picture faster than that.
      const hint = this.lastViewEdge ? null : this._linkHint();
      if (!this.lastViewEdge) rememberView(this.prefs, this.hi?.name, edge, [vw, vh], [box.width, box.height]); // for the next sign-in (lastview.js)
      this.lastViewEdge = edge;
      this.session.send({ t: 'view', edge, ...(hint ? { kbps: hint } : {}), ...(this.session.caps.includes('pointer') ? { pointer: !own } : {}), focus: wantsFocusTold(this.touchFirst, this.knowsKeyboard) });
    }, this.lastViewEdge ? 600 : 0);
  }

  // What the link carried, as the Mac sees it: the rate it last ran out at ('room'), or else the bitrate it has
  // reached without running out. Remembered in this browser for next time (_linkHint).
  _rememberLink(m) {
    if (this.guest || !Number.isFinite(m.room) || !Number.isFinite(m.target)) return;
    // Only running out lowers it: a session that ended while still climbing from a low start would otherwise start
    // the next one lower still.
    const via = this.session.via ?? 'webrtc', was = this.prefs.get('linkRoom');
    const kbps = m.room > 0 ? m.room : Math.max(m.target, was?.via === via && Date.now() - was.at < LINK_HINT_MS ? was.kbps : 0);
    if (kbps > 0) this.prefs.set('linkRoom', { kbps: Math.round(kbps), via, at: Date.now() });
  }

  // The rate to start no higher than, or null: only what was learned the same way in the last LINK_HINT_MS.
  _linkHint() { return linkHint(this.prefs, this.session.via ?? 'webrtc'); }

  // Touchpad mode: as chosen, or on by default on a phone (touchpad.js).
  _drawsPointer() { return !this.guest && this._touchpad() && !!this.session.caps?.includes('pointer'); }

  _touchpad() { return touchpadOn({ pref: this.prefs.get('touchpad'), touchFirst: this.touchFirst }); }

  _setQuality(preset) {
    if (!(preset in QUALITY)) return;
    this.$('tbQuality').value = preset;
    this.prefs.set('quality', preset);
    this.session.send({ t: 'quality', preset });
    if (this.status.link === 'slow') this._applyStatus({ link: 'slow' });
  }

  // Settings (the panel): search: true puts the cursor in its search box, which a phone only does when asked (its
  // keyboard would cover half the screen otherwise).
  _toggleMenu(open, { search = false } = {}) {
    const menu = this.$('moreMenu');
    const show = open ?? menu.hidden;
    menu.hidden = !show;
    this.$('tbMore').setAttribute('aria-expanded', String(show));
    this.$('tbSearch').setAttribute('aria-expanded', String(show));
    this.$('birdFab').setAttribute('aria-expanded', String(show));
    if (show) {
      this._panelTiles();
      this._sectionHeads(menu);
      this._panelNav();
      this._toggleDisplayMap(false);
      this._showToolbar();
      if (!this.$('windowWrap').hidden) this.session.send({ t: 'windows' });
      if (search || !this.touchFirst) this.$('panelSearch').focus({ preventScroll: true });
    } else if (this.$('panelSearch').value) {
      this.$('panelSearch').value = '';
      this._panelSearch('');
    }
  }

  // A heading in Settings whose settings are all hidden here (a guest, a phone, an older Mac), or don't match what's
  // searched for, is hidden too.
  _sectionHeads(menu) {
    let head = null, any = false;
    const done = () => { if (head) head.hidden = !any; };
    for (const el of menu.children) {
      if (el.classList.contains('menu-head')) { done(); head = el; any = false; } else if (!el.hidden && !el.classList.contains('no-match') && !el.classList.contains('fine')) any = true;
    }
    done();
  }

  // --- the search at the top of Settings: actions (viewer/actions.js) and the settings themselves ---

  _wirePanel() {
    const $ = this.$, on = (id, type, fn) => this._on($(id), type, fn);
    on('tbSearch', 'click', () => this._toggleMenu($('moreMenu').hidden || document.activeElement !== $('panelSearch') ? true : false, { search: true }));
    on('panelClose', 'click', () => { this._toggleMenu(false); this.surface.focus({ preventScroll: true }); });
    on('panelSearch', 'input', e => this._panelSearch(e.target.value));
    on('panelSearch', 'keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('panelResults').querySelector('button')?.click();
      } else if (e.key === 'ArrowDown') {
        const first = $('panelResults').querySelector('button');
        if (first) { e.preventDefault(); first.focus(); }
      } else if (e.key === 'Escape' && e.target.value) {
        // The first Esc empties the box; the next closes Settings.
        e.preventDefault();
        e.stopPropagation();
        e.target.value = '';
        this._panelSearch('');
      }
    });
    this._on($('panelResults'), 'keydown', e => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const all = [...$('panelResults').querySelectorAll('button')], i = all.indexOf(document.activeElement);
      (e.key === 'ArrowDown' ? all[i + 1] : all[i - 1] ?? $('panelSearch'))?.focus();
    });
  }

  // The settings' rows: everything after the section buttons that isn't a heading.
  _panelRows() {
    const rows = [];
    let after = false;
    for (const el of this.$('moreMenu').children) {
      if (el.id === 'panelNav') after = true;
      else if (after && !el.classList.contains('menu-head')) rows.push(el);
    }
    return rows;
  }

  _panelSearch(q) {
    const $ = this.$;
    const typed = !!q.trim();
    const found = searchActions(q, { available: a => this._actionAvailable(a) });
    $('panelResults').replaceChildren(...found.map(a => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'panel-act';
      b.textContent = a.label;
      b.addEventListener('click', () => this._runAction(a));
      return b;
    }));
    $('panelResults').hidden = !found.length;
    // A setting's help line shows with its setting.
    let shown = 0, lastHit = true;
    for (const el of this._panelRows()) {
      const hit = !typed || (el.classList.contains('fine') ? lastHit : matches(q, `${el.textContent} ${el.dataset.words ?? ''}`));
      if (!el.classList.contains('fine')) lastHit = hit;
      el.classList.toggle('no-match', !hit);
      if (hit && !el.hidden && !el.classList.contains('fine')) shown++;
    }
    $('panelNav').hidden = typed;
    $('panelTiles').hidden = typed || !this.phone || !$('panelTiles').childElementCount;
    $('panelNone').hidden = !typed || found.length > 0 || shown > 0;
    this._sectionHeads($('moreMenu'));
  }

  // The section buttons at the top of Settings: one for each heading shown here.
  _panelNav() {
    const heads = [...this.$('moreMenu').querySelectorAll('.menu-head')].filter(h => !h.hidden && !h.closest('[hidden]:not(#moreMenu)'));
    this.$('panelNav').replaceChildren(...heads.map(h => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'panel-chip';
      b.textContent = h.textContent;
      b.addEventListener('click', () => h.scrollIntoView({ block: 'start', behavior: 'smooth' }));
      return b;
    }));
  }

  // An action can be used when the control it presses is shown here (not for a guest, not on this device, …).
  _actionAvailable(a) {
    if (a.quality) return !this.guest;
    // With the dock there's no bar to hide, and the keyboard opens with its own button (a real tap on a text field).
    if (this.phone && (a.id === 'hideBar' || a.id === 'shrinkBar' || a.id === 'keyboard')) return false;
    if (a.id === 'hideBar' && this.prefs.get('tbMini')) return false; // the bird stays
    const el = this.$(a.target);
    return !!el && !el.hidden && !el.disabled && !el.closest('[hidden]:not(#moreMenu)');
  }

  _runAction(a) {
    this._toggleMenu(false);
    this.surface.focus({ preventScroll: true });
    if (a.quality) this._setQuality(a.quality);
    else this.$(a.target).click();
  }

  // --- Settings > Controls: gestures, a mouse's extra buttons and Perch's own shortcuts do what was chosen ---

  // A gesture touch.js named: false lets it do what it does (its default), true when something else was done
  // instead, or the clicks to make instead.
  _gesture(a) {
    const g = GESTURES.find(x => x.id === a.g);
    if (!g) return false;
    if (g.id === 'swipeLeft' || g.id === 'swipeRight') this.help?.tip('swipe');
    const to = bindingOf(GESTURES, this.prefs.get('gestures'), g.id);
    if (to === g.def) return false;
    if (to.startsWith('click:')) return this.inputAllowed ? clicksFor(to, a.x, a.y) : true;
    this._runBinding(to);
    return true;
  }

  // The middle, back or forward button: true when it does something other than press itself on the Mac.
  _mouseButton(e) {
    const btn = MOUSE_BUTTONS.find(x => x.button === e.button);
    if (!btn) return false;
    const to = bindingOf(MOUSE_BUTTONS, this.prefs.get('mouseButtons'), btn.id);
    if (to === 'click:middle' && e.button === 1) return false;
    if (to.startsWith('click:')) {
      if (this.inputAllowed) this.pointer._run(clicksFor(to, e.clientX, e.clientY));
      return true;
    }
    this._runBinding(to);
    return true;
  }

  // Do what a binding names (viewer/bindings.js).
  _runBinding(to) {
    if (!to || to === 'none' || this.over) return;
    const [kind, id] = to.split(':');
    if (kind === 'view') this.setView(IDENTITY);
    else if (kind === 'swipe') this._swipe(id === 'next' ? 1 : -1, 'touch');
    else if (kind === 'mac') { if (this.inputAllowed) this._pressId(id); }
    else if (kind === 'act' && id === 'toolbar') {
      if (!this.phone && this.prefs.get('tbMini')) this._shrinkBar(false);
      this._showToolbar();
      (this.phone ? this.$('birdFab') : this.$('tbQuality')).focus();
    } else if (kind === 'act' && id === 'search') {
      this._toggleMenu(true, { search: true });
    } else if (kind === 'act') {
      const a = ACTIONS.find(x => x.id === id);
      if (a && this._actionAvailable(a)) this._runAction(a);
    }
  }

  // The toolbar without the buttons taken off it.
  _applyBar() {
    const hidden = barHideOf(this.prefs.get('barHide'));
    for (const [id] of BAR_BUTTONS) this.$(id)?.classList.toggle('user-hidden', hidden.includes(id));
    this.$('tbVolumeWrap').classList.toggle('user-hidden', hidden.includes('tbSound'));
  }

  // Something in Settings > Controls changed (k, or 'all' after a setup was pasted or everything put back).
  _controlsChanged(k) {
    if (k === 'barHide' || k === 'all') { this._applyBar(); this._placeToolbar(); }
    if (k === 'all') {
      this.pad?.reload();
      this._renderKeys();
      this._setRemap(this.prefs.get('keyRemap'));
      this.$('optSwap').checked = !!this.prefs.get('swapCtrlCmd');
      for (const [id, key] of [['optSwipe', 'swipe'], ['optPadSwipe', 'padSwipe']]) this.$(id).value = this.prefs.get(key);
    }
  }

  // --- the phone's dock: the bird button (and the keyboard button under it) in place of the bar ---

  // A phone, held either way, that has a person in control: the dock, unless they chose the bar in Settings.
  _dockMode() {
    const small = (this.phoneQuery ??= window.matchMedia('(max-width: 640px), (max-height: 500px)')).matches;
    const side = this.prefs.get('dock');
    const on = !!this.touchFirst && small && !this.guest && side !== 'bar';
    const was = this.phone;
    this.phone = on;
    this.root.classList.toggle('phone', on);
    this.root.classList.toggle('dock-left', on && side === 'left');
    const $ = this.$;
    $('birdFab').hidden = !on;
    $('dockWrap').hidden = !(this.touchFirst && small && !this.guest);
    $('edgeWrap').hidden = $('autoHideWrap').hidden = $('miniWrap').hidden = on;
    if (on !== was && !$('moreMenu').hidden) { this._panelTiles(); this._sectionHeads($('moreMenu')); this._panelNav(); }
  }

  _wireDock() {
    const $ = this.$, bird = $('birdFab'), dock = $('dock');
    this._on(this.phoneQuery ??= window.matchMedia('(max-width: 640px), (max-height: 500px)'), 'change', () => this._placeToolbar());
    $('optDock').value = this.prefs.get('dock');
    this._on($('optDock'), 'change', e => { this.prefs.set('dock', e.target.value); this._placeToolbar(); this._showToolbar(); });
    // Drag the bird up or down either side; let go and it settles on the nearer side. A tap opens the sheet.
    // Held still for a moment instead: the shortcut ring opens around it (slide onto one and let go).
    let drag = null;
    this.ring = new Ring({ root: this.root, onClose: () => this.surface.focus({ preventScroll: true }) });
    this.ringEditor = new RingEditor({ root: this.root, max: RING_MAX, look: id => this._ringLook(id), groups: () => this._ringGroups(),
      ids: () => this._ringIds(), save: ids => this._saveRing(ids), onClose: () => this.surface.focus({ preventScroll: true }) });
    // The phone turned while it's open: the bird, and so the wheel, has moved.
    this._on(window, 'resize', () => requestAnimationFrame(() => requestAnimationFrame(() => { const c = this._birdCentre(); this.ringEditor.move(c.x, c.y); })));
    const at = e => { const r = this.root.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    this._on(bird, 'pointerdown', e => {
      if (e.button) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, top: dock.offsetTop, moved: false, ring: false };
      try { bird.setPointerCapture(e.pointerId); } catch {}
      clearTimeout(this.ringTimer);
      this.ringTimer = setTimeout(() => {
        if (!drag || drag.moved) return;
        const items = this._ringItems();
        if (!items.length) return;
        drag.ring = true;
        const b = bird.getBoundingClientRect(), r = this.root.getBoundingClientRect();
        this.ring.show(items, b.left + b.width / 2 - r.left, b.top + b.height / 2 - r.top, { onEdit: i => this._editRing(i) });
      }, RING_HOLD_MS);
    });
    this._on(bird, 'contextmenu', e => e.preventDefault());
    this._on(bird, 'pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (drag.ring) { this.ring.move(...at(e)); return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 10) return;
      clearTimeout(this.ringTimer);
      drag.moved = true;
      this.root.classList.add('dock-dragging');
      dock.style.setProperty('--dock-top', `${Math.round(drag.top + dy)}px`);
      dock.style.left = `${Math.round(e.clientX - bird.offsetWidth / 2)}px`;
    });
    const end = e => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      clearTimeout(this.ringTimer);
      if (d.ring) {
        // The click that follows mustn't open the sheet as well.
        this.dockDragged = true;
        setTimeout(() => { this.dockDragged = false; }, 0);
        if (e.type === 'pointerup') this.ring.release(...at(e)); else this.ring.close();
        return;
      }
      if (!d.moved) return;
      this.dockDragged = true;
      setTimeout(() => { this.dockDragged = false; }, 0);
      this.root.classList.remove('dock-dragging');
      dock.style.left = '';
      const H = this.root.clientHeight;
      const top = d.top + (e.clientY - d.y);
      this.prefs.set('dock', e.clientX < this.root.clientWidth / 2 ? 'left' : 'right');
      this.prefs.set(this._dockKey(), Math.min(1, Math.max(0, top / Math.max(1, H - dock.offsetHeight))));
      $('optDock').value = this.prefs.get('dock');
      this._placeToolbar();
    };
    this._on(bird, 'pointerup', end);
    this._on(bird, 'pointercancel', end);
    this._on(bird, 'click', () => {
      if (this.dockDragged) return;
      this._toggleMenu();
    });
  }

  // The bird's height is kept apart while game controls are on: they want the corners, so it goes to the top.
  _dockKey() { return this.pad?.shown ? 'padDockY' : 'dockY'; }

  // The shortcut wheel's buttons: as chosen (on it, or in Settings > Controls > Bars), those that can be used here.
  _ringIds() { return ringOf(this.prefs.get('ring')).filter(id => this._ringUsable(id)); }

  _ringUsable(id) {
    if (id.startsWith('mac:')) return !!this.inputAllowed && !!findShortcut(id.slice(4), this.customKeys);
    const a = ACTIONS.find(x => x.id === id);
    return !!a && this._actionAvailable(a);
  }

  _ringItems() {
    return this._ringIds().map(id => ({ id, ...this._ringLook(id), run: () => {
      if (id.startsWith('mac:')) this.keys.press(findShortcut(id.slice(4), this.customKeys));
      else this._runAction(ACTIONS.find(a => a.id === id));
    } }));
  }

  // Change the wheel right where it is, starting with its button `at`.
  _editRing(at = 0) {
    this._toggleMenu(false);
    const c = this._birdCentre();
    this.ringEditor.show(c.x, c.y, at);
  }

  _birdCentre() {
    const r = this.root.getBoundingClientRect(), b = this.$('birdFab').getBoundingClientRect();
    return { x: b.left + b.width / 2 - r.left, y: b.top + b.height / 2 - r.top };
  }

  _saveRing(ids) {
    // (Those chosen that can't be used on this device are kept, while there's room.)
    this.prefs.set('ring', ids && ringOf([...ids, ...ringOf(this.prefs.get('ring')).filter(id => !this._ringUsable(id))]));
  }

  // Everything that can go on the wheel here.
  _ringGroups() {
    const keys = list => list.filter(s => !s.scroll).map(s => `mac:${s.id}`);
    return [
      { name: 'Perch', ids: RING_CHOICES },
      { name: 'Your own keys', ids: keys(this.customKeys) },
      ...GROUPS.map(g => ({ name: g === 'Keys' ? 'Keys' : `Mac: ${g.replace(/^Mac controls$/, 'brightness').toLowerCase()}`, ids: keys(CATALOG.filter(s => s.group === g)) })),
    ].map(g => ({ ...g, ids: g.ids.filter(id => this._ringUsable(id)) }));
  }

  // How a button on the wheel looks: its name, its full name, and its icon or keys.
  _ringLook(id) {
    const mark = document.createElement('span');
    mark.className = 'ring-mark';
    mark.setAttribute('aria-hidden', 'true');
    if (id.startsWith('mac:')) {
      const s = findShortcut(id.slice(4), this.customKeys), look = ringKeyLook(s);
      mark.textContent = look.mark;
      if (look.mark.length > 2) mark.classList.add(look.mark.length > 4 ? 'long' : 'mid');
      return { label: look.label, title: s.title, mark };
    }
    const a = ACTIONS.find(x => x.id === id);
    const target = a.target && this.$(a.target);
    if (a.glyph) mark.textContent = a.glyph;
    else if (a.quality) mark.textContent = { smooth: 'S', balanced: 'B', sharp: 'HD' }[a.quality];
    else mark.append(icon(a.id === 'sound' && this.video.muted ? 'muted' : target?.dataset.icon || 'info', { size: 24 }));
    const label = a.id === 'game' ? (this.pad?.shown ? 'Hide game' : 'Game') : a.short ?? a.label.replace(/^Picture: /, '');
    return { label, title: a.label, mark };
  }

  // --- game controls (viewer/gamepad-ui.js) ---

  _wireGame(enabled) {
    const $ = this.$;
    this.pad = new GamePad({
      root: this.root, before: $('handle'), prefs: this.prefs, enabled,
      send: {
        key: m => this.session.sendInput(m),
        button: (b, down) => this.pointer.pressButton(b, down),
        wheel: n => this.pointer.wheelNotch(n),
        nudge: (dx, dy) => this.pointer.nudge(dx, dy),
      },
      onShown: on => {
        $('optGame').setAttribute('aria-pressed', String(on));
        $('optGame').textContent = on ? 'Hide the game controls' : 'Show the game controls';
        this._placeDock();
      },
    });
    // Something a person in control does, on a touch screen.
    const touch = !!this.touchFirst || (globalThis.navigator?.maxTouchPoints ?? 0) > 0;
    for (const id of ['gameHead', 'optGame', 'optGameEdit', 'gameHelp']) $(id).hidden = this.guest || !touch;
    $('optGame').textContent = 'Show the game controls';
    this._on($('optGame'), 'click', () => { this._toggleMenu(false); this.pad.toggle(); });
    this._on($('optGameEdit'), 'click', () => { this._toggleMenu(false); this.pad.openSheet(); });
    if (!this.guest && touch) this.pad.restore();
  }

  // Where the dock sits: its chosen height, kept clear of the phone's keyboard and the keys bar above it.
  _placeDock() {
    if (!this.phone) return;
    const dock = this.$('dock'), bar = this.$('keysBar');
    const H = this.root.clientHeight, h = dock.offsetHeight;
    dock.style.setProperty('--dock-top', `${Math.round(this.prefs.get(this._dockKey()) * Math.max(0, H - h))}px`);
    dock.style.setProperty('--dock-room', `${!bar.hidden ? bar.offsetHeight + 8 : 0}px`);
    dock.style.setProperty('--dock-h', `${h}px`);
  }

  // The connection, on the bird: on the dock's button and at the top of the sheet.
  _showLink(q) {
    const bird = this.$('birdFab');
    bird.classList.remove('good', 'fair', 'poor');
    bird.classList.add(q);
    bird.setAttribute('aria-label', `Perch: ${QUALITY_WORDS[q].toLowerCase()}. Open the controls`);
    const mini = this.$('tbBird');
    mini.classList.remove('good', 'fair', 'poor');
    mini.classList.add(q);
    mini.setAttribute('aria-label', `Perch: ${QUALITY_WORDS[q].toLowerCase()}. Open the bar`);
    const conn = this.$('panelConn');
    conn.classList.remove('good', 'fair', 'poor');
    conn.classList.add(q);
    this.$('panelConnWords').textContent = QUALITY_WORDS[q];
  }

  // The sheet's big buttons, on a phone: each presses the control it stands for, as the search's results do.
  _panelTiles() {
    const $ = this.$, wrap = $('panelTiles');
    $('panelConn').hidden = !this.phone;
    $('panelMac').textContent = $('tbName').textContent;
    if (!this.phone) { wrap.hidden = true; wrap.replaceChildren(); return; }
    const byId = Object.fromEntries(ACTIONS.map(a => [a.id, a]));
    const tile = (a, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `panel-tile ${cls}`.trim();
      b.dataset.action = a.id;
      const target = a.target && $(a.target);
      const pressed = target?.getAttribute('aria-pressed');
      if (pressed) b.setAttribute('aria-pressed', pressed);
      const mark = document.createElement('span');
      mark.className = 'panel-tile-mark';
      mark.setAttribute('aria-hidden', 'true');
      if (a.glyph) mark.textContent = a.glyph;
      else mark.append(icon(target?.dataset.icon || 'info', { size: 24 }));
      const name = document.createElement('span');
      name.textContent = a.id === 'sound' && this.video.muted ? 'Sound off' : a.short ?? a.label;
      b.append(mark, name);
      b.addEventListener('click', () => this._runAction(a));
      return b;
    };
    const tiles = tilesOf(this.prefs.get('tiles')).map(id => byId[id]).filter(a => a && this._actionAvailable(a)).map(a => tile(a));
    // The picture's quality first, as three buttons side by side: changing it leaves the sheet open, to see the choice.
    const quality = document.createElement('div');
    quality.className = 'panel-quality';
    quality.setAttribute('role', 'group');
    quality.setAttribute('aria-label', 'Picture quality');
    for (const id of ['smooth', 'balanced', 'sharp']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.quality = id;
      b.textContent = byId[id].label.replace('Picture: ', '');
      b.title = $('tbQuality').querySelector(`option[value="${id}"]`)?.title ?? '';
      b.setAttribute('aria-pressed', String($('tbQuality').value === id));
      b.addEventListener('click', () => {
        this._setQuality(id);
        for (const o of quality.children) o.setAttribute('aria-pressed', String(o === b));
      });
      quality.append(b);
    }
    if (!this.guest) tiles.unshift(quality);
    tiles.push(tile({ ...byId.disconnect, short: 'Disconnect' }, 'bye'));
    wrap.replaceChildren(...tiles);
    wrap.hidden = !!$('panelSearch').value.trim();
  }

  async _keepAwake() {
    if (this.over || !navigator.wakeLock || (this.wakeLock && !this.wakeLock.released)) return;
    try { this.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed here; no matter */ }
    if (this.over) this._letSleep();
  }

  _letSleep() {
    const w = this.wakeLock;
    this.wakeLock = null;
    w?.release?.().catch?.(() => {});
  }

  // The browser let go of the mouse by itself: Esc, which browsers keep for that (outside full screen), or this
  // window lost focus. An Esc goes on to the Mac too, so it also does what it was pressed for there: leave a video's
  // full screen, close a dialog. Most browsers keep that Esc to themselves; if this one passed it on, it went already.
  _lostCapture() {
    if (this.over || !this.inputAllowed) return;
    const at = performance.now();
    clearTimeout(this.escTimer);
    // A moment later: focus is settled (switching apps lets go of the mouse too, and that's no Esc).
    this.escTimer = setTimeout(() => {
      if (this.over || this.gone || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      if (this.prefs.get('escToMac') && !((this.escSeen ?? -Infinity) >= at - ESC_SEEN_MS)) {
        for (const m of pressMessages('Escape', 'Escape', 0)) this.session.sendInput(m);
      }
      // (No offer here to capture by a click from now on: many would rather not capture at all, as a captured mouse
      // can feel laggier, and being asked after every session pushed it. "Capture the mouse automatically" in More
      // is there for those who want it.)
    }, 80);
  }

  // The capture button says what lets go: Esc, or in full screen with the keyboard locked, holding Esc.
  _captureTitle() {
    this.$('tbCapture').title = `Capture the mouse (${this.keysLocked ? 'hold Esc to let go' : 'Esc lets go'})`;
  }

  // What lets go of a captured mouse, and what Esc does meanwhile.
  _captureHint() {
    // Full screen in Chrome and Edge: the keyboard is locked, so Esc reaches the Mac and the mouse stays captured.
    if (this.keysLocked) return 'It moves only your Mac\u2019s pointer. Esc goes to your Mac; hold Esc to let go.';
    const esc = this.prefs.get('escToMac') ? 'Esc lets go (and goes to your Mac too)' : 'Press Esc to let go';
    return `It moves only your Mac\u2019s pointer. ${esc}${this.prefs.get('captureOnClick') ? '; a click captures it again.' : '.'}` +
      ` ${browserKeysNote(this.apple, 'your Mac')}`;
  }

  // A click on the picture captures the mouse ("Capture the mouse automatically"). That click is only for that, as
  // in games: it doesn't also click on the Mac (pausing the video you came back to, say). The Mac's pointer stays
  // where it was.
  _captureByClick(e) {
    if (!this.canCapture || e.pointerType !== 'mouse' || this.pointer?.locked || !this.inputAllowed || !this.prefs.get('captureOnClick')) return false;
    this._capture();
    return true;
  }

  _letGoOfMouse() {
    if (document.pointerLockElement !== this.surface) return;
    this.letGo = true;
    document.exitPointerLock();
  }

  async _capture() {
    if (this.over || !this.inputAllowed) return;
    this._toggleMenu(false);
    this.surface.focus({ preventScroll: true });
    // Raw mouse movement (no acceleration) where the browser offers it, as games want.
    try {
      await this.surface.requestPointerLock({ unadjustedMovement: true });
    } catch {
      try { await this.surface.requestPointerLock(); } catch { /* pointerlockerror says so */ }
    }
  }

  // --- the picture's shape on this screen: whole (bars where the shapes differ), filling it, or stretched ---

  _shape() { const s = this.prefs.shapeNow(); return SHAPES.includes(s) ? s : 'fit'; }

  _wireShape() {
    const sel = this.$('optShape');
    this.pan = { ...CENTER };
    sel.value = this._shape();
    this._on(sel, 'change', () => {
      this.prefs.setShapeNow(SHAPES.includes(sel.value) ? sel.value : 'fit');
      this._applyShape();
    });
    // A phone turned round: each way has its own.
    this._on(window, 'resize', () => { if (!this.root.classList.contains(`shape-${this._shape()}`)) this._applyShape(); });
    this._applyShape();
  }

  _applyShape() {
    const shape = this._shape();
    for (const s of SHAPES) this.root.classList.toggle(`shape-${s}`, s === shape);
    this.$('optShape').value = shape;
    this._setPan(this.pan ?? CENTER);
    this._shapeUi();
    this.lastViewEdge = 0;
    this._reportView();
  }

  // Where a "fill" picture has slid to: 0..1 each way, as CSS's object-position percentages.
  _setPan(p) {
    const x = Math.min(1, Math.max(0, Number(p?.x ?? 0.5))), y = Math.min(1, Math.max(0, Number(p?.y ?? 0.5)));
    this.pan = { x, y };
    this.video.style.objectPosition = this._shape() === 'fill' ? `${(x * 100).toFixed(2)}% ${(y * 100).toFixed(2)}%` : '';
    this.ownPointer?.place();
  }

  // Says how much a "fill" picture leaves out, or how much "stretch" squeezes, for this window and this Mac.
  _shapeUi() {
    const note = this.$('shapeHelp');
    const box = this.surface.getBoundingClientRect();
    const v = this.video, vw = v.videoWidth, vh = v.videoHeight;
    const shape = this._shape();
    if (!(vw > 0 && vh > 0 && box.width > 0 && box.height > 0)) { note.hidden = true; return; }
    const ratio = (box.width / box.height) / (vw / vh);
    const off = Math.round(Math.abs(1 - Math.min(ratio, 1 / ratio)) * 100);
    note.hidden = false;
    note.textContent = off < 2 ? 'This screen and the Mac\u2019s are the same shape.'
      : shape === 'fill' ? `About ${off}% of the Mac\u2019s screen is off the ${ratio < 1 ? 'sides' : 'top and bottom'}: the picture slides along as the pointer nears an edge${this.touchFirst ? ' (or drag it with two fingers)' : ''}.`
        : shape === 'stretch' ? `The picture is squeezed by about ${off}% to fit this screen.`
          : `The whole Mac\u2019s screen, with bars where the shapes differ.`;
  }

  // --- where the toolbar sits: any edge, anywhere along it ---

  _wirePlacement() {
    const $ = this.$, prefs = this.prefs;
    const edge = $('optEdge'), auto = $('optAutoHide');
    edge.value = prefs.get('tbEdge');
    auto.checked = this._autoHide();
    this._on(edge, 'change', () => { prefs.set('tbEdge', edge.value); prefs.set('tbPos', 0.5); prefs.set('tbBirdPos', 0.5); this._placeToolbar(); this._showToolbar(); });
    this._on(auto, 'change', () => { prefs.set('tbAutoHide', auto.checked); this._placeToolbar(); this._showToolbar(); });
    // Hide it now: the bar then tucks itself away when not in use, and the small tab (or the edge) brings it back.
    this._on($('tbHide'), 'click', () => {
      prefs.set('tbAutoHide', true);
      auto.checked = true;
      this._toggleMenu(false);
      this._placeToolbar();
      this._hideToolbar(true);
      this.surface.focus({ preventScroll: true });
      if (!prefs.get('tbHideNoted')) {
        prefs.set('tbHideNoted', true);
        this.banners.show('tbhide', { kind: 'info', icon: 'hideBar', title: 'The bar is hidden.',
          body: this.touchFirst ? 'Tap the small tab at the edge to bring it back.'
            : 'Move the pointer to the very edge of the window to bring it back. To keep it showing, turn off "Hide the bar" in More.',
          dismissible: true });
        clearTimeout(this.hideNoteTimer);
        this.hideNoteTimer = setTimeout(() => this.banners.hide('tbhide'), 6000);
      }
    });

    // Shrink the bar to the bird, where the bird is on it; a press on the bird opens the bar again.
    const bird = $('tbBird');
    bird.replaceChildren($('dot').querySelector('svg').cloneNode(true));
    this._on($('tbShrink'), 'click', () => this._shrinkBar(true));
    this._on($('optMini'), 'change', e => this._shrinkBar(e.target.checked));
    $('optMini').checked = !!prefs.get('tbMini');

    // Drag the grip (or the bird): it glides along its edge under the pointer, and changes edge once pulled well clear
    // of it (viewer/bar.js).
    const grip = $('tbGrip'), tb = $('toolbar');
    let drag = null;
    const start = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const el = e.currentTarget, box = tb.getBoundingClientRect();
      drag = { id: e.pointerId, el, x: e.clientX, y: e.clientY, moved: false, grab: this._barUpright() ? e.clientY - box.top : e.clientX - box.left };
      try { el.setPointerCapture(e.pointerId); } catch {}
    };
    this._on(grip, 'pointerdown', start);
    this._on(bird, 'pointerdown', start);
    this._on(window, 'pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      // A press on the bird that wobbles a little is still a press.
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < (drag.el === bird ? 6 : 1)) return;
      drag.moved = true;
      this.root.classList.add('tb-dragging');
      const box = this.root.getBoundingClientRect();
      const x = e.clientX - box.left, y = e.clientY - box.top;
      const was = this._barUpright(), edge = edgeFor(prefs.get('tbEdge'), x, y, box.width, box.height);
      if (edge !== prefs.get('tbEdge')) {
        prefs.values.tbEdge = edge;
        this._placeToolbar();
        // Turned on its side, it's held by the middle of the grip.
        const upright = this._barUpright();
        if (upright !== was) {
          const g = drag.el.getBoundingClientRect(), b = tb.getBoundingClientRect();
          drag.grab = upright ? g.top + g.height / 2 - b.top : g.left + g.width / 2 - b.left;
        }
      }
      const up = this._barUpright();
      this._setBarPos(middleFor(up ? y : x, drag.grab, up ? tb.offsetHeight : tb.offsetWidth, up ? box.height : box.width));
      this._placeToolbar();
    });
    const drop = e => {
      if (!drag || e.pointerId !== drag.id) return;
      const { moved } = drag;
      drag = null;
      if (!moved) return;
      // The click that follows a drag of the bird mustn't open the bar.
      this.barDragged = true;
      setTimeout(() => { this.barDragged = false; }, 0);
      this.root.classList.remove('tb-dragging');
      for (const k of ['tbEdge', 'tbPos', 'tbBirdPos']) prefs.set(k, prefs.get(k));
      $('optEdge').value = prefs.get('tbEdge');
      this._showToolbar();
    };
    this._on(window, 'pointerup', drop, true);
    this._on(window, 'pointercancel', drop, true);
    this._on(bird, 'click', () => { if (!this.barDragged) this._shrinkBar(false); });
    // From the keyboard: the arrow keys slide it along its edge.
    const slide = e => {
      const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const up = this._barUpright(), pos = prefs.get(prefs.get('tbMini') ? 'tbBirdPos' : 'tbPos');
      this._setBarPos(stepFrom(pos, step * 0.05, up ? tb.offsetHeight : tb.offsetWidth, up ? this.root.clientHeight : this.root.clientWidth));
      for (const k of ['tbPos', 'tbBirdPos']) prefs.set(k, prefs.get(k));
      this._placeToolbar();
    };
    this._on(grip, 'keydown', slide);
    this._on(bird, 'keydown', slide);

    // The bar, the keys bar and the window changing size all move things about.
    if ('ResizeObserver' in window) {
      this.resizeObserver = new ResizeObserver(() => {
        cancelAnimationFrame(this.placeFrame);
        this.placeFrame = requestAnimationFrame(() => this._placeToolbar());
      });
      for (const id of ['toolbar', 'keysBar', 'viewer']) this.resizeObserver.observe($(id));
    }
    this._placeToolbar();
  }

  _barUpright() { return ['left', 'right'].includes(this.prefs.get('tbEdge')); }

  // Moving the bird takes the bar's place along: that's where it opens. Moving the bar leaves the bird's alone, since
  // shrinking puts the bird where it is on the bar. (Saved by the caller, once the move is over.)
  _setBarPos(pos) {
    const v = Math.round(pos * 1e4) / 1e4;
    this.prefs.values.tbPos = v;
    if (this.prefs.get('tbMini')) this.prefs.values.tbBirdPos = v;
  }

  // The bar shrunk to its bird, or opened again.
  _shrinkBar(on) {
    const { prefs, root } = this, dot = this.$('dot');
    if (on && !prefs.get('tbMini') && dot.offsetWidth) {
      const d = dot.getBoundingClientRect(), box = root.getBoundingClientRect();
      const at = this._barUpright() ? (d.top + d.height / 2 - box.top) / box.height : (d.left + d.width / 2 - box.left) / box.width;
      prefs.set('tbBirdPos', Math.min(1, Math.max(0, Math.round(at * 1e4) / 1e4)));
    }
    prefs.set('tbMini', !!on);
    this.$('optMini').checked = !!on;
    if (on) { this._toggleMenu(false); this._toggleDisplayMap(false); }
    this._placeToolbar();
    this._showToolbar();
    if (on) this.surface.focus({ preventScroll: true });
  }

  // Unless chosen otherwise, the bar stays put with a mouse and hides itself on touch screens (small, and a tap on
  // the handle is easy there).
  _autoHide() {
    const v = this.prefs.get('tbAutoHide');
    return typeof v === 'boolean' ? v : !!this.touchFirst;
  }

  _placeToolbar() {
    if (!this.root || this.root.hidden) return;
    this._dockMode();
    const root = this.root, tb = this.$('toolbar'), handle = this.$('handle');
    // Shrunk to its bird, it floats over the picture: always there, and taking no strip of its own.
    const mini = !!this.prefs.get('tbMini') && !this.phone;
    root.classList.toggle('tb-mini', mini);
    const edge = this.prefs.get('tbEdge'), pos = this.prefs.get(mini ? 'tbBirdPos' : 'tbPos');
    const pinned = !this._autoHide() && !mini;
    const vertical = edge === 'left' || edge === 'right';
    for (const e of EDGES) root.classList.toggle(`tb-${e}`, e === edge);
    root.classList.toggle('tb-pinned', pinned);
    root.classList.toggle('tb-vertical', vertical);
    this._placePickers?.();
    tb.style.left = tb.style.top = '';  // measured where the edge's own rules put it
    const W = root.clientWidth, H = root.clientHeight, w = tb.offsetWidth, h = tb.offsetHeight;
    const clampPx = (v, max) => Math.round(Math.min(Math.max(0, max), Math.max(0, v)));
    if (vertical) {
      tb.style.left = '';
      tb.style.top = `${clampPx(pos * H - h / 2, H - h)}px`;
      handle.style.left = '';
      handle.style.top = `${Math.round(pos * 100)}%`;
    } else {
      tb.style.top = '';
      tb.style.left = `${clampPx(pos * W - w / 2, W - w)}px`;
      handle.style.top = '';
      handle.style.left = `${Math.round(pos * 100)}%`;
    }
    // A bar that stays put gets its own strip: the Mac's picture shrinks to fit beside it rather than under it.
    const size = vertical ? w : h;
    for (const e of EDGES) root.style.setProperty(`--tb-${e}`, `${pinned && e === edge ? size : 0}px`);
    // So does the keys bar, with a mouse (on a touch screen it comes and goes with the phone keyboard).
    const bar = this.$('keysBar');
    root.style.setProperty('--keys-h', `${!this.touchFirst && !bar.hidden ? bar.offsetHeight : 0}px`);
    // A bar at the bottom that comes and goes sits above the keys bar rather than over it.
    root.style.setProperty('--keys-up', `${!bar.hidden ? bar.offsetHeight : 0}px`);
    this._placeDock();
    const box = this.surface.getBoundingClientRect();
    const key = `${Math.round(box.width)}x${Math.round(box.height)}`;
    if (key !== this.surfaceKey) {
      this.surfaceKey = key;
      this.setView(this.view);
      this._reportView();
    }
  }

  // --- this computer's pointer, hidden so only the Mac's shows ---

  _setHideCursor(on, { note = true } = {}) {
    on = on && !this.touchFirst;
    this.prefs.set('hideCursor', on);
    this.$('optHideCursor').checked = on;
    this.root.classList.toggle('nocursor', on);
    if (!note) return;
    this.banners.show('cursor', { kind: 'info', icon: 'pointer',
      title: on ? "This computer's pointer is hidden." : "This computer's pointer is back.",
      body: on ? 'Only your Mac\u2019s pointer shows now. Press Esc twice quickly to bring this one back.' : '', dismissible: true });
    clearTimeout(this.cursorNoteTimer);
    this.cursorNoteTimer = setTimeout(() => this.banners.hide('cursor'), 4000);
  }

  // --- swipes ---

  // from: 'pad' (two fingers on a touchpad) or 'touch' (three on a touch screen), each with its own setting.
  _swipe(dir, from = 'touch') {
    if (!this.inputAllowed || this.over) return;
    if (dir === 'up' || dir === 'down') return this._pressId(dir === 'up' ? 'missionControl' : 'appWindows');
    const mode = this.prefs.get(from === 'pad' ? 'padSwipe' : 'swipe');
    if (mode === 'apps') return this._appSwitch(dir);
    const a = SWIPE_ACTIONS[mode];
    if (a?.next) this._pressId(dir > 0 ? a.next : a.prev);
  }

  _pressId(id) {
    const s = findShortcut(id, this.customKeys);
    if (s?.sys) this.session.sendInput({ t: 'sys', k: s.sys });
    else if (s) for (const m of pressMessages(s.code, s.key, s.m)) this.session.sendInput(m);
  }

  // ⌘ stays held between swipes, so the app switcher stays up and each swipe moves along it; let go a moment later.
  _appSwitch(dir) {
    const send = m => this.session.sendInput(m);
    if (!this.cmdHeld) {
      send({ t: 'k', c: 'MetaLeft', k: 'Meta', d: true, m: META });
      this.cmdHeld = true;
    }
    const m = META | (dir < 0 ? SHIFT : 0);
    if (dir < 0) send({ t: 'k', c: 'ShiftLeft', k: 'Shift', d: true, m });
    send({ t: 'k', c: 'Tab', k: 'Tab', d: true, m });
    send({ t: 'k', c: 'Tab', k: 'Tab', d: false, m });
    if (dir < 0) send({ t: 'k', c: 'ShiftLeft', k: 'Shift', d: false, m: META });
    clearTimeout(this.cmdTimer);
    this.cmdTimer = setTimeout(() => this._releaseCmd(), 1000);
  }

  _releaseCmd() {
    clearTimeout(this.cmdTimer);
    if (!this.cmdHeld) return;
    this.cmdHeld = false;
    this.session.sendInput({ t: 'k', c: 'MetaLeft', k: 'Meta', d: false, m: 0 });
  }

  // --- the keys bar: which keys it has, and the editor for choosing them ---

  _wireKeysBar() {
    const $ = this.$;
    this._renderKeys();
    this._on($('keysEdit'), 'click', () => this._openKeysEditor());
    this._on($('optEditKeys'), 'click', () => this._openKeysEditor());
    this._on($('keysEditorDone'), 'click', () => this._closeKeysEditor());
    this._on($('keysEditor'), 'keydown', e => { if (e.key === 'Escape') { e.preventDefault(); this._closeKeysEditor(); } });
    this._on($('keysReset'), 'click', () => {
      this.prefs.set('keysBar', [...DEFAULT_BAR]);
      this._renderKeys();
      this._renderKeysEditor();
    });
    $('keOwnKey').replaceChildren(...CUSTOM_KEYS.map(([code, , label]) => {
      const o = document.createElement('option');
      o.value = code;
      o.textContent = label;
      return o;
    }));
    this._on($('keOwnAdd'), 'click', () => {
      const m = [...$('keysEditor').querySelectorAll('.ke-own input[type=checkbox]:checked')].reduce((a, i) => a | Number(i.value), 0);
      const c = makeCustom($('keOwnKey').value, m, $('keOwnName').value);
      if (!c) return;
      this._addOwn(c);
      $('keOwnName').value = '';
    });
    this._on($('keTextAdd'), 'click', () => {
      const c = makeSnippet($('keTextBody').value, $('keTextName').value);
      if (!c) return $('keTextBody').focus();
      this._addOwn(c);
      $('keTextBody').value = $('keTextName').value = '';
    });

    // Swipes: two fingers on a touchpad scroll, as on a Mac, unless chosen otherwise; three on a touch screen move
    // between desktops, as three or four do on a Mac trackpad. (A touchpad's three- and four-finger swipes are this
    // computer's own: browsers never see them.)
    const swipeSelect = (id, pref, offLabel) => {
      const sel = $(id);
      sel.replaceChildren(...Object.entries(SWIPE_ACTIONS).map(([v, a]) => {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = v === 'off' ? offLabel : a.label;
        return o;
      }));
      sel.value = this.prefs.get(pref) in SWIPE_ACTIONS ? this.prefs.get(pref) : 'off';
      this._on(sel, 'change', () => this.prefs.set(pref, sel.value));
    };
    swipeSelect('optPadSwipe', 'padSwipe', 'Scroll sideways (as on a Mac)');
    swipeSelect('optSwipe', 'swipe', 'Nothing');
    const noInput = this.guest || !this.inputAllowed;
    $('padSwipeWrap').hidden = !!this.touchFirst || noInput;
    $('swipeWrap').hidden = (!this.touchFirst && !(navigator.maxTouchPoints > 0)) || noInput;

    // This computer's pointer (only with a mouse or touchpad).
    $('hideCursorWrap').hidden = !!this.touchFirst || this.guest;
    this._on($('optHideCursor'), 'change', e => this._setHideCursor(e.target.checked));
    if (this.prefs.get('hideCursor')) this._setHideCursor(true, { note: false });
  }

  // A homemade key or text button: saved, and put on the bar.
  _addOwn(c) {
    this.prefs.set('customKeys', saveCustom([...this.customKeys.filter(x => x.id !== c.id), c]));
    this.prefs.set('keysBar', toggleOnBar(this.bar, c.id, true));
    this._renderKeys();
    this._renderKeysEditor();
  }

  // --- remapping keys: More › Remap keys… ---

  _wireRemap() {
    const $ = this.$;
    this.remap = cleanRemap(this.prefs.get('keyRemap'));
    $('optRemap').hidden = this.guest || !this.inputAllowed;
    this._on($('optRemap'), 'click', () => this._openRemap());
    this._on($('remapDone'), 'click', () => this._closeRemap());
    this._on($('remapEditor'), 'keydown', e => { if (e.key === 'Escape' && !this.remapListen) { e.preventDefault(); this._closeRemap(); } });
    this._on($('remapReset'), 'click', () => this._setRemap({}));
    this._on($('remapAdd'), 'click', () => (this.remapListen ? this._stopRemapListen() : this._listenForRemap()));
    this._renderRemap();
  }

  _setRemap(map) {
    this.remap = cleanRemap(map);
    this.prefs.set('keyRemap', this.remap);
    this.keys?.releaseAll(); // a key held down under the old mapping must not stay down on the Mac
    this._renderRemap();
  }

  _openRemap() {
    this._toggleMenu(false);
    this._renderRemap();
    this.$('remapEditor').hidden = false;
    this.$('remapAdd').focus({ preventScroll: true });
  }

  _closeRemap() {
    this._stopRemapListen();
    if (this.$('remapEditor').hidden) return;
    this.$('remapEditor').hidden = true;
    this.surface.focus({ preventScroll: true });
  }

  // The next key pressed (any key, Esc to give up) is the one to remap; it starts as what it is now.
  _listenForRemap() {
    const b = this.$('remapAdd');
    b.textContent = 'Press the key now (Esc to stop)…';
    b.setAttribute('aria-pressed', 'true');
    this.remapListen = e => {
      if (e.type !== 'keydown' || !e.code || e.code === 'Unidentified') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this._stopRemapListen();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) return;
      const code = ownCode(e.code);
      if (code in this.remap) return this._renderRemap(code);
      const now = keyMap({ swapCtrlCmd: !this.apple && this.prefs.get('swapCtrlCmd') })[code] ?? code;
      const known = MAC_KEYS.some(k => k[0] === now);
      this._setRemap({ ...this.remap, [code]: known ? now : '' });
      this._renderRemap(code);
    };
    window.addEventListener('keydown', this.remapListen, true);
  }

  _stopRemapListen() {
    if (!this.remapListen) return;
    window.removeEventListener('keydown', this.remapListen, true);
    this.remapListen = null;
    const b = this.$('remapAdd');
    b.textContent = 'Add a key: press it on this keyboard';
    b.setAttribute('aria-pressed', 'false');
  }

  _renderRemap(focusCode) {
    // In More, under the button: what's in effect, at a glance.
    const n = Object.keys(this.remap).length;
    this.$('remapSummary').textContent = [!this.apple && this.prefs.get('swapCtrlCmd') ? 'Ctrl acts as \u2318' : '',
      n ? `${n} key${n === 1 ? '' : 's'} remapped` : ''].filter(Boolean).join(' \u00b7 ') || 'Every key is itself on the Mac.';
    const rows = Object.entries(this.remap).map(([from, to]) => {
      const row = document.createElement('div');
      row.className = 'remap-row';
      const name = document.createElement('b');
      name.textContent = ownKeyName(from, { apple: this.apple });
      const arrow = document.createElement('span');
      arrow.textContent = '\u2192';
      arrow.setAttribute('aria-hidden', 'true');
      const sel = document.createElement('select');
      sel.dataset.from = from;
      sel.setAttribute('aria-label', `What ${name.textContent} presses on the Mac`);
      sel.replaceChildren(...MAC_KEYS.map(([code, label]) => {
        const o = document.createElement('option');
        o.value = code;
        o.textContent = label;
        return o;
      }));
      sel.value = to;
      sel.addEventListener('change', () => this._setRemap({ ...this.remap, [from]: sel.value }));
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'ke-x';
      x.textContent = '\u00d7';
      x.setAttribute('aria-label', `Stop remapping ${name.textContent}`);
      x.addEventListener('click', () => {
        const { [from]: _, ...rest } = this.remap;
        this._setRemap(rest);
        this.$('remapAdd').focus({ preventScroll: true });
      });
      row.append(name, arrow, sel, x);
      return row;
    });
    this.$('remapList').replaceChildren(...rows);
    this.$('remapEmpty').hidden = rows.length > 0;
    if (focusCode) this.$('remapList').querySelector(`select[data-from="${focusCode}"]`)?.focus({ preventScroll: true });
  }

  _renderKeys() {
    this.customKeys = cleanCustom(this.prefs.get('customKeys'));
    this.bar = cleanBar(this.prefs.get('keysBar'), this.customKeys);
    this.$('keysList').replaceChildren(...this.bar.map(id => {
      const s = findShortcut(id, this.customKeys);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'key' + (s.label.length > 2 ? ' wide' : '');
      b.dataset.key = id;
      b.textContent = s.label;
      b.title = s.title;
      if (s.title !== s.label) b.setAttribute('aria-label', s.title);
      return b;
    }));
  }

  _openKeysEditor() {
    this._toggleMenu(false);
    const bar = this.$('keysBar');
    bar.hidden = false;
    this.$('tbKeys').setAttribute('aria-pressed', 'true');
    this._renderKeysEditor();
    this.$('keysEditor').hidden = false;
    this.$('keysEditorDone').focus({ preventScroll: true });
  }

  _closeKeysEditor() {
    const ed = this.$('keysEditor');
    if (ed.hidden) return;
    ed.hidden = true;
    this.surface.focus({ preventScroll: true });
  }

  _renderKeysEditor() {
    const on = new Set(this.bar);
    const choice = (s, extra) => {
      const label = document.createElement('label');
      label.className = 'ke-item';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = on.has(s.id);
      box.addEventListener('change', () => {
        this.prefs.set('keysBar', toggleOnBar(this.bar, s.id, box.checked));
        this._renderKeys();
      });
      const b = document.createElement('b');
      b.textContent = s.label;
      const t = document.createElement('span');
      t.textContent = s.title === s.label ? '' : s.title;
      label.append(box, b, t);
      if (extra) label.append(extra);
      return label;
    };
    const groups = [];
    for (const g of [...GROUPS, 'Yours']) {
      const items = g === 'Yours' ? this.customKeys : CATALOG.filter(s => s.group === g);
      if (!items.length) continue;
      const fs = document.createElement('fieldset');
      const lg = document.createElement('legend');
      lg.textContent = g === 'Yours' ? 'Your own' : g;
      fs.append(lg);
      if (g === 'Function keys') {
        const all = document.createElement('button');
        all.type = 'button';
        all.className = 'btn small quiet ke-all';
        const every = FUNCTION_KEYS.every(id => on.has(id));
        all.textContent = every ? 'Take F1–F12 off' : 'Put all of F1–F12 on';
        all.addEventListener('click', () => {
          let bar = this.bar;
          for (const id of FUNCTION_KEYS) bar = toggleOnBar(bar, id, !every);
          this.prefs.set('keysBar', bar);
          this._renderKeys();
          this._renderKeysEditor();
        });
        fs.append(all);
      }
      for (const s of items) {
        let extra;
        if (g === 'Yours') {
          extra = document.createElement('button');
          extra.type = 'button';
          extra.className = 'ke-x';
          extra.textContent = '×';
          extra.setAttribute('aria-label', `Remove ${s.label}`);
          extra.addEventListener('click', e => {
            e.preventDefault();
            this.prefs.set('customKeys', saveCustom(this.customKeys.filter(x => x.id !== s.id)));
            this.prefs.set('keysBar', toggleOnBar(this.bar, s.id, false));
            this._renderKeys();
            this._renderKeysEditor();
          });
        }
        fs.append(choice(s, extra));
      }
      groups.push(fs);
    }
    this.$('keysGroups').replaceChildren(...groups);
  }

  _showToolbar() {
    this.root.classList.add('tb-on');
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this._hideToolbar(), HIDE_AFTER_MS);
  }

  _hideToolbar(now = false) {
    const tb = this.$('toolbar');
    const busy = !now && (!this.$('moreMenu').hidden || tb.matches(':hover') || tb.contains(document.activeElement));
    if (busy) {
      this.hideTimer = setTimeout(() => this._hideToolbar(), HIDE_AFTER_MS);
      return;
    }
    this.root.classList.remove('tb-on');
  }

  _toolbarKey(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    this._toggleMenu(false);
    this.surface.focus({ preventScroll: true });
  }

  _ownShortcut(e) {
    if (e.key === 'Escape') this.escSeen = performance.now(); // (see _lostCapture)
    if (this.over) return;
    // A hidden pointer comes back with Esc twice (the first Esc still goes to the Mac).
    if (e.key === 'Escape' && !e.repeat && this.root.classList.contains('nocursor') && !this.pointer?.locked) {
      if (e.timeStamp - (this.lastEsc ?? -Infinity) < DOUBLE_ESC_MS) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.lastEsc = null;
        this._setHideCursor(false);
        return;
      }
      this.lastEsc = e.timeStamp;
    }
    // Perch's own shortcuts (Settings > Controls; Ctrl+Alt+Shift+T and +S until changed). Not while one is being
    // recorded there.
    if (this.hotkeyListen) return;
    const combo = comboOf(e);
    const h = combo && hotkeysOf(this.prefs.get('hotkeys')).find(x => x.combo === combo);
    if (!h || (this.guest && h.to !== 'act:toolbar')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) this._runBinding(h.to);
  }

  _activity(e) {
    // The first touch or click after the toolbar went away shouldn't bring it back (it would cover what you tapped).
    if (e?.type === 'pointerdown') this._toggleMenu(false);
  }

  // --- the phone keyboard button ---

  // Always on screen on touch devices (the toolbar, with its own keyboard button, tucks itself away). Its invisible
  // text box takes the tap itself, so the phone sees a tap on a real text field and opens its keyboard; a tap while
  // the keyboard is open closes it. The special keys (⌘, Esc, arrows…) come up with the keyboard.
  _wireKeyboardButton() {
    const fab = this.$('kbdFab'), box = this.$('softkbd'), bar = this.$('keysBar'), keysBtn = this.$('tbKeys');
    // The keys and the keyboard go together: opening the keyboard brings the keys, and closing it, however that is
    // done, puts both away. On their own the keys have a keyboard button (keysType) and a way out (keysClose). It used
    // to depend on which had been opened first.
    let keep = false;
    const type = this.$('keysType'), shut = this.$('keysClose');
    type.hidden = shut.hidden = !this.touchFirst;
    this._on(type, 'click', () => {
      if (document.activeElement !== box) { this.keys.showSoftKeyboard(); return; }
      keep = true; // the keys stay
      box.blur();
    });
    this._on(shut, 'click', () => {
      box.blur();
      bar.hidden = true;
      keysBtn.setAttribute('aria-pressed', 'false');
      this._closeKeysEditor();
      this.surface.focus({ preventScroll: true });
    });
    const closeIfOpen = e => {
      if (document.activeElement !== box) return;
      e.preventDefault();
      box.blur();
    };
    this._on(box, 'touchstart', closeIfOpen, { passive: false });
    this._on(box, 'mousedown', closeIfOpen);
    this._on(box, 'focus', () => {
      // Opened by itself for a text box on the Mac, or by hand with this button.
      this.autoKeyboard = this.openingAuto === true;
      this.openingAuto = false;
      if (!this.autoKeyboard) this._keyboardKnown();
      this._inviteKeyboard(null);
      fab.classList.add('open');
      fab.setAttribute('aria-label', 'Hide the keyboard');
      // (One that opened by itself, for a text box on the Mac, leaves keys that were there already.)
      keep = this.autoKeyboard && !bar.hidden;
      bar.hidden = false;
      type.setAttribute('aria-pressed', 'true');
      type.setAttribute('aria-label', 'Hide the keyboard, keep the keys');
      keysBtn.setAttribute('aria-pressed', 'true');
    });
    this._on(box, 'blur', () => {
      fab.classList.remove('open');
      fab.setAttribute('aria-label', 'Show the keyboard');
      type.setAttribute('aria-pressed', 'false');
      type.setAttribute('aria-label', 'Show the keyboard');
      if (!keep) {
        bar.hidden = true;
        keysBtn.setAttribute('aria-pressed', 'false');
      }
      keep = false;
    });
    this._syncKeyboardButton();
  }

  // The Mac says whether the last tap left it waiting for typing. Bring the keyboard up for a text box (where the
  // browser lets a page do that), or invite a tap on the keyboard button (iPhones and iPads only open it for a tap);
  // put it away again after a tap elsewhere, if it came up by itself.
  _textFocus(editable, secure) {
    if (!this.touchFirst || !this.inputAllowed || this.over) return;
    const box = this.$('softkbd');
    if (!editable) {
      if (!this.status.locked) this._inviteKeyboard(null);
      if (this.autoKeyboard && document.activeElement === box) this.keys.hideSoftKeyboard();
      return;
    }
    if (document.activeElement === box) return;
    if (canOpenKeyboardNow()) {
      this.openingAuto = true;
      this.keys.showSoftKeyboard();
      if (document.activeElement === box) return;
      this.openingAuto = false;
    }
    // Once: on an iPhone this came up at every tap in a text box, long after it was known (December 2026).
    if (this.knowsKeyboard) return;
    this._keyboardKnown();
    this._inviteKeyboard(secure ? 'Tap to type the password' : 'Tap to type');
  }

  _keyboardKnown() {
    this.knowsKeyboard = true;
    if (!this.prefs.get('kbdNoted')) this.prefs.set('kbdNoted', true);
  }

  _inviteKeyboard(text, { stay = false } = {}) {
    const fab = this.$('kbdFab');
    clearTimeout(this.inviteTimer);
    fab.classList.toggle('invite', !!text && !fab.hidden);
    this.$('kbdFabLabel').textContent = text ?? '';
    if (text && !stay) this.inviteTimer = setTimeout(() => this._inviteKeyboard(null), 8000);
  }

  _syncKeyboardButton() {
    const fab = this.$('kbdFab');
    fab.hidden = !(this.touchFirst && this.inputAllowed);
    // Locked: typing the password is the next thing to do.
    if (!fab.hidden && this.status.locked && document.activeElement !== this.$('softkbd')) {
      this._inviteKeyboard('Tap to type the password', { stay: true });
    }
    if (fab.hidden && document.activeElement === this.$('softkbd')) this.$('softkbd').blur();
  }

  // --- full screen ---

  _toggleFullscreen() {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      (d.exitFullscreen || d.webkitExitFullscreen).call(d)?.catch?.(() => {});
      return;
    }
    const el = this.root;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    Promise.resolve(req?.call(el, { navigationUI: 'hide' })).then(() => {
      // In full screen Chrome and Edge can pass every key to the page, even ⌘W and Esc (Keyboard Lock API). Then Esc
      // no longer lets go of a captured mouse either: it goes to the Mac, and holding it down lets go.
      navigator.keyboard?.lock?.().then(() => {
        this.keysLocked = !!(document.fullscreenElement || document.webkitFullscreenElement);
        this._captureTitle();
      }, () => {});
    }, () => {});
  }

  _fullscreenChanged() {
    const full = !!(document.fullscreenElement || document.webkitFullscreenElement);
    const b = this.$('tbFull');
    setIcon(b, full ? 'fullscreen-exit' : 'fullscreen');
    b.setAttribute('aria-label', full ? 'Leave full screen' : 'Full screen');
    b.title = full ? 'Leave full screen' : 'Full screen';
    if (!full) {
      navigator.keyboard?.unlock?.();
      this.keysLocked = false;
      this._captureTitle();
    }
    this.setView(this.view);
  }

  // --- small helpers ---

  _on(el, type, fn, opts) {
    el.addEventListener(type, fn, opts);
    this.listeners.push([el, type, fn, opts]);
  }

  _every(ms, fn) { this.timers.push(setInterval(fn, ms)); }

  _clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}

// Whether this browser will open its on-screen keyboard for a text field focused by the page itself, now: only just
// after the person touched the screen, and never on iPhones and iPads (they insist on a tap on the field itself).
function canOpenKeyboardNow() {
  return !onlyAtATap() && navigator.userActivation?.isActive === true;
}

// A Blob as base64 (no data: prefix).
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// Outside full screen (and in Safari and Firefox even there) the browser keeps shortcuts like ⌘W, Ctrl+W and Ctrl+Tab
// for itself: no page can have them. Chrome and Edge pass them on in full screen (Keyboard Lock API).
function browserKeysNote(apple, there) {
  const keys = apple ? '⌘W, ⌃Tab and the like' : 'Ctrl+W, Ctrl+Tab and the like';
  if (!navigator.keyboard?.lock) return `This browser keeps ${keys} for itself; in Chrome or Edge, full screen sends them to ${there}.`;
  return `Outside full screen the browser keeps ${keys} for itself; in full screen they go to ${there}.`;
}
