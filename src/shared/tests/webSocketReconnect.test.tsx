import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent } from '@/shared/types';

/**
 * Reconnecting is what a phone or iPad does all day: the device sleeps, the
 * app is backgrounded, the network switches between Wi-Fi and cellular, the
 * server restarts. The provider used to wait a fixed 3 s after a close and
 * never noticed a socket that died without closing. Now it retries a drop at
 * once (then backs off), retries at once when the page comes back or the
 * network returns, and checks a quiet socket with `chat.ping`, replacing it if
 * nothing answers.
 */

vi.mock('@/modules/auth', () => {
  const user = { id: 1 };
  return { useAuth: () => ({ user, token: 'token-1', isLoading: false }) };
});

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  serverOpens() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  serverSends(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  serverDrops() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

const { WebSocketProvider, useWebSocket } = await import('@/shared/context/WebSocketContext');

let visibility: DocumentVisibilityState = 'visible';
let online = true;
let received: ServerEvent[] = [];
let lastWs: WebSocket | null = null;

function RecordEvents() {
  const { subscribe, ws } = useWebSocket();
  useEffect(() => subscribe((event) => { received.push(event); }), [subscribe]);
  useEffect(() => {
    lastWs = ws;
  }, [ws]);
  return null;
}

const renderProvider = () => render(<WebSocketProvider><RecordEvents /></WebSocketProvider>);
const sockets = () => FakeWebSocket.instances;
const latest = () => sockets()[sockets().length - 1] as FakeWebSocket;
const pings = (socket: FakeWebSocket) => socket.sent.filter((frame) => frame.type === 'chat.ping');

/** Renders the provider with one open socket, the clock at 0 and nothing recorded. */
const renderConnected = () => {
  const view = renderProvider();
  act(() => latest().serverOpens());
  received = [];
  return view;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  FakeWebSocket.instances = [];
  visibility = 'visible';
  online = true;
  received = [];
  lastWs = null;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(Math, 'random').mockReturnValue(0.999_999);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a dropped socket is replaced at once, and the reconnect is announced', () => {
  renderConnected();
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(0); });
  assert.equal(sockets().length, 2, 'the retry did not wait');

  act(() => latest().serverOpens());
  assert.ok(received.some((event) => event.kind === 'websocket_reconnected'));
  assert.equal(lastWs, latest() as unknown as WebSocket, 'consumers get the new socket');
});

test('a server that stays down is retried with growing delays, not in a loop', () => {
  renderConnected();
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(0); });
  assert.equal(sockets().length, 2);

  // Each attempt is refused as soon as it is made.
  const attemptTimes: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    const count = sockets().length;
    act(() => latest().serverDrops());
    while (sockets().length === count) {
      act(() => { vi.advanceTimersByTime(50); });
    }
    attemptTimes.push(Date.now());
  }
  const gaps = attemptTimes.map((at, index) => at - (index === 0 ? 0 : attemptTimes[index - 1]));
  assert.deepEqual(gaps, [500, 1000, 2000, 3000, 3000, 3000]);
});

test('the network coming back, or the page being shown again, retries at once', () => {
  renderConnected();
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(0); });
  // The immediate retry fails too: the next one is planned ~500 ms away.
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(100); });
  assert.equal(sockets().length, 2);

  act(() => { window.dispatchEvent(new Event('online')); });
  assert.equal(sockets().length, 3, 'online retried without waiting out the backoff');

  act(() => latest().serverDrops());
  act(() => { window.dispatchEvent(new Event('pageshow')); });
  assert.equal(sockets().length, 4, 'an iOS home-screen app resuming retried at once');

  act(() => latest().serverDrops());
  visibility = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.equal(sockets().length, 4, 'hiding the page is no reason to retry');
  visibility = 'visible';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.equal(sockets().length, 5, 'showing it again is');

  // A socket that is still handshaking is not doubled by another signal.
  act(() => { window.dispatchEvent(new Event('focus')); });
  assert.equal(sockets().length, 5);
});

test('with no network, nothing is retried until the browser is back online', () => {
  renderConnected();
  online = false;
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(2_900); });
  assert.equal(sockets().length, 1, 'no retry storm while offline');
  act(() => { window.dispatchEvent(new Event('focus')); });
  assert.equal(sockets().length, 1);

  online = true;
  act(() => { window.dispatchEvent(new Event('online')); });
  assert.equal(sockets().length, 2);
});

test('a socket that stays silent when the page comes back is replaced within the probe timeout', () => {
  renderConnected();
  const stale = latest();
  // The phone slept: no frame for a while, and the socket still reads as open.
  act(() => { vi.advanceTimersByTime(4_000); });
  visibility = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  visibility = 'visible';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.equal(pings(stale).length, 1, 'the quiet socket is asked whether it is alive');

  act(() => { vi.advanceTimersByTime(1_999); });
  assert.equal(sockets().length, 1);
  // The new socket follows within a timer tick.
  act(() => { vi.advanceTimersByTime(1); });
  act(() => { vi.advanceTimersByTime(10); });
  assert.equal(sockets().length, 2, 'no answer: a new socket is opened at once');
  assert.equal(stale.readyState, FakeWebSocket.CLOSED, 'the dead socket is closed');

  act(() => latest().serverOpens());
  assert.ok(received.some((event) => event.kind === 'websocket_reconnected'), 'consumers catch up as after any drop');
});

test('a socket that answers the probe is kept, and the pong is not passed on', () => {
  renderConnected();
  act(() => { vi.advanceTimersByTime(4_000); });
  act(() => { window.dispatchEvent(new Event('pageshow')); });
  assert.equal(pings(latest()).length, 1);

  act(() => latest().serverSends({ kind: 'pong' }));
  act(() => { vi.advanceTimersByTime(10_000); });
  assert.equal(sockets().length, 1);
  assert.ok(!received.some((event) => event.kind === 'pong'));
});

test('a socket that just delivered a frame is trusted without a probe', () => {
  renderConnected();
  act(() => { vi.advanceTimersByTime(4_000); });
  act(() => latest().serverSends({ kind: 'session_upserted' }));
  act(() => { window.dispatchEvent(new Event('focus')); });
  assert.equal(pings(latest()).length, 0);
});

test('a visible page checks a quiet socket on its own, and replaces it if it is dead', () => {
  renderConnected();
  act(() => { vi.advanceTimersByTime(7_000); });
  assert.equal(pings(latest()).length, 0, 'not checked before 8 s of silence');
  act(() => { vi.advanceTimersByTime(1_000); });
  assert.equal(pings(latest()).length, 1);

  act(() => { vi.advanceTimersByTime(4_000); });
  act(() => { vi.advanceTimersByTime(10); });
  assert.equal(sockets().length, 2, 'the silent socket was replaced');
});

test('a hidden page does not ping; it checks when shown again', () => {
  renderConnected();
  visibility = 'hidden';
  act(() => { vi.advanceTimersByTime(60_000); });
  assert.equal(pings(latest()).length, 0);
});

test('unmounting cancels a planned retry', () => {
  const view = renderConnected();
  act(() => latest().serverDrops());
  view.unmount();
  act(() => { vi.advanceTimersByTime(60_000); });
  assert.equal(sockets().length, 1);
});
