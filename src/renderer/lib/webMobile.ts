/**
 * The web UI on phones and tablets.
 *
 * The layout itself is the app's own compact shell (bottom bar and More sheet below 768px). This
 * adds upstream's touch layer for its iOS / Android apps, reused unchanged from `mobile/src`:
 * - `mobileShell.css`: safe areas, dynamic viewport height, touch-sized message actions, dialogs
 *   that fit above the keyboard. Scoped to `html[data-mesh-mobile]`, which only this module sets.
 * - `touchMessageActions.ts`: tap a message to open the actions a mouse reveals on hover.
 * - `keyboardPopupTap.ts`: popups opened while typing survive the keyboard closing.
 *
 * Upstream's viewport tracker reads the keyboard and folds from native plugins; a browser has
 * none, so the keyboard is inferred here from the visible height. Loaded only in the web UI
 * (`main.tsx`), as its own chunk.
 */
import '../../../mobile/src/mobileShell.css';
import './webMobile.css';

import { installKeyboardPopupTap } from '../../../mobile/src/viewport/keyboardPopupTap';
import { installTouchMessageActions } from '../../../mobile/src/viewport/touchMessageActions';
import { SHELL_COMPACT_QUERY } from './bottomNav';

/** No hover: a touch screen is the main pointer (phones, tablets), whatever the width. */
const TOUCH_QUERY = '(hover: none)';
/** Browser bars that hide on scroll change the height by less than this; keyboards by more. */
export const KEYBOARD_MIN_HEIGHT_PX = 120;

const TEXT_FIELD =
  'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], ' +
  'input[type="url"], input[type="tel"], input[type="number"], input[type="password"], ' +
  '[contenteditable=""], [contenteditable="true"]';

/** iPhone / iPad Safari and home-screen apps (iPadOS reports itself as a Mac). */
export function isIosBrowser(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): boolean {
  return (
    /\b(?:iPhone|iPad|iPod)\b/.test(nav.userAgent) ||
    (/\bMacintosh\b/.test(nav.userAgent) && nav.maxTouchPoints > 1)
  );
}

/**
 * `viewport-fit=cover` lets the page pad itself with the safe-area insets, and `resizes-content`
 * keeps the composer above the keyboard (Chrome, Firefox). iOS zooms the page into any focused
 * field under 16px unless the maximum scale is 1; it still allows pinch zoom. Other browsers would
 * take that as "no pinch zoom", so only iOS gets it.
 */
export function mobileViewportContent(ios: boolean): string {
  return (
    'width=device-width, initial-scale=1.0, viewport-fit=cover, ' +
    `interactive-widget=resizes-content${ios ? ', maximum-scale=1.0' : ''}`
  );
}

export interface KeyboardInputs {
  /** A text field has focus (nothing else opens the keyboard). */
  typing: boolean;
  /** Tallest visible height seen at this width (no keyboard, browser bars hidden). */
  fullHeight: number;
  /** Visible height in CSS px at scale 1. */
  visibleHeight: number;
  /** Layout viewport height (iOS keeps it when the keyboard opens). */
  layoutHeight: number;
}

/** Keyboard state, and how much of the layout viewport it covers. */
export function keyboardState(i: KeyboardInputs): { open: boolean; inset: number } {
  const open = i.typing && i.fullHeight - i.visibleHeight > KEYBOARD_MIN_HEIGHT_PX;
  return { open, inset: open ? Math.max(0, Math.round(i.layoutHeight - i.visibleHeight)) : 0 };
}

/** Apply the touch layer and keep its attributes current. Returns a disposer (tests). */
export function installWebMobile(): () => void {
  const root = document.documentElement;
  const compact = window.matchMedia(SHELL_COMPACT_QUERY);
  const touch = window.matchMedia(TOUCH_QUERY);
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const originalViewport = meta?.content;
  let fullHeight = 0;
  let fullHeightWidth = 0;

  const update = (): void => {
    const mobile = compact.matches || touch.matches;
    if (!mobile) {
      delete root.dataset.meshMobile;
      delete root.dataset.mobileNav;
      delete root.dataset.mobileKeyboard;
      root.style.removeProperty('--mobile-keyboard-inset');
      if (meta && originalViewport !== undefined) meta.content = originalViewport;
      return;
    }
    root.dataset.meshMobile = 'web';
    root.dataset.mobileNav = compact.matches ? 'bar' : 'rail';
    const content = mobileViewportContent(isIosBrowser(navigator));
    if (meta && meta.content !== content) meta.content = content;

    const vv = window.visualViewport;
    // Pinch zoom shrinks the visual viewport too; at scale 1 only the keyboard does.
    const visibleHeight = vv ? vv.height * vv.scale : window.innerHeight;
    const width = window.innerWidth;
    if (width !== fullHeightWidth) {
      // Rotated or resized: start over (a keyboard open right now is seen on the next change).
      fullHeightWidth = width;
      fullHeight = visibleHeight;
    }
    fullHeight = Math.max(fullHeight, visibleHeight);
    const { open, inset } = keyboardState({
      typing: document.activeElement?.matches(TEXT_FIELD) ?? false,
      fullHeight,
      visibleHeight,
      layoutHeight: window.innerHeight,
    });
    if (open) root.dataset.mobileKeyboard = 'open';
    else delete root.dataset.mobileKeyboard;
    root.style.setProperty('--mobile-keyboard-inset', `${String(inset)}px`);
    // iOS pans the page to reveal the field; the shell already ends above the keyboard.
    if (inset > 0 && window.scrollY !== 0) window.scrollTo(0, 0);
  };

  const abort = new AbortController();
  const opts = { signal: abort.signal };
  compact.addEventListener('change', update, opts);
  touch.addEventListener('change', update, opts);
  window.addEventListener('resize', update, opts);
  window.visualViewport?.addEventListener('resize', update, opts);
  document.addEventListener('focusin', update, opts);
  document.addEventListener('focusout', update, opts);
  const removeActions = installTouchMessageActions();
  const removePopupTap = installKeyboardPopupTap();
  update();
  return () => {
    abort.abort();
    removeActions();
    removePopupTap();
  };
}
