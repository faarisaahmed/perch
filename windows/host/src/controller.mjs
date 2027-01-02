// The host controller: the one object that knows everything about Roost on this PC and can change it. The Control
// Center (the Setup page, src/setup-server.mjs), the tray menu (via the app's 'menu' events) and the tests all go
// through it.
//
// It owns the sessions: it creates them for signaling, picks the one signed-in viewer that gets the picture, feeds
// that viewer the app's video and sound, and passes that viewer's (already checked) input to the app. All methods
// may be async; errors are thrown as Error with a plain-language message safe to show the user.
import { QUALITY, DEFAULT_QUALITY, PAIR_TTL_MS, AUTH_TIMEOUT_MS, APP_ORIGIN } from '../../site/js/shared/proto.js';
import { newMacName as makeMacName, suggestPassword } from './names.mjs';
import { normalizeMacName, CUSTOM_MAC_NAME_RE } from '../../site/js/shared/rendezvous.js';
import { HostPeer, ensureDtlsIdentity } from './rtc.mjs';
import { Session } from './session.mjs';
import { Relay } from './relay.mjs';
import { WorkerRelay, WsPeer, openEarly } from './wsrelay.mjs';
import { roomUrl, roomAuth, relayBroker } from '../../site/js/shared/wsrelay.js';
import { Signaling } from './signaling.mjs';
import { StunAddress } from './stun.mjs';
import { silentLog } from './log.mjs';

// Where a relay (core/relay, shared with Perch) serves Roost's sign-in page: Perch's website is at its root.
const RELAY_SITE_PATH = '/windows/connect';

// How long the first picture waits for the viewer to say how big its screen is (see _firstCapture).
export const FIRST_VIEW_WAIT_MS = 400;

const ACTIVITY_SHOWN = 50;
const ECHO_KEEP = 500;
// How long the viewer's choice to hide the computer outlives a connection (see setHidden).
const HIDE_KEPT_MS = 5 * 60_000;
const BYE_TEXT = {
  'signed-in-elsewhere': 'another device signed in', paused: 'Roost was paused', quit: 'Roost quit', idle: 'no input for a while',
  removed: 'the device was removed', disconnected: 'disconnected', bye: 'the viewer left', denied: 'sign-in refused',
};
const CAPTURE_ERRORS = ['no-screen-permission', 'capture-failed'];
const MAX_GUESTS = 3;
const GUEST_WHOLE_MS = 2500;
// Finishing updates by itself (tick()): only once nobody has been connected, signing in, pairing or holding a guest
// link for this long; a restart that didn't take isn't tried again for the same version for half an hour, an update
// for six hours.
export const IDLE_BEFORE_AUTO_MS = 2 * 60 * 1000;
const AUTO_RESTART_RETRY_MS = 30 * 60 * 1000;
const AUTO_UPDATE_RETRY_MS = 6 * 60 * 60 * 1000;
// How long an update started here counts as running: the script downloads about 40 MB, unpacks it, waits up to half a
// minute for Roost to close and starts it again. A click on Update meanwhile doesn't start a second one.
export const UPDATE_RUNNING_MS = 5 * 60 * 1000;
// How often to ask GitHub for a new version: daily, or every six hours when Roost may update itself.
const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const AUTO_UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const UPDATE_ASK_AGAIN_MS = 20 * 60 * 1000; // after a check that got no answer

// The website's address as people type it, for the "Ready" line: just-rice.github.io/perch/windows.

const str = (v, max = 80) => (typeof v === 'string' ? v.slice(0, max) : null);

const publicDevice = d => ({ id: d.id, label: d.label, createdAt: d.createdAt ?? null, lastUsedAt: d.lastUsedAt ?? null });

function cleanDisplays(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(d => d && Number.isFinite(d.id)).slice(0, 16).map(d => ({
    id: d.id,
    name: typeof d.name === 'string' ? d.name.slice(0, 64) : `Display ${d.id}`,
    width: Number.isFinite(d.width) ? d.width : 0,
    height: Number.isFinite(d.height) ? d.height : 0,
    main: !!d.main,
    // Where it sits in the arrangement (top-left corner, points); older apps don't say.
    ...(Number.isFinite(d.x) && Number.isFinite(d.y) ? { x: d.x, y: d.y } : {}),
  }));
}

function cleanOutputs(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(d => d && typeof d.uid === 'string' && d.uid && d.uid.length <= 200).slice(0, 32).map(d => ({
    uid: d.uid, name: typeof d.name === 'string' ? d.name.slice(0, 80) : d.uid, main: !!d.main,
  }));
}

// What the app says about the windows on screen, trimmed to what a viewer's picker needs.
function cleanWindows(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(w => w && Number.isInteger(w.id) && w.id > 0).slice(0, 40).map(w => ({
    id: w.id,
    app: typeof w.app === 'string' ? w.app.slice(0, 80) : '',
    title: typeof w.title === 'string' ? w.title.slice(0, 160) : '',
    width: Number.isFinite(w.width) ? w.width : 0,
    height: Number.isFinite(w.height) ? w.height : 0,
  }));
}

// What a capture is, without what the running encoder can be told (bitrate, detail cap).
const DISPLAY_AGAIN_MS = 1500;
const LIMIT_DISPLAY_MS = 15_000; // how long the display guests are limited to may be missing before their link is over
// (Sound levels are told to the app by themselves.)
const captureKey = ({ kbps, maxQp, speakers, stream, ...rest }) => rest;
const encoderKbps = session => session.media?.encodeKbps ?? session.media?.bitrate.target;

export class Controller {
  constructor({ config, store, auth, rendezvous, app, log = silentLog(), updater = null, now = () => Date.now(),
    authTimeoutMs = AUTH_TIMEOUT_MS, relay = null }) {
    Object.assign(this, { config, store, auth, rendezvous, app, log, updater, now, authTimeoutMs });
    this.signaling = new Signaling({ rendezvous, hub: this, log: log.child('rendezvous'), now });
    this.stun = new StunAddress({ iceServers: config?.iceServers, now });
    this.relay = relay ?? new Relay({ store, log: log.child('relay'), now });
    this.workerRelay = new WorkerRelay({ store, log: log.child('worker-relay'), now, allowLocal: !!config?.test,
      ...(config?.relayFetch ? { fetchImpl: config.relayFetch } : {}) });
    this.sessions = new Set();
    this.active = null;
    this.asksFocus = true; // what the app does until it is told otherwise (focusWanted)
    this.guests = new Set();   // signed-in guests (view only), besides the one active viewer
    this.staysHidden = false;  // black and silent after its session ended (the hideStay setting)
    this.hideNow = null;       // the viewer's own choice to hide the PC (black screen, no sound): true, false, or null for
                               // the settings as they are (setHidden)
    this.hideFailed = false;   // the app could not black out the screen
    this.hideLeftAt = -Infinity; // when the session that chose it ended
    this.guestTimer = null;
    // {display, window} the owner was showing when they left: whoever holds the guest link sees no more until they are back.
    this.guestLimit = null;
    this.listeners = new Set();
    this.changeQueued = false;
    this.started = false;
    this.fatal = null;
    this.setupUrl = null;
    this.update = null;
    this.onQuit = () => {};
    // What the app has told us (HELLO and events).
    this.appInfo = null;
    this.permissions = { screen: false, accessibility: false };
    // Windows: whether roost.exe runs as administrator (so it can control admin apps and see UAC prompts), whether the
    // "highest privileges" scheduled task that starts it that way is registered, and why turning it on last failed.
    this.elevationState = { elevated: false, task: false, error: null };
    this.lockScreenState = { on: false, error: null }; // the helper that shows a locked PC and types there
    this.displays = [];
    this.audioOutputs = [];    // the PC's sound outputs, as the app lists them
    this.loginItemState = { on: false, status: 'unknown' };
    this.locked = false;
    this.capture = null;
    this.captureOn = false;
    this.inputEcho = [];
    this.pairTimer = null;
    // Finishing updates (see tick()). installDir: the folder roost.exe is installed in (ROOST_INSTALL_DIR; main.mjs
    // sets it, null in a development run). installed: {version} of the copy on disk when it isn't the version running.
    this.installDir = null;
    this.installed = null;
    this.lastBusyAt = now();
    this.lastUpdateCheckAt = null;
    this.updateAnswered = true;
    this.maintenanceTimer = null;
  }

  // Connects the signaling topics for the current identity. Call once the store and auth are ready.
  async start() {
    await this.signaling.setHost(this.store.hostId, this.store.sigKey);
    await this._applyListening();
    this.relay.warm(); // fetch relay logins now, so the first viewer's offer doesn't wait for them
    this.workerRelay.warm();
    this.stun.start();
    this._useRelayBroker();
    this._keepOwnRelaySite();
    this.started = true;
    this._changed();
  }

  // The version viewers and the update check see is the app's (HELLO), or what the app put in our environment.
  get hv() { return this.appInfo?.version ?? this.config.appVersion ?? this.config.version; }

  // --- change notification ---

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Coalesces bursts of changes into one notification.
  _changed() {
    if (this.changeQueued) return;
    this.changeQueued = true;
    setImmediate(() => {
      this.changeQueued = false;
      for (const fn of [...this.listeners]) {
        try { fn(); } catch (e) { this.log.error('change listener failed:', e); }
      }
    });
  }

  // --- state ---

  stateName() {
    if (this.fatal) return 'error';
    if (!this.started) return 'starting';
    if (this.active) return 'connected';
    if (this.store.settings.paused) return 'paused';
    if (this.rendezvous.connectedCount === 0) return 'offline';
    if ((this.store.authenticatorNeeded && !this.store.config.totp.set) || !this.hasWayIn()) return 'needs-setup';
    return 'ready';
  }

  // Someone can sign in: a paired device, or the backup sign-in (on, with its password set). Someone who only ever
  // signs in the backup way has finished setting up, paired device or not.
  hasWayIn() {
    const s = this.store;
    return s.devices.length > 0 || (!!s.settings.backupOn && !!s.config.backup.record);
  }

