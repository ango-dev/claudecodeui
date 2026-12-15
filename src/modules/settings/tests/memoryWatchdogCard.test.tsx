import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import MemoryWatchdogCard from '@/modules/settings/tabs/MemoryWatchdogCard';
import type { MemoryWatchdogState } from '@/shared/types';

/**
 * Drives the memory watchdog card against an in-memory stand-in for the
 * /api/memory-watchdog routes, so the real api helpers and envelope parsing
 * are exercised.
 */

type Recorded = { method: string; url: string; body: any };

const GiB = 1024 ** 3;

const BASE: MemoryWatchdogState = {
  settings: { enabled: true, warningPercent: 15, criticalPercent: 5, stopOnCritical: true },
  overridden: [],
  status: {
    supported: true,
    running: true,
    level: 'warning',
    availablePercent: 9.7,
    availableBytes: 1.5 * GiB,
    totalBytes: 16 * GiB,
    checkedAt: '2026-12-14T10:00:00.000Z',
    lastAction: {
      at: '2026-12-14T10:00:00.000Z',
      kind: 'warned',
      sessionId: 'app-1',
      pid: 4812,
      command: 'python3 g3.py',
      rssBytes: 11.2 * GiB,
    },
  },
};

let state: MemoryWatchdogState;
let calls: Recorded[];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function fakeServer(url: string, init: RequestInit = {}): Response {
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  if (url === '/api/memory-watchdog' && method === 'GET') {
    return json(200, { success: true, data: state });
  }
  if (url === '/api/memory-watchdog/settings' && method === 'PUT') {
    state = { ...state, settings: { ...state.settings, ...body } };
    return json(200, { success: true, data: state });
  }
  return json(404, { success: false, error: { code: 'NOT_FOUND', message: 'no route' } });
}

beforeEach(() => {
  state = BASE;
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => fakeServer(url, init)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const saveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
const toggle = (name: string) => screen.getByRole('switch', { name }) as HTMLButtonElement;

describe('MemoryWatchdogCard', () => {
  it('shows free memory, the level and the last action, with the settings', async () => {
    render(<MemoryWatchdogCard />);

    const status = await screen.findByTestId('memory-watchdog-status');
    expect(status.textContent).toContain('Memory available: 9% (1.5 GB of 16.0 GB)');
    expect(status.textContent).toContain('Low');
    expect(status.textContent).toContain('Last: told a session about python3 g3.py (PID 4812, 11.2 GB)');
    expect(toggle('Watch memory').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Stop the process when memory is critical').getAttribute('aria-checked')).toBe('true');
    expect((screen.getByLabelText(/Warn below/) as HTMLInputElement).value).toBe('15');
    expect((screen.getByLabelText(/Critical below/) as HTMLInputElement).value).toBe('5');
    expect(saveButton().disabled).toBe(true);
  });

  it('saves edited thresholds and the stop switch, and refuses a critical level above the warning one', async () => {
    render(<MemoryWatchdogCard />);
    await screen.findByTestId('memory-watchdog-status');

    fireEvent.change(screen.getByLabelText(/Critical below/), { target: { value: '20' } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain('lower than warning');
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);

    fireEvent.change(screen.getByLabelText(/Critical below/), { target: { value: '3' } });
    fireEvent.click(toggle('Stop the process when memory is critical'));
    fireEvent.click(saveButton());
    await screen.findByText('Saved');
    expect(calls.filter((call) => call.method === 'PUT').at(-1)?.body).toEqual({
      enabled: true,
      warningPercent: 15,
      criticalPercent: 3,
      stopOnCritical: false,
    });
    await waitFor(() => expect(saveButton().disabled).toBe(true));
  });

  it('accepts thresholds above 50 up to 90 and 80, and says what the limits are', async () => {
    render(<MemoryWatchdogCard />);
    await screen.findByTestId('memory-watchdog-status');

    const warning = screen.getByLabelText(/Warn below/) as HTMLInputElement;
    const critical = screen.getByLabelText(/Critical below/) as HTMLInputElement;
    expect([warning.min, warning.max, critical.min, critical.max]).toEqual(['2', '90', '1', '80']);
    expect(screen.getByText(/^2 to 90\. A higher value warns earlier\./)).toBeTruthy();
    expect(screen.getByText('1 to 80, and lower than the warning level.')).toBeTruthy();

    // Past the limits: refused before anything is sent, with the limits in the message.
    fireEvent.change(warning, { target: { value: '91' } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Use whole numbers: warning from 2 to 90, critical from 1 to 80 and lower than warning.',
    );
    fireEvent.change(warning, { target: { value: '90' } });
    fireEvent.change(critical, { target: { value: '81' } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain('critical from 1 to 80');
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);

    fireEvent.change(warning, { target: { value: '75' } });
    fireEvent.change(critical, { target: { value: '60' } });
    fireEvent.click(saveButton());
    await screen.findByText('Saved');
    expect(calls.filter((call) => call.method === 'PUT').at(-1)?.body).toMatchObject({ warningPercent: 75, criticalPercent: 60 });
  });

  it('shows a setting pinned by an environment variable read-only, and says when the server is not Linux', async () => {
    state = {
      ...BASE,
      overridden: ['stopOnCritical'],
      status: { supported: false, running: false },
    };
    render(<MemoryWatchdogCard />);

    const status = await screen.findByTestId('memory-watchdog-status');
    expect(status.textContent).toContain('the memory watchdog needs Linux');
    expect(toggle('Stop the process when memory is critical').disabled).toBe(true);
    expect(toggle('Watch memory').disabled).toBe(false);
    expect(screen.getByText('Set by an environment variable on the server.')).toBeTruthy();
  });
});
