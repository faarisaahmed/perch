// What the first-run cards and the "Gestures and shortcuts" sheet say, worked out from the controls as they are now
// (viewer/bindings.js), so they stay true after anything is changed in Settings > Controls. Pure functions only
// (tested in Node); viewer/viewer.js shows them.
//
// ctx: { kind: 'phone' | 'touch' | 'computer', touchpad, apple, swapCtrlCmd, canCapture, gestures, mouseButtons,
//        hotkeys, swipe, padSwipe }
import { GESTURES, MOUSE_BUTTONS, bindingOf, describe, hotkeysOf, comboLabel } from './bindings.js';

// Which first-run cards and help a device gets: a phone (with the bird), any other touch screen, or a computer.
export function deviceKind({ touchFirst = false, phone = false } = {}) {
  if (phone) return 'phone';
  return touchFirst ? 'touch' : 'computer';
}

// What "next" and "previous" do under each swipe setting (viewer/shortcuts.js SWIPE_ACTIONS).
const SWIPE_WORDS = {
  spaces: ['The desktop to the right', 'The desktop to the left'],
  apps: ['The next app (⌘Tab)', 'The app before'],
  windows: ['This app’s next window', 'This app’s window before'],
  tabs: ['The next browser tab', 'The browser tab before'],
};

// A binding in plain words, with the swipe setting's own meaning for "next" and "previous".
export function describeFor(to, { swipe = 'spaces' } = {}) {
  if (to === 'swipe:next' || to === 'swipe:prev') {
    const w = SWIPE_WORDS[swipe];
    return w ? w[to === 'swipe:next' ? 0 : 1] : 'Nothing';
  }
  if (to === 'view:reset') return 'Zoom back out to the whole screen';
  return describe(to);
}

const lower = s => s.charAt(0).toLowerCase() + s.slice(1);
const gesture = (ctx, id) => bindingOf(GESTURES, ctx.gestures, id);
// The first gesture that does `to`, if any.
const gestureFor = (ctx, to) => GESTURES.find(g => gesture(ctx, g.id) === to) ?? null;
const hotkeyFor = (ctx, to) => hotkeysOf(ctx.hotkeys).find(h => h.to === to) ?? null;

// The help sheet: sections of [how, what] rows, only those for this device.
export function helpSections(ctx) {
  const out = [];
  const touch = ctx.kind !== 'computer';
  const label = combo => comboLabel(combo, { apple: !!ctx.apple });

  if (touch) {
    const rows = ctx.touchpad
      ? [['Move a finger', 'Move the Mac’s pointer, like a laptop’s touchpad'], ['Tap', 'Click where the pointer is'],
          ['Tap twice', 'Double click'], ['Hold a moment, then move', 'Drag (select text, move files)']]
      : [['Tap', 'Click'], ['Tap twice', 'Double click'], ['Hold a moment, then move', 'Drag (select text, move files)']];
    rows.push(['Two fingers, moving', 'Scroll'], ['Pinch', 'Zoom in or out here (the Mac stays as it is)']);
    for (const g of GESTURES) {
      const to = gesture(ctx, g.id);
      if (to !== 'none') rows.push([g.label, describeFor(to, ctx)]);
    }
    out.push({ id: 'touch', title: 'Touch', rows });
  } else {
    const rows = [['Click and right click', 'The same on the Mac'], ['Scroll', 'Scrolls the Mac']];
    for (const b of MOUSE_BUTTONS) {
      const to = bindingOf(MOUSE_BUTTONS, ctx.mouseButtons, b.id);
      if (to !== 'none') rows.push([b.label.replace(/ \(.*\)$/, ''), describeFor(to, ctx)]);
    }
    const pad = SWIPE_WORDS[ctx.padSwipe];
    if (pad) rows.push(['Two fingers sideways on a touchpad', `${pad[0]}, or the one before`]);
    if (ctx.canCapture) rows.push(['Esc, while the mouse is captured', 'Lets go of the mouse']);
    out.push({ id: 'mouse', title: 'Mouse and touchpad', rows });
  }

  const keys = [];
  if (touch) {
    keys.push(['The keyboard button', 'Opens the keyboard (a tap in a text box on the Mac opens it too)'],
      ['⌘ on the keys bar', 'Special keys: ⌘ ⌥ ⌃ ⇧, Esc, Tab, arrows and your own']);
  } else {
    keys.push(['Every key', 'Goes to the Mac']);
    if (!ctx.apple && ctx.swapCtrlCmd) keys.push(['Ctrl', 'Works as ⌘: Ctrl+C copies, Ctrl+V pastes']);
  }
  // Perch's own shortcuts: on a computer, and on a tablet with a keyboard attached (a phone rarely has one).
  if (ctx.kind !== 'phone') {
    for (const h of hotkeysOf(ctx.hotkeys)) keys.push([label(h.combo), describeFor(h.to, ctx)]);
  }
  if (!touch) keys.push(['Esc twice', 'Brings back this computer’s pointer, if it was hidden']);
  out.push({ id: 'keys', title: ctx.kind === 'touch' ? 'Keyboard (and a keyboard attached)' : 'Keyboard', rows: keys });

  const perch = ctx.kind === 'phone'
    ? [['The bird', 'Quick buttons, Settings and the search. It sings the connection: three notes and green is good, two and yellow slow, one and red poor'],
        ['Hold the bird', 'Your shortcuts in a wheel around it: slide onto one and let go. The pencil in the middle changes them'],
        ['Drag the bird', 'Moves it up, down or to the other side']]
    : [['The bar', 'Picture, sound, displays and Settings. The bird on it sings the connection: three notes and green is good, two and yellow slow, one and red poor'],
        ['The bar’s grip ⠿', 'Drag it to slide the bar along its edge, or pull it away to another edge'],
        ['Shrink the bar', 'Leaves just the bird. Drag the bird anywhere along the edges; click it for the bar again']];
  const search = hotkeyFor(ctx, 'act:search');
  perch.push(['Search', search && ctx.kind !== 'phone'
    ? `Finds anything: “paste”, “sharp”, “frozen”… (${label(search.combo)})`
    : 'Finds anything: “paste”, “sharp”, “frozen”…']);
  out.push({ id: 'perch', title: 'Perch', rows: perch });
  return out;
}