  stateText(state = this.stateName()) {
    switch (state) {
      case 'error': return this.fatal;
      case 'starting': return 'Starting…';
      case 'connected': return `${this.active.label} is connected`;
      case 'paused': return 'Paused: nobody can connect';
      case 'offline': return 'Offline: can’t reach the internet. Retrying…';
      case 'needs-setup': return this.store.authenticatorNeeded && !this.store.config.totp.set ? 'Finish setting up: add Roost to your authenticator app'
        : 'Finish setting up: pair a phone or computer';
      default: return 'Ready to connect';
    }
  }

  state() {
    const s = this.store;
    const state = this.stateName();
    const a = this.active;
    return {
      version: this.hv,
      macName: s.macName,
      state,
      stateText: this.stateText(state),
      rendezvous: this.rendezvous.status(),
      permissions: { ...this.permissions },
      displays: this.displays.map(d => ({ ...d })),
      settings: { ...s.settings },
      loginItem: { on: !!this.loginItemState.on, status: this.loginItemState.status ?? 'unknown' },
      totp: { set: !!s.config.totp.set, setAt: s.config.totp.setAt ?? null },
      backup: { set: !!s.config.backup.record, on: !!s.settings.backupOn, setAt: s.config.backup.setAt ?? null },
      relay: this.relay.state(),
      workerRelay: this.workerRelay.state(),
      audioOutputs: this.audioOutputs.map(d => ({ ...d })),
      devices: s.devices.map(d => ({ ...publicDevice(d), site: this.auth.deviceRpId(d) })),
      sites: this.auth.sites().map(x => ({ origin: x.origin, url: x.url, builtIn: !!x.builtIn, addedAt: x.addedAt ?? null,
        primary: x.origin === this.auth.primarySite.origin, official: x.origin === APP_ORIGIN })),
      pairing: this.auth.pairingInfo(),
      guest: (g => g ? { ...g, watching: this.guests.size } : null)(this.auth.guestInfo()),
      session: a ? { viewer: a.label, route: a.route, since: new Date(a.signedInAt).toISOString(), deviceId: a.deviceId,
        transport: a.transport, path: a.path ?? null } : null,
      activity: s.config.log.slice(-ACTIVITY_SHOWN).reverse(),
      update: this.update,
      soundTap: !!this.appInfo?.soundTap,
      app: this.appState(),
      // sameSigner is always true on Windows (nothing there is tied to who signed the app); kept for the page.
      restart: this.installed ? { version: this.installed.version, running: this.hv, sameSigner: true,
        autoAfterMs: IDLE_BEFORE_AUTO_MS } : null,
      test: !!this.config.test,
    };
  }

  // What the tray shows (the 'status' command).
  statusCommand() {
    const state = this.stateName();
    return {
      state, text: this.stateText(state), macName: this.store.macName, setupUrl: this.setupUrl,
      settings: { ...this.store.settings }, ...(this.update ? { update: this.update } : {}),
      ...(this.installed ? { restart: { version: this.installed.version } } : {}),
    };
  }

  // What the Control Center shows about the app and the PC: {os, osVersion, arch, elevated, elevatedTask, features,
  // elevationError}. Before the app's HELLO everything is null (elevated and elevatedTask false).
  appState() {
    const a = this.appInfo;
    return {
      os: a?.os ?? null, osVersion: a?.osVersion ?? null, arch: a?.arch ?? null,
      elevated: !!this.elevationState.elevated, elevatedTask: !!this.elevationState.task,
      features: a ? { ...a.features } : null,
      elevationError: this.elevationState.error,
      lockScreen: this.lockScreenState.on, lockScreenError: this.lockScreenState.error,
    };
  }

  // The privacy curtain needs the app to keep its black windows out of the picture (Windows 10 2004+). An app that
  // doesn't say (Perch's Mac app, older builds) can.
  get curtainAvailable() { return this.appInfo?.features?.curtain !== false; }

  setSetupUrl(url) { this.setupUrl = url; this._changed(); }
  setFatal(text) { this.fatal = text; this._changed(); }

  // --- the app ---

  // The app's HELLO. roost.exe says {os: "windows", osVersion, arch, permissions.elevated, features}; Perch's Mac app
  // (and the tests written for it) says {macos} instead, which is still understood.
  handleHello(h) {
    const f = h.features && typeof h.features === 'object' ? h.features : {};
    const mac = typeof h.macos === 'string' && h.os === undefined;
    this.appInfo = {
      app: String(h.app ?? ''), version: typeof h.version === 'string' ? h.version : null,
      os: mac ? 'macos' : str(h.os, 20), osVersion: mac ? str(h.macos, 40) : str(h.osVersion, 40),
      arch: str(h.arch, 20), synthetic: !!h.synthetic, soundTap: h.soundTap === true,
      features: {
        // Only a plain false turns the curtain off: an app that doesn't say has one.
        curtain: f.curtain !== false,
        encoder: str(f.encoder, 80),
        elevatedTask: f.elevatedTask === true,
      },
    };
    if (h.permissions) this.permissions = { screen: !!h.permissions.screen, accessibility: !!h.permissions.accessibility };
    this.elevationState = { elevated: h.permissions?.elevated === true, task: f.elevatedTask === true, error: null };
    this.lockScreenState = { on: f.lockScreen === true, error: null };
    this.displays = cleanDisplays(h.displays);
    if (h.loginItem && typeof h.loginItem === 'object') this.loginItemState = { on: !!h.loginItem.on, status: String(h.loginItem.status ?? 'unknown') };
    const a = this.appInfo;
    this.log.info(`app ${a.app} ${a.version} on ${a.os ?? 'an unknown system'} ${a.osVersion ?? ''}${a.arch ? ` (${a.arch})` : ''}` +
      `${this.elevationState.elevated ? ', as administrator' : ''}${a.features.encoder ? `, encoder ${a.features.encoder}` : ''}` +
      `${a.synthetic ? ' (synthetic)' : ''}`);
    // The owner chose the curtain on a PC that can't keep it out of the picture (or a newer app can't any more).
    if (this.store.settings.curtain && !this.curtainAvailable) this.log.warn('the privacy curtain is on but this PC can\'t hide it from the picture; it stays down');
    // Black and silent since a session of the host before this one.
    this.staysHidden = h.hidden === true;
    // The app starts with everything off; apply what the user chose.
    this.asksFocus = true;
    this.focusWanted();
    this.app.command('keep-awake', { on: !!this.store.settings.keepAwake });
    this.app.command('login-item', { on: !!this.store.settings.loginItem });
    this._changed();
  }

