import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { afterEach, test } from 'vitest';

import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';

/**
 * The shell's place on screen is written on the shell, not on <html>: the
 * custom properties would otherwise reach every element of the app, and they
 * change on every visual-viewport event while the iOS keyboard moves.
 */

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('style');
});

test('writes the shell offset and height on the shell only, and follows resizes', () => {
  const shell = document.createElement('div');
  document.body.appendChild(shell);
  renderHook(() => useVisualViewportKeyboardOffset({ current: shell }));

  assert.equal(shell.style.getPropertyValue('--app-height'), `${window.innerHeight}px`);
  assert.equal(shell.style.getPropertyValue('--app-offset-top'), '0px');
  assert.equal(document.documentElement.style.getPropertyValue('--app-height'), '');

  Object.defineProperty(window, 'innerHeight', { value: 500, configurable: true });
  window.dispatchEvent(new Event('resize'));
  assert.equal(shell.style.getPropertyValue('--app-height'), '500px');
});
