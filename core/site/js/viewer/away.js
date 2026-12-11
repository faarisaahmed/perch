// Coming back to the page after a while away (another app on a phone, another tab). A phone stops a hidden page, so
// a connection that died meanwhile is only noticed once the browser gives up on it: its "disconnected", then
// LOST_AFTER_MS (8 s) more, then the 3-second countdown to reconnecting by itself. The iPhone's sessions in host.log
// end "disconnected" and are signed into again 7 to 21 seconds later (December 2026). So on coming back the page asks
// the computer for a pong: no answer in PROBE_MS and the connection is lost now. And a drop the person didn't watch
// happen (while away, or in the first moments back) reconnects at once, with no countdown to wait out.
export const AWAY_MS = 5000;       // hidden at least this long: check the connection on coming back
export const PROBE_MS = 2500;      // no pong this long after coming back: the connection is gone
export const JUST_BACK_MS = 10000; // a drop this soon after coming back wasn't watched either

export class Away {
  constructor({ now = () => performance.now(), hidden = () => document.visibilityState === 'hidden' } = {}) {
    this.now = now;
    this.hidden = hidden;
    this.hiddenAt = hidden() ? now() : null;
    this.backAt = -Infinity;
  }

  // On visibilitychange. True when back from long enough away to check the connection.
  change() {
    const t = this.now();
    if (this.hidden()) {
      this.hiddenAt ??= t;
      return false;
    }
    const since = this.hiddenAt;
    this.hiddenAt = null;
    if (since === null || t - since < AWAY_MS) return false;
    this.backAt = t;
    return true;
  }

  // A drop now went unseen: the page is hidden, or only just back.
  unseen() {
    return this.hidden() || this.now() - this.backAt < JUST_BACK_MS;
  }
}