  handleEvent(ev) {
    switch (ev.e) {
      case 'permissions': {
        const hadScreen = this.permissions.screen;
        this.permissions = { screen: !!ev.screen, accessibility: !!ev.accessibility };
        // (macOS) Screen Recording was just allowed while someone is waiting for a picture: start it now.
        if (!hadScreen && this.permissions.screen && this.active) this._sendCapture(this.active);
        this.active?.sendStatus();
        break;
      }
      case 'displays': {
        const before = this.displays;
        this.displays = cleanDisplays(ev.displays);
        this._limitDisplay();
        // Another resolution or scaling for the one being shown, or moved in the arrangement: captured anew. (The picture was the old
        // size's part of it, or squeezed into the old shape, and clicks landed beside what was clicked.)
        // Also when it is back after a moment without it: the app gave up on it, and guests by themselves stayed without a picture.
        if (this.leader && this.captureOn) {
          const at = l => { const d = l.find(d => d.id === this.leader.display); return d && [d.x, d.y, d.width, d.height].join(); };
          const now = at(this.displays);
          if (now ? now !== at(before) : !this.active && this.leader.window && !before.length && this.displays.length) this._sendCapture(this.leader);
        }
        if (this.active) {
          // The display being shown was unplugged: carry on with the main one instead of a frozen picture.
          if (!this.hasDisplay(this.active.display)) {
            this.active.display = this._display(null).id;
            this._sendCapture(this.active);
          }
          this.active.sendStatus({ displays: this.displays.map(d => ({ ...d })), display: this.active.display });
        }
        break;
      }
      case 'capture-started':
        this.capture = {
          display: ev.display, width: ev.width | 0, height: ev.height | 0, fps: ev.fps | 0,
          window: Number.isInteger(ev.window) && ev.window > 0 ? ev.window : null,
          pointer: ev.pointer !== false,
        };
        if (this.capture.pointer) this.active?.sendPointerShape(null);
        this.active?.captureThere();
        this.active?.sendStatus();
        break;
      case 'pointer-shape':
        this.active?.sendPointerShape(ev);
        return; // (nothing Setup or the menu shows, 30 times a second)
      case 'pointer-at':
        this.active?.sendPointerAt(ev.x, ev.y);
        return;
      case 'windows':
        // The answer to a viewer's "which windows are there?": only for the owner's own viewer, if still here.
        if (this.windowAsker && this.windowAsker === this.active) this.windowAsker.sendWindows(cleanWindows(ev.list));
        this.windowAsker = null;
        break;
      case 'window-gone': {
        // The window being shown was closed or put away. With a guest link out the app shows nothing then (only), and that
        // was it for the link: whoever has it was to see that window and no more. (They got the whole screen, until January
        // 2027, also while the owner's connection was dead and nobody knew yet.) The owner gets the whole display.
        const own = !!this.active && this.active.window === ev.window;
        if (own) this.active.window = null;
        if (own ? this.auth.guestInfo() : !this.active && this.guestLimit?.window === ev.window) this.guestStop('window-gone').catch(() => {});
        if (own && this.lastCapture?.only) this._sendCapture(this.active);
        break;
      }
      case 'display-gone':
        this._limitDisplay();
        // Still in the list: gone for less time than the app takes to tell. Asked for again in a moment.
        if (!this.active && this.leader && this.hasDisplay(ev.display)) {
          clearTimeout(this.againTimer);
          this.againTimer = setTimeout(() => {
            if (!this.active && this.leader?.display === ev.display && this.captureOn && this.hasDisplay(ev.display)) this._sendCapture(this.leader);
          }, DISPLAY_AGAIN_MS);
          this.againTimer.unref?.();
        }
        break;
      case 'window-fit':
        this.active?.sendFit(ev.ok === true);
        break;
      case 'clipboard':
        if (this.clipAsker && this.clipAsker === this.active) {
          this.clipAsker.sendClip(ev.text, ev.ok === true && typeof ev.text === 'string',
            { image: typeof ev.image === 'string' ? ev.image : null, auto: ev.auto === true });
        }
        this.clipAsker = null;
        break;
      case 'clipboard-changed':
        // Something was copied on the PC: a viewer that asked for it gets it straight away.
        if (this.active && !this.active.guest && this.active.clipSync) {
          this.clipAsker = this.active;
          this.app.command('clipboard-get', { images: true, auto: true });
        }
        break;
      case 'clipboard-set':
        this.active?.sendClipSet(ev.ok === true);
        break;
      case 'film':
        // Everything on the screen began to move (or no longer does).
        if (ev.on === true) this.leader?.film?.();
        break;
      case 'text-focus':
        // A click just put the PC's focus in a text box (or out of one): a phone can bring up its keyboard.
        this.active?.sendTextFocus(ev.editable === true, ev.secure === true);
        break;
      case 'audio-outputs':
        // Where the viewer's voice can be played: the PC's sound outputs, for the picker in Setup.
        this.audioOutputs = cleanOutputs(ev.list);
        this._changed();
        break;
      case 'mic':
        // The app couldn't play the microphone (no such output any more): tell the viewer it is off.
        if (ev.ok === false && this.active?.micOn) {
          this.active.micOn = false;
          this.active.sendMic(false, typeof ev.error === 'string' ? ev.error.slice(0, 200) : undefined);
        }
        break;
      case 'capture-stopped':
        this.capture = null;
        break;
      case 'capture-error': {
        const code = CAPTURE_ERRORS.includes(ev.code) ? ev.code : 'capture-failed';
        this.log.warn(`capture error: ${code} ${ev.message ?? ''}`);
        this.active?.sendError(code, typeof ev.message === 'string' ? ev.message.slice(0, 200) : 'The PC could not capture the screen.');
        break;
      }
      case 'curtain': {
        // Esc three times at the PC: whoever is there has its screen and sound back, and the viewer knows.
        if (ev.lifted === true) {
          this.hideNow = this.active ? false : null; // (with nobody connected, the setting decides next time)
          this.staysHidden = false;
          this._applyHide();
          this.log.info('hidden: shown again from the PC itself');
          break;
        }
        const failed = ev.requested === true && ev.up !== true && ev.test !== true;
        if (failed === this.hideFailed) return;
        this.hideFailed = failed;
        if (failed) this.log.warn('hidden: the app could not black out the screen');
        this.active?.sendStatus({ hide: this.hidden() });
        break;
      }
      case 'lock':
        if (this.locked && !ev.locked) this.lockDue = false; // somebody is at it
        this.locked = !!ev.locked;
        this.active?.sendStatus();
        break;
      case 'elevation': {
        // After HELLO, and in answer to the 'elevation' command (then with ok, and error when it failed: the owner
        // said no to Windows' prompt, or the task couldn't be registered).
        const was = this.elevationState;
        const failed = ev.ok === false;
        this.elevationState = {
          elevated: ev.elevated === true, task: ev.task === true,
          error: failed ? (str(ev.error, 200) || 'Windows didn’t allow it.') : null,
        };
        if (this.appInfo) this.appInfo.features.elevatedTask = this.elevationState.task;
        if (failed) this.log.warn(`control admin apps: ${this.elevationState.error}`);
        if (ev.ok === true && was.task !== this.elevationState.task) {
          this.store.activity('settings', this.elevationState.task ? 'Control admin apps turned on' : 'Control admin apps turned off');
        }
        break;
      }
      case 'lock-screen': {
        // In answer to the 'lock-screen' command: the helper is there now, or isn't.
        const on = ev.on === true;
        if (ev.ok === true && on !== this.lockScreenState.on) {
          this.store.activity('settings', on ? 'Unlocking this PC from your devices turned on' : 'Unlocking this PC from your devices turned off');
        }
        this.lockScreenState = { on, error: ev.ok === true ? null : (str(ev.error, 200) || 'Windows didn’t allow it.') };
        if (ev.ok !== true) this.log.warn(`lock screen helper: ${this.lockScreenState.error}`);
        this.active?.sendStatus();
        break;
      }
      case 'login-item':
        this.loginItemState = { on: !!ev.on, status: String(ev.status ?? 'unknown'), ...(ev.error ? { error: String(ev.error) } : {}) };
        if (ev.error) this.log.warn(`login item: ${ev.error}`);
        break;
      case 'menu':
        this._menu(ev.action).catch(e => this._notify('Roost', e.message));
        return;
      case 'input-echo':
        if (this.config.test) {
          // `at` (when the app got it, wall-clock ms) rides along for a latency bench.
          this.inputEcho.push(Number.isFinite(ev.at) ? { ...ev.ev, at: ev.at } : ev.ev);
          if (this.inputEcho.length > ECHO_KEEP) this.inputEcho.splice(0, this.inputEcho.length - ECHO_KEEP);
        }
        return;
      case 'log': {
        const lvl = ['debug', 'info', 'warn', 'error'].includes(ev.level) ? ev.level : 'info';
        this.log[lvl](`app: ${String(ev.message ?? '').slice(0, 2000)}`);
        return;
      }
      default:
        this.log.debug(`app event ${ev.e} ignored`);
        return;
    }
    this._changed();
  }

  // Media from the app goes to the signed-in viewer only, and only once it is signed in.
  handleVideo(frame) {
    if (this.active?.signedIn) this.active.pushVideo(frame);
    for (const g of this.guests) g.pushVideo(frame);
  }
  handleAudio(frame) {
    if (this.active?.signedIn) this.active.pushAudio(frame);
    for (const g of this.guests) g.pushAudio(frame);
  }

  _notify(title, body) { this.app.command('notify', { title, body }); }

  async _menu(action) {
    switch (action) {
      case 'pause': return this.updateSettings({ paused: true });
      case 'resume': return this.updateSettings({ paused: false });
      case 'disconnect': return this.disconnect();
      case 'backup-on':
        if (!this.store.config.backup.record) {
          this._notify('Backup sign-in', 'Choose a backup password in the Control Center first.');
          if (this.setupUrl) this.app.command('open-url', { url: this.setupUrl });
          return;
        }
        return this.updateSettings({ backupOn: true });
      case 'backup-off': return this.updateSettings({ backupOn: false });
      case 'keep-awake-on': return this.updateSettings({ keepAwake: true });
      case 'keep-awake-off': return this.updateSettings({ keepAwake: false });
      case 'login-item-on': return this.updateSettings({ loginItem: true });
      case 'login-item-off': return this.updateSettings({ loginItem: false });
      case 'check-updates': {
        const u = await this.checkForUpdates();
        return this._notify('Roost', u ? `Roost ${u.version} is available.` : this.updateAnswered ? 'Roost is up to date.' : 'Couldn’t check for updates. Check the internet connection and try again.');
      }
      case 'update': {
        const r = await this.installUpdate();
        this._notify('Roost', r?.already ? 'Roost is already updating: it closes and opens again by itself.'
          : 'Updating Roost: it closes and opens again by itself in a minute or two.');
        return r;
      }
      case 'restart': return this.relaunch('the tray');
      case 'quit': return this.onQuit();
      default: this.log.debug(`menu action ${action} ignored`);
    }
  }

  // --- the hub, for src/signaling.mjs ---

  refusal(hello) {
    const s = this.store;
    if (s.settings.paused) return { reason: 'paused' };
    if (hello.route === 'guest') {
      if (!this.auth.guestInfo()) return { reason: 'link-expired' };
      return this.guests.size >= MAX_GUESTS ? { reason: 'busy', retryAfter: 30 } : null;
    }
    if (s.authenticatorNeeded && !s.config.totp.set) return { reason: 'not-set-up' };
    if (hello.route === 'passkey' && s.devices.length === 0) return { reason: 'not-set-up' };
    if (hello.route === 'backup' && (!s.settings.backupOn || !s.config.backup.record)) return { reason: 'backup-off' };
    const locked = this.auth.lockedFor(hello.route);
    if (locked > 0) return { reason: 'locked-out', retryAfter: Math.ceil(locked / 1000) };
    return null;
  }

  // Sessions still signing in, counted per topic ('host': passkey and pairing, 'name': backup), so strangers who only
  // know the PC's name can't fill the slots the owner's own devices need.
  unauthenticatedCount(kind) {
    let n = 0;
    for (const s of this.sessions) {
      if (s.state === 'ready' || s.state === 'ended') continue;
      const k = s.route === 'backup' ? 'name' : s.route === 'guest' ? 'guest' : 'host';
      if (kind === undefined || kind === k) n++;
    }
    return n;
  }

  createSession(hello) {
    const peer = new HostPeer({ iceServers: this.stun.iceServers(), stunWaitMs: this.stun.waitMs, onOffer: sdp => this.stun.offered(sdp), iceLoopback: this.config.iceLoopback,
      dtlsKeys: this.store.dtlsKeys, log: this.log.child('rtc'), netem: this.config.netem });
    const session = new Session({
      sid: hello.sid, route: hello.route, label: hello.label, peer, auth: this.auth, store: this.store, hub: this,
      log: this.log.child(`session ${hello.sid.slice(0, 6)}`), now: this.now, authTimeoutMs: this.authTimeoutMs,
    });
    this.sessions.add(session);
    this._changed();
    return session;
  }

  // --- the hub, for src/session.mjs ---

  hasDisplay(id) { return this.displays.some(d => d.id === id); }

  _display(id) {
    return this.displays.find(d => d.id === id) ?? this.displays.find(d => d.main) ?? this.displays[0]
      ?? { id: 0, name: 'Display', width: 0, height: 0, main: true };
  }

  _sendCapture(session, kbps = encoderKbps(session)) {
    session.log?.debug?.('capture asked for');
    this.app.command('capture', this._capture(session, kbps));
  }

