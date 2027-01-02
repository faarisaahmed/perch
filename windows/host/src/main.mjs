// Roost's host process on the PC. roost.exe starts it (node main.mjs, or the bundled build) and talks to it over
// stdin/stdout (src/ipc.mjs); everything the host logs goes to stderr and $ROOST_HOME/roost.log.
//
// Start-up: read the environment, open the store, get sign-in ready, listen on the rendezvous brokers (retrying in
// the background, 'offline' until one answers), start the Control Center (the local Setup page), and keep the
// tray's status line current. On the very first run it opens the Control Center in the browser.
import { ensureDtlsIdentity } from './rtc.mjs';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rendezvous } from '../../site/js/shared/rendezvous.js';
import { loadConfig } from './config.mjs';
import { createLog } from './log.mjs';
import { HostIpc } from './ipc.mjs';
import { Store } from './store.mjs';
import { Auth } from './auth.mjs';
import { Controller } from './controller.mjs';
import { applyWeriftPatches } from './rtc.mjs';
import { raisePriority } from './priority.mjs';
import { watchNetwork } from './rooms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIRST_UPDATE_CHECK_MS = 60 * 1000;

const firstExisting = paths => paths.find(p => existsSync(p)) ?? null;

async function optionalImport(load, name, log) {
  try {
    return await load();
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(name)) log.info(`${name} is not part of this build; carrying on without it`);
    else log.error(`could not load ${name}:`, e);
    return null;
  }
}

