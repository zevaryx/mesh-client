import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installWebMobile,
  isIosBrowser,
  KEYBOARD_MIN_HEIGHT_PX,
  keyboardState,
  mobileViewportContent,
} from './webMobile';

const root = document.documentElement;
let media: Record<string, boolean>;
let visual: EventTarget & { height: number; scale: number };
let dispose: (() => void) | undefined;

beforeEach(() => {
  media = { '(max-width: 767px)': true, '(hover: none)': true };
  vi.stubGlobal('matchMedia', (query: string) => {
    const list = new EventTarget();
    Object.defineProperty(list, 'matches', { get: () => media[query] ?? false });
    return list;
  });
  visual = Object.assign(new EventTarget(), { height: 844, scale: 1 });
  vi.stubGlobal('visualViewport', visual);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('innerWidth', 390);
  document.head.innerHTML = '<meta name="viewport" content="width=device-width">';
  document.body.innerHTML = '';
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  for (const name of ['data-mesh-mobile', 'data-mobile-nav', 'data-mobile-keyboard']) {
    root.removeAttribute(name);
  }
  root.removeAttribute('style');
});

const viewport = () => document.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content;

describe('installWebMobile', () => {
  it('turns the upstream mobile layer on for a phone', () => {
    dispose = installWebMobile();
    expect(root.dataset.meshMobile).toBe('web');
    expect(root.dataset.mobileNav).toBe('bar');
    expect(viewport()).toContain('viewport-fit=cover');
  });

  it('keeps the rail on a wide touch screen', () => {
    media['(max-width: 767px)'] = false;
    dispose = installWebMobile();
    expect(root.dataset.mobileNav).toBe('rail');
  });

  it('leaves a desktop browser alone', () => {
    media = {};
    dispose = installWebMobile();
    expect(root.dataset.meshMobile).toBeUndefined();
    expect(viewport()).toBe('width=device-width');
  });

  it('reports the keyboard only while a text field has focus', () => {
    document.body.innerHTML = '<textarea></textarea>';
    dispose = installWebMobile();
    visual.height = 500;
    visual.dispatchEvent(new Event('resize'));
    expect(root.dataset.mobileKeyboard).toBeUndefined();

    document.querySelector('textarea')?.focus();
    expect(root.dataset.mobileKeyboard).toBe('open');
    expect(root.style.getPropertyValue('--mobile-keyboard-inset')).toBe('344px');

    visual.height = 844;
    visual.dispatchEvent(new Event('resize'));
    expect(root.dataset.mobileKeyboard).toBeUndefined();
    expect(root.style.getPropertyValue('--mobile-keyboard-inset')).toBe('0px');
  });

  it('does not take pinch zoom for a keyboard', () => {
    document.body.innerHTML = '<textarea></textarea>';
    dispose = installWebMobile();
    document.querySelector('textarea')?.focus();
    Object.assign(visual, { height: 422, scale: 2 });
    visual.dispatchEvent(new Event('resize'));
    expect(root.dataset.mobileKeyboard).toBeUndefined();
  });

  it('opens a message’s hover-only actions on tap', () => {
    document.body.innerHTML =
      '<div id="row" class="group/msg"><span id="text">hi</span>' +
      '<div class="message-actions-bar opacity-0"><button>Copy</button></div></div>';
    dispose = installWebMobile();
    document.getElementById('text')?.click();
    expect(document.getElementById('row')?.hasAttribute('data-mobile-actions-open')).toBe(true);
  });
});

describe('keyboardState', () => {
  const full = { typing: true, fullHeight: 800, layoutHeight: 800 };

  it('ignores browser bars that hide on scroll', () => {
    const visibleHeight = 800 - KEYBOARD_MIN_HEIGHT_PX;
    expect(keyboardState({ ...full, visibleHeight })).toEqual({ open: false, inset: 0 });
  });

  it('has no inset where the browser resizes the page itself', () => {
    expect(keyboardState({ ...full, visibleHeight: 480, layoutHeight: 480 })).toEqual({
      open: true,
      inset: 0,
    });
  });
});

describe('viewport', () => {
  it('fixes the scale on iOS only, so Android keeps pinch zoom', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
    expect(isIosBrowser({ userAgent: 'Mozilla/5.0 (iPhone; CPU)', maxTouchPoints: 5 })).toBe(true);
    expect(isIosBrowser({ userAgent: mac, maxTouchPoints: 5 })).toBe(true);
    expect(isIosBrowser({ userAgent: mac, maxTouchPoints: 0 })).toBe(false);
    expect(mobileViewportContent(true)).toContain('maximum-scale=1.0');
    expect(mobileViewportContent(false)).not.toContain('maximum-scale');
  });
});