  _capture(session, kbps) {
    const preset = QUALITY[session.quality] ?? QUALITY[DEFAULT_QUALITY];
    // Detail first (Sharp): the encoder drops frames rather than go coarser than this. An older app ignores it.
    // (undefined from the session is no cap: Sharp's may have given way to a slow link.)
    const maxQp = session.captureMaxQp ? session.captureMaxQp() : preset.maxQp;
    this.captureOn = true;
    const capture = {
      // (A limited guest's own, there or not: never the main one instead.)
      on: true, display: session.limited && !this.active ? session.display : this._display(session.display).id,
      // The size the link and the viewer's screen call for, and the bitrate the link is carrying right now (not the
      // preset's starting value, which would undo what bitrate control has learned).
      maxEdge: session.captureEdge?.() ?? preset.maxEdge, fps: (this.slowed = this._allResting()) ? 1 : session.captureFps?.() ?? preset.fps,
      kbps: kbps ?? preset.kbps, audio: true,
      ...(session.window ? { window: session.window } : {}),
      // For guests: this display or window, and nothing at all once it is gone. Without the owner it isn't brought to the front.
      ...((this.active ? session.window && this.auth.guestInfo() : session.limited) ? { only: true } : {}),
      ...(this.active ? {} : { raise: false }),
      ...(maxQp ? { maxQp } : {}),
      // Left out of the picture for a viewer that draws the pointer itself, unless a guest is watching the same picture.
      ...(this.active?.drawsPointer && !this.guests.size ? { pointer: false } : {}),
      speakers: this._speakers(), stream: this.store.settings.streamVolume,
      // One picture goes to every viewer: High only when all of them agreed to it.
      profile: (this.lastProfile = this._captureProfile()),
    };
    this.lastCapture = captureKey(capture);
    return capture;
  }

  // What the owner's viewer is otherwise told only as it changes.
  standing(session) {
    return { displays: this.displays.map(d => ({ ...d })), display: session.display, hide: this.hidden(), levels: this.levels() };
  }

  // Every viewer's page has been out of sight for a while (session.mjs REST_AFTER_MS).
  _allResting() {
    const viewers = [this.active, ...this.guests].filter(Boolean);
    return viewers.length > 0 && viewers.every(s => s.resting);
  }

  // One more viewer out of sight, or one back: the capture slows down with the last of them, and speeds up with the first.
  // True when it did either.
  restChanged() {
    if (!this.captureOn || !this.leader || this._allResting() === !!this.slowed) return false;
    this._sendCapture(this.leader);
    return true;
  }

  _captureProfile() {
    const viewers = [this.active, ...this.guests].filter(s => s?.signedIn);
    return viewers.length && viewers.every(s => s.videoProfile === 'high') ? 'high' : 'baseline';
  }

  listWindows(session) {
    if (session !== this.active) return;
    this.windowAsker = session;
    this.app.command('windows', {});
  }

  clipGet(session, images = false) {
    if (session !== this.active) return;
    this.clipAsker = session;
    this.app.command('clipboard-get', images ? { images: true } : {});
  }

  // text and/or image (a base64 string of a picture file); either may be undefined.
  clipSet(session, text, paste, image) {
    if (session !== this.active) return;
    const cmd = { paste: !!paste };
    if (text !== undefined) cmd.text = text;
    if (image !== undefined) cmd.image = image;
    this.app.command('clipboard-set', cmd);
  }

  // The owner's viewer turned its microphone on or off. The app plays it on the output chosen in Setup.
  micChanged(session, on) {
    if (session !== this.active) return;
    this.app.command('mic', { on, ...(this.store.settings.micOutput ? { device: this.store.settings.micOutput } : {}) });
    this.store.activity('session', on ? `Microphone on: ${session.label}` : 'Microphone off');
    this._changed();
  }

  mic(session, seq, packet) {
    if (session === this.active) this.app.mic(seq, packet);
  }

  fitWindow(session, w, h) {
    if (session === this.active && session.window) this.app.command('window-fit', { window: session.window, w, h });
  }

  // A viewer just finished signing in: it takes over from any other viewer and gets the picture.
  sessionSignedIn(session) {
    const old = this.active;
    this.active = session;
    this.focusWanted();
    // (With a guest link out, the one window stays the one window: nobody chose to show the whole screen.)
    const limit = this.auth.guestInfo() ? this.guestLimit ?? old : null;
    this.guestLimit = null;
    if (limit?.window) session.window = limit.window;
    this.lockDue = false;
    // Hidden before a dropped connection or a reload: still hidden when the viewer is straight back, as they believe it is.
    // (Still hidden at the PC, however long ago that was: hidden on.)
    if (!old && this.staysHidden) this.hideNow = true;
    else if (!old && this.now() - this.hideLeftAt > HIDE_KEPT_MS) this.hideNow = null;
    this.staysHidden = false;
    this.hideFailed = false;
    if (old && old !== session) {
      old.end('signed-in-elsewhere');
      this.app.input({ t: 'rel' }); // (what it held down: its own release can't come any more)
    }
    const quality = session.earlyQuality ?? (Object.hasOwn(QUALITY, this.store.settings.quality) ? this.store.settings.quality : DEFAULT_QUALITY);
    const display = this._display(old?.display ?? limit?.display);
    session.quality = quality;
    session.display = display.id;
    this._sessionCommand(session);
    this._firstCapture(session);
    this._changed();
    return {
      display: { id: display.id, width: display.width, height: display.height },
      displays: this.displays.map(d => ({ ...d })),
      quality, audio: true, input: !!this.permissions.accessibility, locked: !!this.locked, unlock: this.lockScreenState.on,
      ...(this.workerRelay.base ? { relay: this.workerRelay.base } : {}),
      levels: this.levels(),
      hide: this.hidden(),
      ...(this.updateOffer() ? { update: this.updateOffer() } : {}),
    };
  }

  // What the owner's viewer may offer to do from afar (session 'update'): restart into a newer copy already on disk,
  // or install the newest release. With automatic updates off a PC otherwise stays on the version it was installed
  // with until someone is at it, and none of what was made faster since reaches it.
  updateOffer() {
    if (this.installed?.version) return { version: this.installed.version, restart: true };
    if (this.update?.version && this.updater?.installUpdate) return { version: this.update.version };
    return null;
  }

  // The signed-in owner asked for it from the viewer. Roost quits and opens again, which ends the session: the viewer
  // signs in again once it is back.
  async updateFromViewer(session) {
    const offer = this.updateOffer();
    if (!offer) throw new Error('There is no update to install.');
    const who = session.label || 'a viewer';
    if (offer.restart) {
      this.store.activity('settings', `Roost restarted to finish updating to ${offer.version} (asked for by ${who})`);
      this.log.info(`restarting into ${offer.version}, asked for by the viewer`);
      this.app.command('relaunch', {});
      return offer;
    }
    this.store.activity('settings', `Updating to Roost ${offer.version} (asked for by ${who})`);
    this.log.info(`updating to ${offer.version}, asked for by the viewer`);
    await this.installUpdate();
    return offer;
  }

  // Whoever sets the picture's size and bitrate: the owner's own viewer, or else the first guest.
  get leader() { return this.active ?? this.guests.values().next().value ?? null; }

  // A viewer says how big its screen is just after signing in ('view'). Starting the picture before that meant the
  // first frame was the preset's full size (2560 pixels across, the biggest frame of the session, on a link nobody
  // knows yet), and a new start at the viewer's size a moment later. So wait for it, but not for long: only a viewer that
  // says it will (view: 1 in its answer) is waited for, and for no more than FIRST_VIEW_WAIT_MS; an older page
  // gets its picture at once.
  _firstCapture(session) {
    clearTimeout(this.firstCaptureTimer);
    this.firstCaptureTimer = null;
    if (session.viewEdge != null || !session.viewSoon) return this._sendCapture(session);
    this.firstCaptureTimer = setTimeout(() => {
      this.firstCaptureTimer = null;
      if (session === this.leader) this._sendCapture(session);
    }, FIRST_VIEW_WAIT_MS);
    this.firstCaptureTimer.unref?.();
  }

  // Nobody is connected any more. `lock`: the PC is locked next, so a hidden screen stays black until it is (the desktop was there
  // to be seen for a moment in between).
  _over(lock) {
    this.app.command('session', { active: false, ...(lock ? { lock: true } : {}) });
    if (lock) this.app.command('lock', {});
  }

  // Whether the app asks after each click what has the focus: only for a viewer that uses the answer. Asking once switches on a
  // browser's support for screen readers until it is closed: Chrome on Windows then took 41% of a core and not 23 to 32, with a
  // page that scrolls (January 2027).
  focusWanted() {
    const on = this.active?.wantsFocus !== false;
    if (on === this.asksFocus) return;
    this.asksFocus = on;
    this.app.command('text-focus', { on });
  }

  captureChanged(session, kbps) {
    if (session !== this.leader) return;
    // The first picture still waits for the viewer's size (_firstCapture): it goes with everything said by then.
    if (this.firstCaptureTimer && session.viewEdge == null) return;
    clearTimeout(this.firstCaptureTimer);
    this.firstCaptureTimer = null;
    this._sendCapture(session, kbps);
  }

  // Another quality. When only the bitrate and the detail cap differ, the running encoder is told, with no whole picture: in the middle of
  // a scroll that one backed a 1 Mbit/s relay link up for 5 s, at 4 pictures a second (mini-relaysharp.sh, 1 January 2027).
  qualityChanged(session) {
    if (session !== this.leader) return;
    const was = this.lastCapture;
    if (!this.captureOn || this.firstCaptureTimer || !was) return this.captureChanged(session);
    const c = this._capture(session, encoderKbps(session));
    if (JSON.stringify(this.lastCapture) !== JSON.stringify(was)) return this.captureChanged(session);
    this.app.command('bitrate', { kbps: c.kbps, maxQp: c.maxQp ?? 51 });
  }

  // Only the frames a second changed: told to the running encoder, with no whole picture. As a new capture it took one, and a
  // 3 Mbit/s link stood still for 0.6 s for it, 4 s into every session (real.bench.mjs, December 2026).
  fpsChanged(session, kbps = encoderKbps(session) ?? 0) {
    if (session !== this.leader) return;
    if (!this.captureOn) return this.captureChanged(session, kbps);
    if (!this.slowed) { this.app.command('bitrate', { kbps, fps: session.captureFps() }); if (this.lastCapture) this.lastCapture.fps = session.captureFps(); } // (else with the next capture: restChanged)
  }

