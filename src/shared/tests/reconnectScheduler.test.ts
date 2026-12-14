import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import { createReconnectScheduler, onConnectionResumeSignal } from '@/shared/utils';

/**
 * Reconnecting used to wait a fixed 3 s after every drop, so even a drop that
 * was already over (a server restart, a recycled connection) cost 3 s, and a
 * server that stayed down was retried every 3 s by every open tab. The
 * scheduler retries the first drop at once, then backs off with jitter.
 */

let online = true;
let randomValue = 0.5;
let attempts: number[] = [];

const createScheduler = () => createReconnectScheduler({
  reconnect: () => attempts.push(Date.now()),
  random: () => randomValue,
  isOnline: () => online,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  online = true;
  randomValue = 0.5;
  attempts = [];
});

afterEach(() => {
  vi.useRealTimers();
});

test('the first retry after a drop is immediate', () => {
  const scheduler = createScheduler();
  scheduler.scheduleRetry();
  assert.equal(scheduler.isRetryPending(), true);
  vi.advanceTimersByTime(0);
  assert.deepEqual(attempts, [0]);
  assert.equal(scheduler.isRetryPending(), false);
});

test('repeated failures back off exponentially up to the cap', () => {
  // The top of each jitter range, to read the ceilings directly.
  randomValue = 0.999_999;
  const scheduler = createScheduler();
  const delays: number[] = [];
  for (let failure = 0; failure < 8; failure += 1) {
    const before = Date.now();
    scheduler.scheduleRetry();
    vi.runOnlyPendingTimers();
    delays.push(Date.now() - before);
  }
  assert.deepEqual(delays, [0, 500, 1000, 2000, 3000, 3000, 3000, 3000]);
});

test('each delay is drawn from the upper half of its ceiling, so tabs spread apart', () => {
  const delaysFor = (value: number) => {
    randomValue = value;
    attempts = [];
    vi.setSystemTime(0);
    const scheduler = createScheduler();
    const delays: number[] = [];
    for (let failure = 0; failure < 5; failure += 1) {
      const before = Date.now();
      scheduler.scheduleRetry();
      vi.runOnlyPendingTimers();
      delays.push(Date.now() - before);
    }
    return delays;
  };
  assert.deepEqual(delaysFor(0), [0, 250, 500, 1000, 1500]);
  assert.deepEqual(delaysFor(0.5), [0, 375, 750, 1500, 2250]);
});

test('a socket that opens resets the backoff: the next drop retries at once again', () => {
  const scheduler = createScheduler();
  for (let failure = 0; failure < 4; failure += 1) {
    scheduler.scheduleRetry();
    vi.runOnlyPendingTimers();
  }
  scheduler.reset();
  const before = Date.now();
  scheduler.scheduleRetry();
  vi.advanceTimersByTime(0);
  assert.equal(attempts[attempts.length - 1], before);
});

test('retryNow skips the remaining backoff of a planned retry', () => {
  const scheduler = createScheduler();
  scheduler.scheduleRetry();
  vi.runOnlyPendingTimers();
  scheduler.scheduleRetry();
  vi.runOnlyPendingTimers();
  attempts = [];
  scheduler.scheduleRetry(); // ~1 s away
  vi.advanceTimersByTime(100);
  scheduler.retryNow();
  assert.deepEqual(attempts, [Date.now()]);
  // The planned timer is gone: no second attempt follows.
  vi.advanceTimersByTime(10_000);
  assert.equal(attempts.length, 1);
});

test('retryNow never opens a socket that nothing asked for', () => {
  const scheduler = createScheduler();
  scheduler.retryNow();
  vi.advanceTimersByTime(60_000);
  assert.equal(attempts.length, 0);
});

test('while offline it waits at the cap instead of retrying in a loop, and resumes when online', () => {
  online = false;
  const scheduler = createScheduler();
  scheduler.scheduleRetry();
  vi.advanceTimersByTime(2_999);
  assert.equal(attempts.length, 0, 'no immediate retry with no network');
  // A resume signal while still offline does nothing either.
  scheduler.retryNow();
  assert.equal(attempts.length, 0);

  // Ten minutes offline: one attempt per cap interval, never more.
  for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 3_000) {
    vi.advanceTimersByTime(3_000);
    scheduler.scheduleRetry();
  }
  assert.ok(attempts.length <= 200, `attempts while offline: ${attempts.length}`);

  online = true;
  const count = attempts.length;
  scheduler.retryNow();
  assert.equal(attempts.length, count + 1, 'back online, the planned retry runs at once');
});

test('cancel drops a planned retry', () => {
  const scheduler = createScheduler();
  scheduler.scheduleRetry();
  scheduler.cancel();
  vi.advanceTimersByTime(60_000);
  assert.equal(attempts.length, 0);
  assert.equal(scheduler.isRetryPending(), false);
});

test('a server that stays down is retried every 1.5 to 3 s per tab, never faster', () => {
  const scheduler = createScheduler();
  // Each attempt fails as soon as it is made.
  for (let i = 0; i < 100; i += 1) {
    scheduler.scheduleRetry();
    vi.runOnlyPendingTimers();
  }
  const gaps = attempts.slice(10).map((at, index) => at - attempts[index + 9]);
  assert.ok(gaps.every((gap) => gap >= 1_500 && gap <= 3_000), `gaps: ${gaps.join(',')}`);
});

test('the resume signal fires on online, a page shown again, pageshow and focus, but not on hiding', () => {
  const reasons: string[] = [];
  const stop = onConnectionResumeSignal((reason) => reasons.push(reason));
  let visibility: DocumentVisibilityState = 'hidden';
  const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);

  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('focus'));
  assert.deepEqual(reasons, ['online', 'visible', 'pageshow', 'focus']);

  stop();
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('focus'));
  assert.equal(reasons.length, 4, 'no signal after the listeners are removed');
  visibilitySpy.mockRestore();
});
