// The host above ordinary programs, so a busy PC doesn't keep it waiting: every video packet out and every mouse move
// in goes through its one thread. "Above normal" needs no administrator rights, and the host uses a small part of one
// core, so a game hardly notices. (Perch does the same on the Mac, where it takes an add-on.)
import os from 'node:os';

// True if it was raised.
export function raisePriority({ log, platform = process.platform, set = os.setPriority } = {}) {
  if (platform !== 'win32') return false;
  try {
    set(0, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    return true;
  } catch (e) {
    log?.warn(`priority: could not raise it: ${e?.message}`);
    return false;
  }
}
