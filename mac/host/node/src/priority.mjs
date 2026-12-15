// The host's JavaScript thread, at the priority of the rest of Perch. Everything goes through it: each video packet
// out, each mouse move in. macOS runs the main thread of a plain child process at the ordinary priority (31) even
// though it counts as user-interactive, while the app's threads get 46-47; so with a game and a few busy programs on
// the Mac, pictures and mouse moves waited their turn here. Setting it needs a native call Node doesn't have
// (os.setPriority needs root to go up), hence the small add-on (native/priority.c).
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = 'perch-priority.node';

// In the app it sits beside node (Contents/Helpers); from source, where build-priority.sh puts it.
export const priorityFiles = (execPath = process.execPath, here = dirname(fileURLToPath(import.meta.url))) =>
  [join(dirname(execPath), FILE), join(here, '../native/build', FILE)];

// True if it was raised. Without the add-on the host runs as it always did.
export function raisePriority({ log, files = priorityFiles(), platform = process.platform } = {}) {
  if (platform !== 'darwin') return false;
  const file = files.find(f => existsSync(f));
  if (!file) { log?.debug('priority: no add-on here; staying at the ordinary priority'); return false; }
  try {
    process.dlopen({ exports: {} }, file);
    return true;
  } catch (e) {
    log?.warn(`priority: could not load ${FILE}: ${e?.message}`);
    return false;
  }
}