async function main() {
  const config = loadConfig();
  const log = createLog({ home: config.home, level: config.logLevel });
  // stdout carries IPC frames only: anything a library prints goes to the log instead.
  console.log = console.info = console.debug = (...a) => log.debug(...a);
  console.warn = console.error = (...a) => log.warn(...a);
  // Libraries' ExperimentalWarnings (web crypto, post-quantum keys) are noise for users; keep them in debug logs.
  process.removeAllListeners('warning');
  process.on('warning', w => log.debug(`node warning: ${w.name}: ${w.message}`));
  process.on('unhandledRejection', e => log.error('unhandled rejection:', e));
  // A broken pipe means the app is gone: there is nobody left to serve, so stop (the app restarts us if it's still
  // there). Any other error that keeps repeating is a loop: stop rather than spin, and let the app restart us.
  let recentErrors = [];
  process.on('uncaughtException', e => {
    if (e?.code === 'EPIPE' || e?.code === 'ERR_STREAM_DESTROYED') process.exit(0);
    log.error('uncaught exception:', e);
    const now = Date.now();
    recentErrors = recentErrors.filter(t => now - t < 1000);
    recentErrors.push(now);
    if (recentErrors.length > 20) {
      log.error('too many uncaught exceptions in a second; stopping so the app can restart the host');
      process.exit(1);
    }
  });

  log.info(`Roost host ${config.version} starting (node ${process.version}${config.test ? ', TEST MODE' : ''})`);
  if (process.platform === 'win32' && config.secrets !== 'dpapi' && !config.test) {
    log.warn('ROOST_APP_EXE is not set: keeping the secrets in plain secrets.json (start Roost from roost.exe to protect them)');
  }
  raisePriority({ log });
  const patched = applyWeriftPatches();
  if (!patched.unorderedFlag) log.warn('werift: the data channel ordering fix did not apply (werift changed?)');

  // Reading starts once the handlers below are attached (see HostIpc), so the app's HELLO can't be lost.
  const ipc = new HostIpc({ log: log.child('ipc'), autoStart: false });
  const firstRun = !existsSync(join(config.home, 'config.json'));

  let store;
  try {
    store = await Store.open({ home: config.home, secrets: config.secrets, appExe: config.appExe });
    process.on('exit', () => store.flush()); // (written in one go, so it may be done here)
  } catch (e) {
    log.error('could not open the store:', e);
    ipc.command('status', { state: 'error', text: 'Roost couldn’t read its settings or its saved keys. Trying again in half a minute.', macName: '', setupUrl: null, settings: {} });
    ipc.on('close', () => process.exit(1));
    ipc.start();
    setTimeout(() => process.exit(1), 30_000); // the app starts a new host, which tries again
    return;
  }
  // Sign-in time (authenticator codes, lockouts, link expiry). Tests may move it forward; nothing else can.
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;
  const auth = new Auth({ store, config, log: log.child('auth'), now });
  await auth.init();
  await ensureDtlsIdentity(store);

  const rendezvous = new Rendezvous({ brokers: config.brokers, log: m => log.debug(m) });
  const controller = new Controller({ config, store, auth, rendezvous, app: ipc, log, now });
  // Whether viewers can find this PC at all: said whenever that changes (none of the brokers reachable, or one again),
  // so a log shows when the PC was out of reach, and that it came back after a start with no network yet.
  let reachable = null;
  rendezvous.onstatus = () => {
    const n = rendezvous.connectedCount, up = n > 0;
    if (reachable !== null && up !== reachable) {
      if (up) log.info(`rendezvous: ${n} of ${rendezvous.brokers.length} brokers connected again; viewers can find this PC`);
      else log.warn('rendezvous: no broker connected; viewers can\'t find this PC until one is (retrying)');
    }
    reachable = up;
    controller._changed();
  };

  // --- the app ---
  ipc.on('hello', h => controller.handleHello(h));
  ipc.on('event', ev => controller.handleEvent(ev));
  ipc.on('video', f => controller.handleVideo(f));
  ipc.on('audio', f => controller.handleAudio(f));
  ipc.on('error', e => { log.error('IPC stream broken:', e.message); quit(1); });
  ipc.on('close', () => { log.info('the app closed our stdin; quitting'); quit(0); });
  ipc.start();

  let lastStatus = '';
  const pushStatus = () => {
    const status = controller.statusCommand();
    const json = JSON.stringify(status);
    if (json === lastStatus) return;
    lastStatus = json;
    ipc.command('status', status);
  };
  controller.onChange(pushStatus);

  let quitting = false;
  let setup = null;
  async function quit(code = 0, { tellApp = false } = {}) {
    if (quitting) return;
    quitting = true;
    try {
      await controller.shutdown('quit');
      await new Promise(r => setTimeout(r, 300)); // let the goodbyes leave
      await setup?.close?.();
    } catch (e) {
      log.error('error while quitting:', e);
    }
    rendezvous.close();
    // "Quit Roost" in the tray menu: the app waits for this before it quits too.
    if (tellApp) ipc.command('quit', {});
    process.exitCode = code;
    // Give the last frame a moment to reach the app, then go.
    setTimeout(() => process.exit(code), 50);
  }
  controller.onQuit = () => quit(0, { tellApp: true });
  process.on('SIGTERM', () => quit(0));
  process.on('SIGINT', () => quit(0));

  await controller.start();
  // On another network the connections to the brokers are dead, which nothing says until a ping has gone unanswered for half a
  // minute: until then nobody could reach this PC.
  watchNetwork(() => {
    log.info('another network: connecting to the brokers anew');
    rendezvous.reconnectAll();
  });
  pushStatus();
  rendezvous.start(15000).then(
    () => { reachable = true; log.info(`rendezvous: ${rendezvous.connectedCount} of ${rendezvous.brokers.length} brokers connected`); },
    e => { reachable = rendezvous.connectedCount > 0; log.warn(`${e.message}; still trying in the background`); });

  // --- Setup page (built separately; optional so the host still works without it) ---
  const setupMod = await optionalImport(() => import('./setup-server.mjs'), 'setup-server.mjs', log);
  if (setupMod?.startSetupServer) {
    try {
      setup = await setupMod.startSetupServer({
        controller, port: config.setupPort, key: config.setupKey,
        setupDir: firstExisting([join(HERE, 'setup'), join(HERE, '..', 'setup')]),
        opaquePath: firstExisting([
          join(HERE, 'setup', 'vendor', 'opaque', 'index.js'),
          join(HERE, '..', 'setup', 'vendor', 'opaque', 'index.js'),
          join(HERE, '..', '..', 'site', 'js', 'vendor', 'opaque', 'index.js'),
        ]),
        log: log.child('setup'),
      });
      controller.setSetupUrl(setup.url);
      log.info(`Control Center (Setup page) on port ${setup.port}`);
      if (firstRun || config.openSetup) ipc.command('open-url', { url: setup.url });
    } catch (e) {
      log.error('could not start the Control Center (Setup page):', e);
    }
  }

  // --- updates (optional module) ---
  const updater = await optionalImport(() => import('./updater.mjs'), 'updater.mjs', log);
  if (updater?.checkForUpdate) {
    controller.updater = updater;
    // An update that just restarted Roost: say how it went. (The script says so once it has seen this one run for a while.)
    for (const s of [0, 30, 120]) setTimeout(() => controller.takeUpdateResult().catch(() => {}), s * 1000).unref();
    if (!config.test) {
      // The first check a minute after starting; after that the controller's maintenance tick checks daily (every six
      // hours with automatic updates on), and notices an update that is installed but not yet running.
      setTimeout(() => controller.checkForUpdates().catch(e => log.debug(e.message)), FIRST_UPDATE_CHECK_MS).unref();
      // Installed by the installer (roost.exe passes ROOST_INSTALL_DIR): its VERSION file says which version is on
      // disk, so an update that couldn't restart Roost can be finished. A development run has none.
      controller.installDir = config.installDir;
      if (controller.installDir) controller.startMaintenance();
    }
  }

  if (config.test && (config.testRpcFd !== null || config.testRpcPort !== null)) {
    const { startTestRpc } = await import('./test-rpc.mjs');
    startTestRpc(config.testRpcPort !== null ? { port: config.testRpcPort } : config.testRpcFd, controller, log.child('test'), {
      advanceClock: ms => { clockOffset += Math.max(0, Number(ms) || 0); return clockOffset; },
      makeRooms: async () => { await controller.workerRelay.keepRooms(); return controller.workerRelay.rooms.rooms.length; },
      setAuthTimeout: ms => { controller.authTimeoutMs = Math.max(100, Number(ms) || 0); return controller.authTimeoutMs; },
    });
  }
  log.info(`ready as ${store.macName}`);
}

main().catch(e => {
  process.stderr.write(`Roost host failed to start: ${e?.stack ?? e}\n`);
  process.exit(1);
});