  // Any viewer may need a fresh picture to start from (a guest joining, a lost packet).
  // A guest's wish makes a whole picture for the owner too. A guest whose link carries less than the owner's falls behind and asks each time
  // it has caught up, about once a second: now and then is enough while the owner is there (its first one at once).
  keyframe(session) {
    if (session !== this.active && !this.guests.has(session)) return;
    // (A new capture is on its way, or comes with the first viewer back in sight: it starts with one. Asked of the old encoder as well,
    // often set for a picture a second, a big one went out first.)
    if (this.firstCaptureTimer || this.slowed) return;
    if (session !== this.active && this.active && session.askedWhole) {
      const wait = this.guestWholeAt + GUEST_WHOLE_MS - performance.now();
      if (wait > 0) {
        this.guestWholeTimer ??= setTimeout(() => { this.guestWholeTimer = null; if (this.guests.size) this._guestWhole(); }, wait);
        this.guestWholeTimer.unref?.();
        return;
      }
    }
    if (session === this.active) { this.app.command('keyframe', {}); return; }
    session.askedWhole = true;
    this._guestWhole();
  }

  _guestWhole() { this.guestWholeAt = performance.now(); this.app.command('keyframe', {}); }

  bitrate(session, kbps) {
    if (session === this.leader) this.app.command('bitrate', { kbps });
  }

  // Sharp's detail cap moved with the link (session.mjs QP_MIN_FPS): on the running encoder, without a keyframe (51:
  // no cap). An older app ignores it and keeps the cap it started with.
  maxQpChanged(session) {
    if (session !== this.leader || !this.captureOn) return;
    this.app.command('bitrate', { kbps: encoderKbps(session) ?? 0, maxQp: session.captureMaxQp() ?? 51 });
  }

  // A guest finished joining: they get the same picture the owner's viewer gets (or the main display, if nobody
  // else is connected), and never any control.
  guestSignedIn(session) {
    this.guests.add(session);
    const leader = this.active;
    const quality = leader?.quality ?? (Object.hasOwn(QUALITY, this.store.settings.quality) ? this.store.settings.quality : DEFAULT_QUALITY);
    const limit = leader ? null : this.guestLimit;
    const display = this._display(leader?.display ?? limit?.display);
    session.quality = quality;
    session.display = limit?.display ?? display.id;
    if (limit) Object.assign(session, { window: limit.window, limited: true });
    if (!leader && this.guests.size === 1) {
      this.app.command('session', { active: true, viewer: 'A guest (view only)', route: 'guest', curtain: false });
      this._sendCapture(session);
    } else if (this._captureProfile() !== this.lastProfile || this.slowed || this.active?.drawsPointer) {
      // This guest's browser can't decode the High profile the others were getting: everyone gets Baseline now. Or the
      // others were all out of sight, and the capture slowed down.
      this._sendCapture(this.leader);
    } // (else its sender asks for a whole picture as it starts)
    this._notify('Roost', `A guest is watching this PC's screen (${session.label}).`);
    this._changed();
    return {
      display: { id: display.id, width: display.width, height: display.height },
      displays: [{ ...display }], quality, audio: true, input: false, locked: !!this.locked, guest: true,
    };
  }

  // Input reaches the app only from the active, signed-in viewer, and only if the PC allows Roost to control it.
  input(session, msg) {
    if (session !== this.active || !session.signedIn || !this.permissions.accessibility) return false;
    return this.app.input(msg) !== false;
  }

  sessionEnded(session, reason, wasReady) {
    this.sessions.delete(session);
    // Whoever was talking through the PC has gone: stop playing.
    if (session.micOn) { session.micOn = false; this.app.command('mic', { on: false }); }
    if (this.active === session && (this.guests.size || this.auth.guestInfo())) this.guestLimit = { display: session.display, window: session.window ?? null };
    if (this.guests.delete(session)) {
      this.store.activity('guest', `A guest stopped watching: ${session.label}`);
      if (!this.active && this.guests.size === 0) {
        this.captureOn = false;
        this.capture = null;
        this.app.command('capture', { on: false });
        this._over(this.lockDue && reason !== 'quit');
        this.lockDue = false;
      } else if (!this.active && this.auth.guestInfo()) { // (without a link they are all on their way out: guestStop)
        this._sendCapture(this.leader); // the next guest's link now sets the bitrate
      } else if (this.active && this.captureOn && !this.firstCaptureTimer) {
        // What was there only for the guest goes with it: Baseline, the pointer in the picture, full speed with the owner out of sight.
        const was = JSON.stringify(this.lastCapture);
        this._capture(this.active);
        if (JSON.stringify(this.lastCapture) !== was) this._sendCapture(this.active);
      }
      this._changed();
      return;
    }
    if (this.active === session) {
      clearTimeout(this.firstCaptureTimer); // (left running, it kept whole pictures from the guests who stay: keyframe)
      this.firstCaptureTimer = null;
      this.hideLeftAt = this.now();
      this.staysHidden = this._curtain() && !this.hideFailed && this.store.settings.hideStay;
      if (this.staysHidden) this.log.info('hidden: the PC stays black and silent (Esc three times there shows it)');
    }
    if (this.active === session && this.guests.size > 0) {
      // The owner's viewer left but guests are still watching: keep the picture going for them, showing exactly
      // what the owner was showing (the same display, and only the one window if one was chosen), never more.
      this.active = null;
      this.app.input({ t: 'rel' });
      for (const g of this.guests) Object.assign(g, this.guestLimit, { limited: true });
      this.app.command('session', { active: true, viewer: 'A guest (view only)', route: 'guest', curtain: this.staysHidden, stay: this.staysHidden,
        ...(this.appInfo?.soundTap ? { speakers: this._speakers() } : {}) });
      this._sendCapture(this.leader);
      // (Locked behind the last of them, then: the owner asked for that.)
      this.lockDue = wasReady && this.store.settings.lockOnDisconnect && reason !== 'quit';
      if (wasReady && reason !== 'signed-in-elsewhere') {
        this.store.activity('session', `${session.label} disconnected (${BYE_TEXT[reason] ?? reason})`);
      }
      this._changed();
      return;
    }
    if (this.active === session) {
      this.active = null;
      this.captureOn = false;
      this.capture = null;
      this.app.command('capture', { on: false });
      // Leave the PC locked behind the viewer, if the owner asked for that (not when Roost itself is quitting or
      // another of their devices is taking over).
      this._over(wasReady && this.store.settings.lockOnDisconnect && reason !== 'quit' && reason !== 'signed-in-elsewhere');
    }
    if (wasReady && reason !== 'signed-in-elsewhere') {
      this.store.activity('session', `${session.label} disconnected (${BYE_TEXT[reason] ?? reason})`);
    }
    this._changed();
  }

  _endSessions(pred, reason) {
    for (const s of [...this.sessions]) if (pred(s)) s.end(reason);
  }

  async _applyListening() {
    const s = this.store;
    await this.signaling.setName(s.settings.backupOn && s.config.backup.record ? s.macName : null);
  }

  // --- the controller interface ---

  totpStart() {
    return this.auth.totpStart();
  }

  async totpConfirm(code) {
    const r = await this.auth.totpConfirm(code);
    this._changed();
    return r;
  }

  pairStart(site = null) {
    const info = this.auth.createPairing(typeof site === 'string' && site ? site : null, { relay: this.workerRelay.base ?? null });
    clearTimeout(this.pairTimer);
    this.pairTimer = setTimeout(() => this._changed(), PAIR_TTL_MS + 100);
    this.pairTimer.unref?.();
    this._changed();
    return info;
  }

  // --- guest link: show the screen to someone, view only ---

  async guestStart(minutes = 30, site = null) {
    if (!this.guests.size) this.guestLimit = null; // (else those still watching would see more)
    const info = this.auth.createGuest({ minutes: Number(minutes), siteOrigin: typeof site === 'string' && site ? site : null });
    await this.signaling.setGuest(this.auth.guest);
    clearTimeout(this.guestTimer);
    // When the link runs out, everyone watching through it is disconnected.
    this.guestTimer = setTimeout(() => this.guestStop('expired').catch(() => {}), this.auth.guest.expiresAt - this.now() + 50);
    this.guestTimer.unref?.();
    if (this.active?.window) this._sendCapture(this.active); // (from now on that window or nothing)
    this._changed();
    return info;
  }

  // The display guests are limited to is missing: asleep or unplugged, and back in a moment or not. They see nothing
  // meanwhile, it again if it is back, and the link is over if it isn't.
  _limitDisplay() {
    const missing = () => !this.active && !!this.guestLimit && !this.guestLimit.window && !this.hasDisplay(this.guestLimit.display);
    if (missing()) {
      this.limitTimer ??= setTimeout(() => {
        this.limitTimer = null;
        if (missing()) this.guestStop('display-gone').catch(() => {});
      }, LIMIT_DISPLAY_MS);
      this.limitTimer.unref?.();
    } else if (this.limitTimer) {
      clearTimeout(this.limitTimer);
      this.limitTimer = null; // (it is back: 'displays' asks for it again)
    }
  }

  async guestStop(why = 'stopped') {
    clearTimeout(this.guestTimer);
    clearTimeout(this.limitTimer);
    this.limitTimer = null;
    const had = !!this.auth.guest;
    this.guestLimit = null;
    this.auth.stopGuest();
    this._endSessions(s => s.route === 'guest', 'removed'); // (at once: the broker may take its time)
    await this.signaling.setGuest(null);
    if (had) this.store.activity('guest', { expired: 'The guest link ran out', 'window-gone': 'Guest link stopped: the window it showed was closed or put away',
      'display-gone': 'Guest link stopped: the display it showed was unplugged or asleep' }[why] ?? 'Guest link stopped');
    this._changed();
  }

  pairCancel() {
    this.auth.cancelPairing();
    clearTimeout(this.pairTimer);
    this._changed();
  }

