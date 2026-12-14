import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useIdlePrefetch } from '@/shared/hooks/useIdlePrefetch';

/**
 * The workspace's on-demand panels (Files, Shell, Git, Settings) are fetched
 * once the page has settled, so their first open does not wait on the
 * network; never when the browser asks to save data, and never for a page
 * that has already gone.
 */

const setConnection = (connection: unknown) => {
  Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
};

beforeEach(() => {
  vi.useFakeTimers();
  setConnection(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  setConnection(undefined);
});

test('fetches every chunk once the page has settled, and only then', async () => {
  const loaders = [vi.fn(async () => ({})), vi.fn(async () => ({}))];
  renderHook(() => useIdlePrefetch(loaders));

  await vi.advanceTimersByTimeAsync(1_000);
  assert.equal(loaders[0].mock.calls.length, 0);

  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal(loaders[0].mock.calls.length, 1);
  assert.equal(loaders[1].mock.calls.length, 1);
});

test('fetches one chunk at a time', async () => {
  let finishFirst: () => void = () => undefined;
  const loaders = [
    vi.fn(() => new Promise<void>((resolve) => {
      finishFirst = resolve;
    })),
    vi.fn(async () => ({})),
  ];
  renderHook(() => useIdlePrefetch(loaders));
  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal(loaders[0].mock.calls.length, 1);
  assert.equal(loaders[1].mock.calls.length, 0);

  finishFirst();
  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal(loaders[1].mock.calls.length, 1);
});

test('a failed fetch is swallowed for the panel to retry', async () => {
  const loaders = [vi.fn(async () => {
    throw new Error('Failed to fetch dynamically imported module');
  })];
  renderHook(() => useIdlePrefetch(loaders));
  vi.advanceTimersByTime(10_000);
  await vi.runAllTimersAsync();
  assert.equal(loaders[0].mock.calls.length, 1);
});

test('fetches nothing when the browser asks to save data', () => {
  setConnection({ saveData: true });
  const loaders = [vi.fn(async () => ({}))];
  renderHook(() => useIdlePrefetch(loaders));
  vi.advanceTimersByTime(10_000);
  assert.equal(loaders[0].mock.calls.length, 0);
});

test('fetches nothing once unmounted', () => {
  const loaders = [vi.fn(async () => ({}))];
  const { unmount } = renderHook(() => useIdlePrefetch(loaders));
  unmount();
  vi.advanceTimersByTime(10_000);
  assert.equal(loaders[0].mock.calls.length, 0);
});
