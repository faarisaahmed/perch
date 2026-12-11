// Touchpad mode (a finger moves the computer's pointer, a tap clicks where it is) is on by default on a phone: on a
// screen that small, tapping right on a menu item or a close button in the picture misses more often than not. On a
// tablet the picture is big enough to tap, so it stays off there unless chosen. Whatever was chosen counts.
export const PHONE_MAX_PX = 600; // the screen's shorter side, in CSS pixels: phones are under, tablets over

export function touchpadOn({ pref, touchFirst, screen = globalThis.screen } = {}) {
  if (!touchFirst) return false;
  if (typeof pref === 'boolean') return pref;
  const short = Math.min(screen?.width ?? Infinity, screen?.height ?? Infinity);
  return short < PHONE_MAX_PX;
}