// The three cards shown the first time on each kind of device: how to click, how to scroll and zoom (or type), and
// where everything else is. art: what the card shows (an icon name of ui/icons.js, or 'bird').
export function introCards(ctx) {
  const search = hotkeyFor(ctx, 'act:search');
  const label = combo => comboLabel(combo, { apple: !!ctx.apple });
  if (ctx.kind === 'computer') {
    return [
      { art: 'pointer', title: 'Your mouse and keys go to the Mac',
        body: 'Click, scroll and type as if you were sitting at it.' +
          (!ctx.apple && ctx.swapCtrlCmd ? ' Ctrl works as ⌘: Ctrl+C copies, Ctrl+V pastes.' : '') },
      { art: 'settings', title: 'Everything else is on the bar',
        body: 'Picture quality, sound, displays and Settings. The bird on the bar turns yellow or red when the connection is slow. Drag the grip ⠿ to move the bar, or shrink it to just the bird.' },
      { art: 'search', title: 'Search for anything',
        body: (search ? `Press ${label(search.combo)}, or the magnifier, ` : 'Press the magnifier ') +
          'and type what you want: “paste”, “sharp”, “frozen”. Gestures, buttons and shortcuts can all be changed in Settings, Controls.' },
    ];
  }
  const long = gesture(ctx, 'longPress');
  const click = ctx.touchpad
    ? { art: 'pointer', title: 'Your finger is the pointer',
        body: 'Move a finger anywhere to move the Mac’s pointer, and tap to click where it is.' +
          (long !== 'none' ? ` Long press: ${lower(describeFor(long, ctx))}.` : '') }
    : { art: 'pointer', title: 'Tap to click',
        body: 'Tap to click and tap twice to double click.' +
          (long !== 'none' ? ` Long press: ${lower(describeFor(long, ctx))}.` : '') + ' Hold a moment, then move, to drag.' };
  const reset = gestureFor(ctx, 'view:reset');
  const side = gesture(ctx, 'swipeLeft');
  const scroll = { art: 'zoom', title: 'Two fingers to scroll',
    body: 'Pinch to zoom in close' + (reset ? `; ${lower(reset.label)} to see the whole screen again.` : '.') +
      (side !== 'none' ? ` Three fingers sideways: ${lower(describeFor(side, ctx))}.` : '') };
  const rest = ctx.kind === 'phone'
    ? { art: 'bird', title: 'The bird has everything else',
        body: 'Tap it for the special keys, sound, picture quality and Settings, with a search that finds anything. Hold it for your shortcuts, game controls among them. The keyboard button sits under it. Drag the bird to move it.' }
    : { art: 'settings', title: 'Everything else is on the bar',
        body: 'The keyboard, special keys, sound, picture quality and Settings, with a search that finds anything. Tap the small tab at the edge if the bar has tucked itself away.' };
  return [click, scroll, rest];
}

// One-time tips, shown the first time something happens (viewer.js _tip). Each is {title, body}, or null when
// there's nothing worth saying (say, nothing zooms back out).
export function tipFor(id, ctx) {
  if (id === 'keyboard') {
    return { title: 'Special keys are above the keyboard.', body: '⌘ ⌥ ⌃ ⇧, Esc, Tab and arrows. Tap ＋ there to add your own.' };
  }
  if (id === 'zoom') {
    const reset = gestureFor(ctx, 'view:reset');
    if (reset) return { title: 'Zoomed in.', body: `${reset.label} to see the whole screen again.` };
    return { title: 'Zoomed in.', body: ctx.kind === 'phone' ? 'Zoom out is one of the bird’s buttons.' : 'Zoom back out is in Settings.' };
  }
  if (id === 'swipe') {
    const left = describeFor(gesture(ctx, 'swipeLeft'), ctx), right = describeFor(gesture(ctx, 'swipeRight'), ctx);
    return { title: 'Three-finger swipe.', body: `To the left: ${lower(left)}; to the right: ${lower(right)}.` };
  }
  return null;
}
