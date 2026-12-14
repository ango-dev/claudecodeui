import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import type { Project, ProjectSession } from '@/shared/types';

/**
 * The Shell tab reconnected through its auto-connect effect, which re-ran as
 * soon as a failed attempt cleared `isConnecting`: with the server down (a
 * restart) or no network, it opened sockets back to back as fast as they
 * failed. A drop is now retried at once, then with the same jittered backoff as
 * the chat socket, and at once again when the network or the page comes back.
 */

vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;

  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<Record<string, unknown>> = [];

  constructor() {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(JSON.parse(payload) as Record<string, unknown>);
  }

  close() {
    this.readyState = 3;
  }

  serverOpens() {
    this.readyState = 1;
    this.onopen?.();
  }

  serverDrops() {
    this.readyState = 3;
    this.onerror?.();
    this.onclose?.();
  }
}

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });
const sockets = () => FakeSocket.instances;
const latest = () => sockets()[sockets().length - 1] as FakeSocket;

function renderShell() {
  const wsRef = ref<WebSocket | null>(null);
  const clearTerminalScreen = vi.fn();
  const view = renderHook(() =>
    useShellConnection({
      wsRef,
      terminalRef: ref({ write: vi.fn(), cols: 80, rows: 24 } as unknown as Terminal | null),
      fitAddonRef: ref({ fit: vi.fn() } as unknown as FitAddon | null),
      selectedProjectRef: ref<Project | null | undefined>({ fullPath: '/repo', path: '/repo' } as Project),
      selectedSessionRef: ref<ProjectSession | null | undefined>(null),
      initialCommandRef: ref<string | null | undefined>(null),
      isPlainShellRef: ref(true),
      bypassPermissionsRef: ref(false),
      isDarkModeRef: ref(true),
      onProcessCompleteRef: ref<((exitCode: number) => void) | null | undefined>(null),
      isInitialized: true,
      autoConnect: true,
      // As in useShellRuntime: closing on purpose lets go of the socket.
      closeSocket: () => {
        wsRef.current?.close();
        wsRef.current = null;
      },
      clearTerminalScreen,
    }),
  );
  return { view, clearTerminalScreen };
}

let online = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  FakeSocket.instances = [];
  online = true;
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(Math, 'random').mockReturnValue(0.999_999);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a dropped shell socket reattaches at once and sends init without the layout delay', () => {
  renderShell();
  assert.equal(sockets().length, 1);
  act(() => latest().serverOpens());
  act(() => { vi.advanceTimersByTime(200); });
  assert.equal(latest().sent.filter((frame) => frame.type === 'init').length, 1);

  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(10); });
  assert.equal(sockets().length, 2, 'the retry did not wait');

  act(() => latest().serverOpens());
  act(() => { vi.advanceTimersByTime(0); });
  assert.equal(latest().sent.filter((frame) => frame.type === 'init').length, 1, 'init went out on the next tick');
});

test('a server that stays down is not retried in a loop', () => {
  renderShell();
  act(() => latest().serverOpens());
  act(() => latest().serverDrops());

  // Every attempt fails as soon as it is made, for 10 s.
  for (let elapsed = 0; elapsed < 10_000; elapsed += 50) {
    if (latest().readyState === 0) {
      act(() => latest().serverDrops());
    }
    act(() => { vi.advanceTimersByTime(50); });
  }
  // Immediate, then ~0.5, 1, 2, 3, 3 s apart: under ten sockets, not hundreds.
  assert.ok(sockets().length <= 9, `sockets opened while the server was down: ${sockets().length}`);
});

test('the network coming back retries during the backoff', () => {
  renderShell();
  act(() => latest().serverOpens());
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(10); });
  act(() => latest().serverDrops());
  act(() => { vi.advanceTimersByTime(10); });
  const count = sockets().length;

  act(() => { window.dispatchEvent(new Event('online')); });
  act(() => { vi.advanceTimersByTime(0); });
  assert.equal(sockets().length, count + 1);
});

test('disconnecting on purpose does not reconnect', () => {
  const { view } = renderShell();
  act(() => latest().serverOpens());
  act(() => view.result.current.disconnectFromShell({ suppressAutoConnect: true }));
  act(() => { vi.advanceTimersByTime(60_000); });
  assert.equal(sockets().length, 1);
});