  deviceRename(id, label) {
    const clean = typeof label === 'string' ? label.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!clean || clean.length > 64) throw new Error('Give the device a name of 1 to 64 characters.');
    const d = this.store.updateDevice(id, { label: clean });
    if (!d) throw new Error('That device is not paired any more.');
    this._changed();
    return publicDevice(d);
  }

  deviceRemove(id) {
    const d = this.store.findDevice(id);
    const failed = this._unsaved(() => this.store.removeDevice(id));
    if (d) {
      this.store.activity('device', `Removed ${d.label}`);
      this._endSessions(s => s.deviceId === id, 'removed');
    }
    this._changed();
    if (failed) throw failed;
    return !!d;
  }

  // On a full disk what was changed holds from now on all the same (the sessions end), and is written down later; the owner is
  // told at the end that it couldn't be saved. Returns that error, or null.
  _unsaved(change) {
    try { change(); return null; } catch (e) {
      if (!e?.code) throw e; // not the disk: nothing was changed
      return e;
    }
  }

  devicesRemoveAll() {
    const n = this.store.devices.length;
    const failed = this._unsaved(() => this.store.removeAllDevices());
    if (n) this.store.activity('device', `Removed all ${n} devices`);
    this._endSessions(s => s.deviceId !== null, 'removed');
    this._changed();
    if (failed) throw failed;
  }

  // --- sites this PC accepts sign-ins from ---

  // Adds a site (the address of its Roost connect page). Only the PC's owner can, in Setup on the PC itself.
  siteAdd(address) {
    let u;
    try { u = new URL(String(address ?? '').trim()); } catch { throw new Error('That doesn’t look like a web address. It should start with https://'); }
    const local = this.config.test && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (u.protocol !== 'https:' && !local) throw new Error('The address must start with https://');
    if (u.username || u.password) throw new Error('The address can’t contain a username or password.');
    // Passkeys need a real domain name: not an IP address, and not a bare word.
    if (!local && !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(u.hostname)) {
      throw new Error('The address needs a domain name, like example.com.');
    }
    if (this.auth.siteFor(u.origin)) throw new Error('That site is already on the list.');
    if (this.store.sites.length >= 8) throw new Error('That’s the most sites Roost keeps. Remove one first.');
    u.hash = '';
    u.search = '';
    if (u.pathname.endsWith('/')) u.pathname += 'connect.html';
    this.store.addSite({ origin: u.origin, url: u.href });
    this.store.activity('settings', `Sign-ins are now accepted from ${u.origin}`);
    this._changed();
    return { origin: u.origin, url: u.href };
  }

  // Removes a site, and with it the devices paired there (their passkeys only ever worked on that site).
  siteRemove(origin) {
    const site = this.auth.siteFor(origin);
    if (!site || site.builtIn) throw new Error('That site can’t be removed.');
    let failed = this._unsaved(() => this.store.removeSite(origin));
    const stillServed = new Set(this.auth.sites().map(x => x.rpId));
    const gone = this.store.devices.filter(d => !stillServed.has(this.auth.deviceRpId(d)));
    for (const d of gone) {
      failed = this._unsaved(() => this.store.removeDevice(d.id));
      this._endSessions(x => x.deviceId === d.id, 'removed');
    }
    if (this.auth.pairing?.site === origin) this.auth.cancelPairing();
    this.store.activity('settings', `Sign-ins are no longer accepted from ${origin}` +
      (gone.length ? ` (${gone.length} device${gone.length === 1 ? '' : 's'} paired there removed)` : ''));
    this._changed();
    if (failed) throw failed;
    return { removedDevices: gone.length };
  }

  suggestPassword() {
    return suggestPassword();
  }

  backupRegisterStart(registrationRequest) {
    return this.auth.backupRegisterStart(registrationRequest);
  }

  async backupRegisterFinish(registrationRecord) {
    this.auth.backupRegisterFinish(registrationRecord);
    // A sign-in under way was begun with the password before this one.
    this._endSessions(s => s.route === 'backup' && !s.signedIn, 'removed');
    await this._applyListening();
    this._changed();
    return { ok: true };
  }

  // --- the optional relay for strict networks ---

  // Relay logins for an offer (signaling.mjs); [] without a relay.
  relayIceServers() { return this.relay.iceServers(); }

  // Offered to viewers: one-tap sign-in needs the PC's fixed DTLS certificate.
  get caps() { return [...(this.store.dtlsKeys ? ['quick'] : []), 'fps60', 'view', 'window', 'mic', 'textfocus', 'twice', 'clipboard', 'clipimg', 'levels', ...(this.curtainAvailable ? ['hide'] : []), 'ack', 'pinch', 'pointer']; }

  // The two sound levels as viewers and the app see them; `speakers` is only offered where the app can tap the sound.
  levels() {
    const s = this.store.settings;
    return { speakers: s.macSpeakers, stream: s.streamVolume, speakersAvailable: !!this.appInfo?.soundTap };
  }

  // --- the PC hidden while its owner uses it from elsewhere: its screens black (the privacy curtain), its speakers off ---

  // For the viewer's button. sound: whether the speakers can be turned off here; failed: the screen could not be.
  hidden() {
    return { on: this._curtain(), sound: !!(this.appInfo?.soundTap || this.appInfo?.outputMute), ...(this.hideFailed ? { failed: true } : {}) };
  }

  // The viewer's button: for this session, whatever the settings say; they stay as they are.
  setHidden(session, on) {
    if (session !== this.active || on === this.hideNow) return;
    this.hideNow = on;
    this.hideFailed = false;
    this.log.info(on ? 'hidden: the screen black and the speakers off, as the viewer asked' : 'hidden: off');
    this._applyHide();
  }

  _applyHide() {
    const a = this.active;
    if (!a) return;
    this._sessionCommand(a);
    if (this.captureOn) this.app.command('audio-levels', { speakers: this._speakers(), stream: this.store.settings.streamVolume });
    a.sendStatus({ hide: this.hidden() });
  }

  // Black and silent before anything else happens, and (hideStay) left so however the session ends: the app is told now,
  // because a dropped connection, or this host stopping, gives no time to tell it then.
  _sessionCommand(session) {
    this.app.command('session', { active: true, viewer: session.label, route: session.route, curtain: this._curtain(),
      stay: this._curtain() && this.store.settings.hideStay, ...(this.appInfo?.soundTap ? { speakers: this._speakers() } : {}) });
  }

  _speakers() { return this.staysHidden || (this.active && this.hideNow === true) ? 0 : this.store.settings.macSpeakers; }

  // The owner's viewer moved a sound slider: saved as the levels for next time too (Setup shows the same two).
  async setLevels(session, { speakers, stream }) {
    if (session !== this.active) return;
    const patch = {};
    if (Number.isFinite(speakers)) patch.macSpeakers = speakers;
    if (Number.isFinite(stream)) patch.streamVolume = stream;
    if (Object.keys(patch).length) await this.updateSettings(patch).catch(e => this.log.debug(`levels refused: ${e.message}`));
  }

  async relaySet(keyId, apiToken) {
    const replacing = this.relay.configured;
    await this.relay.save(keyId, apiToken);
    this.store.activity('settings', replacing ? 'Relay key replaced' : 'Relay for strict networks set up');
    this._changed();
    return { ok: true };
  }

  async relayRemove() {
    if (this.relay.configured) this.store.activity('settings', 'Relay for strict networks removed');
    await this.relay.remove();
    this._changed();
  }

  // --- the Worker relay: the owner's own Cloudflare Worker, no payment details needed (wsrelay.mjs) ---

  // A Worker relay offer for this session (signaling.mjs puts it beside the WebRTC offer), or null without one.
  // early: the viewer expects to answer it (its network was found blocked last time): this side of the relay room is
  // opened now, while the viewer works on its answer, instead of after it (openEarly).
  async relayOffer(session, { early = false } = {}) {
    if (!this.workerRelay.configured) return null;
    session.ws = await this.workerRelay.prepare(session.sid, this.store.dtlsKeys);
    if (early && session.ws) {
      const { base, room, secret } = session.ws;
      session.ws.early = openEarly(roomUrl(base, room, 'mac', await roomAuth(secret, room)), undefined,
        () => this.workerRelay.pickFailed());
    }
    return session.ws?.offerText ?? null;
  }

  // The relay connection for a session whose viewer answered the Worker relay offer (session.answerRelay).
  async relayPeer(session, keys, answerText) {
    const { base, room, secret, offerText } = session.ws;
    const peer = new WsPeer({
      url: roomUrl(base, room, 'mac', await roomAuth(secret, room)),
      offerText, answerText, keys, log: this.log.child(`relay ${session.sid.slice(0, 6)}`), early: session.ws.early,
      av: !!session.soundWithVideo, patient: session.signedIn,
    });
    // (Its room couldn't be opened, or the relay went away: with a backup set, the next offer looks which one is up. The one that was
    // down was named for 90 s more. Not when the viewer or this side left the room: 1000.)
    peer.stateChange.subscribe?.(s => { if (s === 'failed' || (s === 'closed' && session.state === 'ready' && !peer.closed && peer.closeCode !== 1000)) this.workerRelay.pickFailed(); });
    return peer;
  }

  // The Worker relay is also a rendezvous broker: viewers whose network blocks the public brokers find the PC there.
  _useRelayBroker(previous = null) {
    if (previous) this.rendezvous.removeBroker?.(relayBroker(previous));
    if (this.workerRelay.base) this.rendezvous.addBroker?.(relayBroker(this.workerRelay.base));
    if (this.workerRelay.backup) this.rendezvous.addBroker?.(relayBroker(this.workerRelay.backup));
  }

  // A backup relay (core/relay/node behind a tunnel, holding the main relay's secret): its own site and broker too.
  async workerRelayBackupSet(url) {
    const before = this.workerRelay.backup;
    await this.workerRelay.saveBackup(url);
    const base = this.workerRelay.backup;
    if (before && before !== base) this.rendezvous.removeBroker?.(relayBroker(before));
    this._useRelayBroker();
    if (!this.auth.siteFor(base)) {
      this.store.addSite({ origin: base, url: `${base}${RELAY_SITE_PATH}` });
      this.store.activity('settings', `Sign-ins are now accepted from ${base} (this PC's backup relay)`);
    }
    this.store.activity('settings', 'Backup relay set up');
    this._changed();
    return { ok: true };
  }

  // A relay on this PC behind a Cloudflare Quick Tunnel: its address changes, so it gets no sign-in site or broker
  // (devices sign in at the main relay's site, and only the connection itself goes through the tunnel).
  async workerRelayTunnelSet(local) {
    await this.workerRelay.saveTunnel(local);
    this.store.activity('settings', 'Quick Tunnel backup relay set up');
    this._changed();
    return { ok: true };
  }

  async workerRelayTunnelRemove() {
    if (!this.workerRelay.tunnel) return;
    this.workerRelay.removeTunnel();
    this.store.activity('settings', 'Quick Tunnel backup relay removed');
    this._changed();
  }

  async workerRelayBackupRemove() {
    const before = this.workerRelay.backup;
    if (!before) return;
    this.workerRelay.removeBackup();
    this.rendezvous.removeBroker?.(relayBroker(before));
    this.store.activity('settings', 'Backup relay removed');
    this._changed();
  }

  async workerRelaySet(url) {
    const replacing = this.workerRelay.configured;
    const previous = this.workerRelay.base;
    await this.workerRelay.save(url);
    this._useRelayBroker(previous !== this.workerRelay.base ? previous : null);
    // The relay serves the Roost site too (at /windows/, beside Perch's): devices can sign in there (and new pairing links point there), on this
    // PC only. Nobody else's PC uses it.
    const base = this.workerRelay.base;
    if (base && !this.auth.siteFor(base)) {
      this.store.addSite({ origin: base, url: `${base}${RELAY_SITE_PATH}` });
      this.store.activity('settings', `Sign-ins are now accepted from ${base} (this PC's relay)`);
    }
    this.store.activity('settings', replacing ? 'Worker relay replaced' : 'Worker relay for strict networks set up');
    this._changed();
    return { ok: true };
  }

  async workerRelayRemove() {
    if (this.workerRelay.configured) this.store.activity('settings', 'Worker relay removed');
    const previous = this.workerRelay.base;
    const backup = this.workerRelay.backup;
    if (backup) this.rendezvous.removeBroker?.(relayBroker(backup));
    await this.workerRelay.remove();
    this._useRelayBroker(previous);
    this._changed();
  }

  async backupRemove() {
    if (this.store.config.backup.record) this.store.activity('settings', 'Backup password removed; backup sign-in is off');
    const failed = this._unsaved(() => this.store.setBackupRecord(null));
    this._endSessions(s => s.route === 'backup', 'removed');
    await this._applyListening();
    this._changed();
    if (failed) throw failed;
  }

  async updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Settings must be an object.');
    const s = this.store;
    for (const [k, v] of Object.entries(patch)) {
      switch (k) {
        case 'codeWithPasskey': case 'codeWithBackup': case 'codeWithPairing':
          if (typeof v !== 'boolean') throw new Error(`${k} must be true or false.`);
          if (v && !s.config.totp.set) throw new Error('Set up the authenticator app first (step 2), then switch this on.');
          break;
        case 'loginItem': case 'keepAwake': case 'backupOn': case 'paused': case 'lockOnDisconnect': case 'curtain': case 'hideStay':
        case 'autoUpdate':
          if (typeof v !== 'boolean') throw new Error(`${k} must be true or false.`);
          if (k === 'curtain' && v && !this.curtainAvailable) {
            throw new Error('This PC can’t keep the curtain out of the picture, so it can’t be used here. It needs Windows 10 version 2004 or later.');
          }
          break;
        case 'macSpeakers': case 'streamVolume': {
          const top = k === 'macSpeakers' ? 1 : 1.5;
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > top) {
            throw new Error(`${k === 'macSpeakers' ? 'The PC speakers level' : 'The sent level'} must be from 0 to ${top * 100}%.`);
          }
          patch[k] = Math.round(v * 100) / 100;
          break;
        }
        case 'idleMinutes':
          // 0 is "Never" (Setup offers it). Tests may use a fraction of a minute so the idle timeout can be seen in
          // seconds.
          if (!(typeof v === 'number' && v <= 1440 && (v === 0 || (this.config.test ? v > 0 : Number.isInteger(v) && v >= 1)))) {
            throw new Error('The idle time must be a whole number of minutes from 1 to 1440, or never.');
          }
          break;
        case 'quality':
          if (typeof v !== 'string' || !Object.hasOwn(QUALITY, v)) throw new Error(`Quality must be one of ${Object.keys(QUALITY).join(', ')}.`);
          break;
        case 'micOutput':
          // '' is the PC's own current output; otherwise one of the outputs the app listed.
          if (typeof v !== 'string' || (v !== '' && !this.audioOutputs.some(d => d.uid === v))) throw new Error('Choose one of this PC\'s sound outputs.');
          break;
        default:
          throw new Error(`There is no setting called ${k}.`);
      }
    }
    if (patch.backupOn === true && !s.config.backup.record) throw new Error('Choose a backup password first.');
    const before = { ...s.settings };
    const failed = this._unsaved(() => s.updateSettings(patch));
    const after = s.settings;
    if (after.paused !== before.paused) {
      s.activity('settings', after.paused ? 'Paused: nobody can connect' : 'Resumed');
      if (after.paused) this._endSessions(() => true, 'paused');
    }
    if (after.backupOn !== before.backupOn) {
      s.activity('settings', after.backupOn ? 'Backup sign-in turned on' : 'Backup sign-in turned off');
      if (!after.backupOn) this._endSessions(x => x.route === 'backup' && !x.signedIn, 'removed');
      await this._applyListening();
    }
    if ('keepAwake' in patch) this.app.command('keep-awake', { on: after.keepAwake });
    for (const [k, what] of [['codeWithPasskey', 'after a passkey'], ['codeWithBackup', 'with the backup password'],
      ['codeWithPairing', 'when pairing a device']]) {
      if (k in patch && after[k] !== before[k]) {
        s.activity('settings', `${after[k] ? 'The 6-digit code is asked for' : 'No 6-digit code'} ${what}`);
      }
    }
    // The curtain can go up or down in the middle of a session.
    if ('curtain' in patch && this.active) { this.hideNow = null; this._applyHide(); }
    else if ('hideStay' in patch && this.active) this._applyHide();
    if ('loginItem' in patch) this.app.command('login-item', { on: after.loginItem });
    // Sound levels: straight to the app during a session, and to the owner's viewer so its sliders agree.
    if (('macSpeakers' in patch && after.macSpeakers !== before.macSpeakers) ||
        ('streamVolume' in patch && after.streamVolume !== before.streamVolume)) {
      if (this.captureOn) this.app.command('audio-levels', { speakers: this._speakers(), stream: after.streamVolume });
      this.active?.sendStatus({ levels: this.levels() });
    }
    if ('autoUpdate' in patch && after.autoUpdate !== before.autoUpdate) {
      s.activity('settings', after.autoUpdate ? 'Automatic updates turned on (only while nobody is connected)'
        : 'Automatic updates turned off');
    }
    this._changed();
    if (failed) throw failed;
    return { ...after };
  }

  // Windows has no Screen Recording or Accessibility permission (docs/WINDOWS-APP.md, "HELLO").
  get _onWindows() { return this.appInfo?.os === 'windows'; }

  // Whether the curtain goes up for the owner's viewer: chosen, and possible on this PC.
  _curtain() { return !!(this.hideNow ?? this.store.settings.curtain) && this.curtainAvailable; }

  // "Control admin apps" (Windows): on registers a scheduled task that starts roost.exe as administrator and restarts
  // it that way (Windows asks once); off removes it. The app answers with an 'elevation' event.
  elevation(on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false.');
    if (this.appInfo && this.appInfo.os !== 'windows') throw new Error('Controlling admin apps is only needed on Windows.');
    this.elevationState = { ...this.elevationState, error: null };
    this.app.command('elevation', { on });
    this._changed();
    return { ok: true };
  }

  // Unlocking the PC from afar (Windows): on installs the app's lock screen service, off removes it; Windows asks for
  // an administrator each time. The app answers with a 'lock-screen' event.
  lockScreen(on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false.');
    if (this.appInfo?.os !== 'windows') throw new Error('This is only for Windows.');
    this.lockScreenState = { ...this.lockScreenState, error: null };
    this.app.command('lock-screen', { on });
    this._changed();
    return { ok: true };
  }

  disconnect() {
    this.active?.end('disconnected');
    this._changed();
  }

  // (macOS) A permission switched on in System Settings that the app still sees as off: forget the old entry and ask
  // again (permission-reset event). Windows has no such permissions; roost.exe answers that it isn't needed.
  resetPermission(which) {
    if (which !== 'screen' && which !== 'accessibility') throw new Error('Unknown permission.');
    if (this._onWindows) return { ok: false, error: 'Not needed on Windows.' };
    this.store.activity('settings', `${which === 'screen' ? 'Screen Recording' : 'Accessibility'} permission reset and asked for again`);
    this.app.command('reset-permission', { which });
    this._changed();
    return { ok: true };
  }

  relaunch(from = 'the Control Center') {
    this.store.activity('settings', this.installed ? `Roost restarted from ${from} to finish updating to ${this.installed.version}`
      : `Roost restarted from ${from}`);
    this.app.command('relaunch', {});
    return { ok: true };
  }

  requestPermission(which) {
    if (which !== 'screen' && which !== 'accessibility') throw new Error('Permission must be screen or accessibility.');
    if (this._onWindows) return; // nothing to ask for: both are always allowed there
    this.app.command('request-permission', { which });
  }

  async newMacName() {
    return this._rename(makeMacName());
  }

  // A name the owner chose (Setup marks this "not recommended": a made-up name is far harder to guess, and the name is
  // the username for backup sign-in and its meeting point). Same effect as newMacName otherwise.
  async customMacName(name) {
    const clean = normalizeMacName(name);
    if (!CUSTOM_MAC_NAME_RE.test(clean)) {
      throw new Error('Use 4 to 40 letters or numbers, with single hyphens between words, like jordan-macbook.');
    }
    if (clean === this.store.macName) throw new Error('That is already this PC’s name.');
    return this._rename(clean);
  }

  async _rename(name) {
    const hadBackup = !!this.store.config.backup.record;
    this._endSessions(s => s.route === 'backup', 'removed');
    const failed = this._unsaved(() => this.store.setMacName(name));
    this.store.activity('settings', `PC renamed to ${name}${hadBackup ? '; the backup password was removed' : ''}`);
    await this._applyListening();
    this._changed();
    if (failed) throw failed;
    return name;
  }

  // Forget everything: new id, name and keys, so every passkey and link made before stops working.
  async reset() {
    const relayBefore = this.workerRelay.base;
    const backupBefore = this.workerRelay.backup;
    this._endSessions(() => true, 'removed');
    this.auth.cancelPairing();
    await this.guestStop();
    this.auth.pendingTotp = null;
    await this.store.reset();
    await this.auth.init();
    // The new identity needs its own connection certificate straight away: without one, new passkeys would carry no
    // pin and one-tap sign-in would stay off until Roost was next restarted.
    await ensureDtlsIdentity(this.store);
    this.relay.forget();
    this.workerRelay.lastError = this.workerRelay.lastOkAt = null; // Start over removed its secret with the rest
    if (backupBefore) this.rendezvous.removeBroker?.(relayBroker(backupBefore));
    this._useRelayBroker(relayBefore);
    await this.signaling.setHost(this.store.hostId, this.store.sigKey);
    await this._applyListening();
    this.store.activity('settings', 'Roost was reset: new name and keys, no paired devices');
    this._changed();
  }

  async uninstall() {
    this._endSessions(() => true, 'quit');
    await this.signaling.close();
    await this.store.destroy();
    this.app.command('login-item', { on: false });
    this.app.command('uninstall', {});
    this.uninstalled = true;
    this._changed();
  }

  async checkForUpdates() {
    // Tests never ask GitHub: they must not depend on the network or on what has been released.
    if (!this.updater?.checkForUpdate || this.config.test) return null;
    const log = this.log.child('updater');
    this.lastUpdateCheckAt = this.now();
    try {
      const opts = { log: m => log.info(m) };
      const r = this.updater.checkLatest ? await this.updater.checkLatest(this.hv, opts)
        : { answered: true, update: (await this.updater.checkForUpdate(this.hv, opts)) ?? null };
      // No answer (just awake, no network, GitHub's limit): what was known still holds, and it is asked again soon.
      if (r.answered) this.update = r.update ?? null;
      this.updateAnswered = r.answered;
    } catch (e) {
      log.warn(`update check failed: ${e.message}`);
      throw new Error('Couldn’t check for updates. Check the internet connection and try again.');
    }
    this._changed();
    return this.update ?? (this.updateAnswered ? null : false); // (false: GitHub gave no answer, so nobody knows)
  }

  async installUpdate() {
    if (!this.updater?.installUpdate) throw new Error('This copy of Roost can’t update itself.');
    if (this.config.test) throw new Error('Updates are turned off in test mode.');
    const log = this.log.child('updater');
    // Nothing shows while the script works, so people click again; two scripts at once unpack into the same folder and
    // undo each other (a PC that clicked ten times in a minute ended up on the old version). One at a time.
    const t = this.now();
    if (this.updateStartedAt != null && t - this.updateStartedAt < UPDATE_RUNNING_MS) {
      log.info(`updater: an update is already running (started ${Math.round((t - this.updateStartedAt) / 1000)} s ago)`);
      return { started: true, already: true };
    }
    this.updateStartedAt = t;
    this.updater.clearUpdateResult?.(this.store.home);
    this.updater.takeUpdateReady?.(this.store.home); // (one left by an update cut short)
    // It was closed by force after half a minute, every time: no goodbye to the viewer, and what it held down stayed down.
    clearInterval(this.readyTimer);
    this.readyTimer = setInterval(() => {
      if (this.updateStartedAt !== t || this.now() - t >= UPDATE_RUNNING_MS) return clearInterval(this.readyTimer);
      if (!this.updater.takeUpdateReady?.(this.store.home)) return;
      clearInterval(this.readyTimer);
      log.info('updater: the new version is ready; closing Roost for it');
      this.onQuit();
    }, 500);
    this.readyTimer.unref?.();
    const started = this.updater.installUpdate({ log: m => log.info(m), installDir: this.installDir });
    // The install script quits Roost and opens the new one. Should that fail, the new copy is on disk while this one
    // runs on: look a few times over the next minutes, so the Control Center and the tray can offer the restart soon,
    // and say what the script reported.
    for (const s of [20, 45, 90, 180, 300]) {
      setTimeout(() => { this.refreshInstalled().catch(() => {}); this.takeUpdateResult().catch(() => {}); }, s * 1000).unref?.();
    }
    return started;
  }

  // What the last install script reported (updater.takeUpdateResult), logged once; a failure is also shown as a
  // notification, and ends the wait so Update can be tried again at once.
  async takeUpdateResult() {
    const line = await this.updater?.takeUpdateResult?.(this.store.home);
    if (!line) return null;
    const log = this.log.child('updater');
    if (/^failed/i.test(line)) {
      log.warn(`updater: the update didn't finish: ${line.replace(/^failed:?\s*/i, '')}`);
      this.updateStartedAt = null;
      this._notify('Roost', `The update didn't finish: ${line.replace(/^failed:?\s*/i, '')}`);
    } else {
      log.info(`updater: the install script says: ${line}`);
    }
    return line;
  }

  // --- finishing updates by itself ---

  // Every half minute (main.mjs): looks at the VERSION file of the installed copy and, once nobody has needed Roost for
  // IDLE_BEFORE_AUTO_MS, restarts into a newer copy that is already installed, or (when automatic updates are on)
  // installs a new release. Resolves to what it did: 'restart', 'update' or null.
  startMaintenance(everyMs = 30_000) {
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = setInterval(() => this.tick().catch(e => this.log.warn(`maintenance: ${e?.message ?? e}`)), everyMs);
    this.maintenanceTimer.unref?.();
  }

  async tick() {
    const t = this.now();
    if (this._busy()) this.lastBusyAt = t;
    else this.workerRelay.keepRooms();
    this.workerRelay.keepPick().catch(() => {});
    const why = this.store.unsaved;
    if (why) {
      if (why !== this.saidUnsaved) this.log.warn(`what changed can't be saved for now: ${why}`);
      this.store.note();
    }
    this.saidUnsaved = why;
    if (this.updater?.checkForUpdate && !this.config.test && this.lastUpdateCheckAt !== null &&
        t - this.lastUpdateCheckAt >= (!this.updateAnswered ? UPDATE_ASK_AGAIN_MS : this.store.settings.autoUpdate ? AUTO_UPDATE_CHECK_EVERY_MS : UPDATE_CHECK_EVERY_MS)) {
      await this.checkForUpdates().catch(() => {});
    }
    await this.refreshInstalled();
    if (this._busy() || this.now() - this.lastBusyAt < IDLE_BEFORE_AUTO_MS) return null;
    if (this.staysHidden) return null; // a restart would show the screen
    if (this.installed) return this._autoRestart();
    if (this.update && this.store.settings.autoUpdate) return this._autoUpdate(this.update.version);
    return null;
  }

  // Someone connected, signing in or watching, or a pairing or guest link waiting to be used: a restart would cut them
  // off (links live only in memory).
  _busy() {
    return this.sessions.size > 0 || this.guests.size > 0 || !!this.auth.pairingInfo() || !!this.auth.guestInfo();
  }

  // An update that replaced the files on disk but couldn't restart Roost leaves this (older) copy running. Spot it
  // (the installed VERSION file says something other than the version running), so the Control Center and the tray
  // can say "restart to finish updating", and tick() can do it.
  async refreshInstalled() {
    if (!this.installDir || !this.updater?.installedVersion) return this.installed;
    const v = await this.updater.installedVersion(this.installDir);
    if (v === null) return this.installed; // mid-install, or unreadable: keep what was known
    const running = this.hv;
    const next = v !== running ? v : null;
    if (next !== (this.installed?.version ?? null)) {
      const was = this.installed;
      this.installed = next ? { version: next } : null;
      if (next) this.log.info(`Roost ${next} is installed but ${running} is running: restarting finishes the update`);
      if (was?.version !== this.installed?.version) this._changed();
    }
    return this.installed;
  }

  async _autoRestart() {
    const { version } = this.installed;
    if (this.store.autoTriedRecently('restart', version, AUTO_RESTART_RETRY_MS, this.now())) return null;
    this.store.noteAutoTry('restart', version, this.now());
    this.store.activity('settings', `Roost restarted by itself to finish updating to ${version} (nobody was connected)`);
    this.log.info(`restarting into ${version}`);
    this.app.command('relaunch', {});
    return 'restart';
  }

  async _autoUpdate(version) {
    if (!this.updater?.installUpdate || this.config.test) return null;
    if (this.store.autoTriedRecently('update', version, AUTO_UPDATE_RETRY_MS, this.now())) return null;
    this.store.noteAutoTry('update', version, this.now());
    this.store.activity('settings', `Updating by itself to Roost ${version} (nobody was connected)`);
    await this.installUpdate();
    return 'update';
  }

  // Before 0.3.2 one workers.dev relay was built in as a sign-in site for every PC. Since then a PC's own relay
  // Worker becomes a sign-in site of that PC only, when it is saved; a relay saved before that would stop accepting
  // sign-ins after the update (and its devices paired there with it), so it is added here, once. If the owner then
  // removes it in Setup, it stays removed.
  _keepOwnRelaySite() {
    const s = this.store;
    if (s.config.ownRelaySiteChecked) return;
    const base = this.workerRelay.base;
    if (base && !this.auth.siteFor(base)) {
      s.addSite({ origin: base, url: `${base}${RELAY_SITE_PATH}` });
      s.activity('settings', `Sign-ins are still accepted from ${base} (this PC's relay)`);
    }
    s.config.ownRelaySiteChecked = true;
    s.save();
  }

  testInputEcho() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return [...this.inputEcho];
  }

  // Test mode only (GET /api/test/state on the Setup page): state() plus the inside view below.
  testState() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return { ...this.state(), debug: this.debug() };
  }

  // Test mode only: what the tests need to see beyond state().
  debug() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return {
      sessions: [...this.sessions].map(s => ({ sid: s.sid, route: s.route, state: s.state, step: s.step, stats: s.stats,
        media: s.media ? { ...s.media.totals } : null })),
      active: this.active?.sid ?? null,
      captureOn: this.captureOn,
      signaling: { ...this.signaling.stats, listening: this.signaling.listening },
      limits: JSON.parse(JSON.stringify(this.store.config.limits)),
      lastStep: this.store.config.totp.lastStep,
    };
  }

  // Ends every session (telling viewers why) and stops listening. Used when quitting.
  async shutdown(reason = 'quit') {
    this._endSessions(() => true, reason);
    clearTimeout(this.pairTimer);
    clearTimeout(this.guestTimer);
    await this.signaling.close().catch(() => {});
  }
}
