import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';

// An iPad home-screen app in landscape: the screen is 1194 x 834, and the
// status bar takes 24pt off the top when it is solid.
const SCREEN = { width: 1194, height: 834 };
const STATUS_BAR = 24;

function Probe() {
  useVisualViewportKeyboardOffset();
  return null;
}

const setStatusBarStyle = (content: string) => {
  let meta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'apple-mobile-web-app-status-bar-style');
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', content);
};

const appHeight = () => document.documentElement.style.getPropertyValue('--app-height');

describe('home-screen app height', () => {
  const originalScreen = window.screen;

  beforeEach(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    Object.defineProperty(window, 'screen', { configurable: true, value: { ...SCREEN } });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: SCREEN.width });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: SCREEN.height - STATUS_BAR });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
  });

  afterEach(() => {
    Object.defineProperty(window, 'screen', { configurable: true, value: originalScreen });
    document.documentElement.style.removeProperty('--app-height');
    document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.remove();
  });

  it('fills the viewport under a solid status bar, so the bottom stays on screen', () => {
    setStatusBarStyle('black');
    render(<Probe />);
    expect(appHeight()).toBe(`${SCREEN.height - STATUS_BAR}px`);
  });

  it('also with the light theme\'s solid status bar', () => {
    setStatusBarStyle('default');
    render(<Probe />);
    expect(appHeight()).toBe(`${SCREEN.height - STATUS_BAR}px`);
  });

  it('still fills the whole screen under a translucent status bar', () => {
    setStatusBarStyle('black-translucent');
    render(<Probe />);
    expect(appHeight()).toBe(`${SCREEN.height}px`);
  });
});
