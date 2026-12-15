import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import NotificationDiscordCard from '@/modules/settings/tabs/NotificationDiscordCard';
import type { NotificationDiscordDelivery, NotificationDiscordState } from '@/shared/types';

/**
 * Drives the Discord card against an in-memory stand-in for the
 * /api/notifications/discord routes, so the real api helpers, envelope parsing
 * and error-code mapping are exercised.
 */

type Recorded = { method: string; url: string; body: any };

const TOKEN = `${'Zx9_-'.repeat(13)}QWER`;
const VALID_URL = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;

const EMPTY: NotificationDiscordState = {
  configured: false,
  enabled: false,
  host: '',
  webhookId: '',
  tokenHint: '',
  threadId: null,
  events: { completed: true, failed: true, cancelled: false, background: true, decision: true, restart: true, memory: true },
  includeNames: true,
  includeReplyPreview: true,
  mentionUserId: null,
  mentionOn: { decision: true, failed: true },
  lastDelivery: null,
};
const SAVED: NotificationDiscordState = {
  ...EMPTY,
  configured: true,
  enabled: true,
  host: 'discord.com',
  webhookId: '123456789012345678',
  tokenHint: '…QWER',
};

let state: NotificationDiscordState;
let calls: Recorded[];
let testStatus: number;
let loadFailure: number | null;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function fakeServer(url: string, init: RequestInit = {}): Response {
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const ok = (data: unknown) => json(200, { success: true, data });
  const fail = (code: string) => json(400, { success: false, error: { code, message: 'server text' } });

  if (url === '/api/notifications/discord' && method === 'GET') {
    return loadFailure
      ? json(loadFailure, { success: false, error: { code: 'INTERNAL_ERROR', message: 'server text' } })
      : ok({ discord: state });
  }
  if (url === '/api/notifications/discord' && method === 'PUT') {
    if (body.url !== undefined && !String(body.url).startsWith('https://discord.com/api/webhooks/')) {
      return fail('DISCORD_URL_INVALID');
    }
    if (body.url === undefined && !state.configured) {
      return fail('DISCORD_URL_REQUIRED');
    }
    if (body.mentionUserId && !/^\d{17,20}$/.test(body.mentionUserId)) {
      return fail('DISCORD_MENTION_INVALID');
    }
    state = {
      ...state,
      ...(body.url ? { configured: true, host: 'discord.com', webhookId: '123456789012345678', tokenHint: `…${body.url.slice(-4)}`, lastDelivery: null } : {}),
      enabled: body.enabled,
      events: body.events,
      includeNames: body.includeNames,
      includeReplyPreview: body.includeReplyPreview,
      mentionUserId: body.mentionUserId,
      mentionOn: body.mentionOn,
    };
    return ok({ discord: state });
  }
  if (url === '/api/notifications/discord' && method === 'DELETE') {
    state = EMPTY;
    return ok({ removed: true });
  }
  if (url === '/api/notifications/discord/test' && method === 'POST') {
    const delivery: NotificationDiscordDelivery = {
      eventId: 'evt_1',
      type: 'discord.test',
      ok: testStatus < 300,
      status: testStatus,
      error: testStatus < 300 ? null : 'httpStatus',
      attempts: 1,
      at: '2026-12-14T10:00:00.000Z',
    };
    state = { ...state, lastDelivery: delivery };
    return ok({ delivery, discord: state });
  }
  return json(404, { success: false, error: { code: 'NOT_FOUND', message: 'no route' } });
}

beforeEach(() => {
  state = EMPTY;
  calls = [];
  testStatus = 200;
  loadFailure = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => fakeServer(url, init)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const urlInput = () => screen.getByLabelText(/Discord webhook URL/) as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
const checkbox = (name: string | RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

describe('NotificationDiscordCard', () => {
  it('starts empty: a password URL field, decisions on by default, names on with the privacy note, no test button', async () => {
    render(<NotificationDiscordCard />);

    await waitFor(() => expect(urlInput().value).toBe(''));
    expect(urlInput().type).toBe('password');
    expect(saveButton().disabled).toBe(true);
    expect(checkbox(/Needs your decision/).checked).toBe(true);
    expect(checkbox('Run finished').checked).toBe(true);
    expect(checkbox('Run stopped').checked).toBe(false);
    expect(checkbox('Include project and session names').checked).toBe(true);
    expect(screen.getByText(/session names you typed yourself, will be posted to Discord/)).toBeTruthy();
    // Reply previews start on, saying that reply text goes to Discord.
    expect(checkbox('Include a preview of the reply').checked).toBe(true);
    expect(screen.getByTestId('notification-discord-preview-note').textContent)
      .toBe('A few sentences of the agent\'s final reply (or the error, when a run fails) will be posted to Discord as plain text. Your prompts are never sent.');
    // The mention choices wait for a user ID.
    expect(checkbox('When a decision is waiting').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Send test message' })).toBeNull();
  });

  it('shows the server validation error, then saves and shows the webhook masked, never the URL', async () => {
    render(<NotificationDiscordCard />);
    await waitFor(() => expect(urlInput()).toBeTruthy());

    fireEvent.change(urlInput(), { target: { value: 'https://discord.com.evil.example/api/webhooks/1/x' } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain('Paste a Discord webhook URL');
    expect(state.configured).toBe(false);

    fireEvent.change(urlInput(), { target: { value: `  ${VALID_URL}  ` } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(saveButton());

    await screen.findByText('Saved');
    expect(calls.filter((call) => call.method === 'PUT').at(-1)?.body).toEqual({
      url: VALID_URL,
      enabled: true,
      events: { completed: true, failed: true, cancelled: false, background: true, decision: true, restart: true, memory: true },
      includeNames: true,
      includeReplyPreview: true,
      mentionUserId: null,
      mentionOn: { decision: true, failed: true },
    });
    const savedRow = screen.getByTestId('notification-discord-saved');
    expect(savedRow.textContent).toContain('1234…5678');
    expect(savedRow.textContent).toContain('token …QWER');
    expect(document.body.textContent).not.toContain(TOKEN.slice(0, 20));
    // The URL field closes once saved; Replace reopens it.
    expect(screen.queryByLabelText(/Discord webhook URL/)).toBeNull();
    expect(screen.getByText('Nothing posted yet.')).toBeTruthy();
  });

  it('saves options without sending the URL again, and validates the mention ID', async () => {
    state = SAVED;
    render(<NotificationDiscordCard />);
    await screen.findByTestId('notification-discord-saved');

    fireEvent.click(checkbox('Include project and session names'));
    expect(screen.getByText(/Messages name only the agent and the event/)).toBeTruthy();
    fireEvent.click(checkbox('Run stopped'));
    fireEvent.change(screen.getByLabelText(/Mention me/), { target: { value: 'me' } });
    expect(checkbox('When a run fails').disabled).toBe(false);
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('A Discord user ID is a number of 17 to 20 digits.');

    fireEvent.change(screen.getByLabelText(/Mention me/), { target: { value: '987654321098765432' } });
    fireEvent.click(checkbox('When a run fails'));
    fireEvent.click(saveButton());
    await screen.findByText('Saved');

    const sent = calls.filter((call) => call.method === 'PUT').at(-1)?.body;
    expect('url' in sent).toBe(false);
    expect(sent).toEqual({
      enabled: true,
      events: { completed: true, failed: true, cancelled: true, background: true, decision: true, restart: true, memory: true },
      includeNames: false,
      includeReplyPreview: true,
      mentionUserId: '987654321098765432',
      mentionOn: { decision: true, failed: false },
    });
  });

  it('turns reply previews off and back on, independently of the names option', async () => {
    state = SAVED;
    render(<NotificationDiscordCard />);
    await screen.findByTestId('notification-discord-saved');
    expect(saveButton().disabled).toBe(true);

    fireEvent.click(checkbox('Include a preview of the reply'));
    expect(screen.getByTestId('notification-discord-preview-note').textContent)
      .toBe('Messages only say that a run finished or failed; none of the reply or error text is sent.');
    expect(checkbox('Include project and session names').checked).toBe(true);
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await screen.findByText('Saved');
    expect(calls.filter((call) => call.method === 'PUT').at(-1)?.body).toMatchObject({ includeNames: true, includeReplyPreview: false });
    expect(state.includeReplyPreview).toBe(false);

    // Toggling back to the saved value leaves nothing to save.
    fireEvent.click(checkbox('Include a preview of the reply'));
    fireEvent.click(checkbox('Include a preview of the reply'));
    expect(saveButton().disabled).toBe(true);
  });

  it('treats a server that sends no preview option as previews on', async () => {
    const { includeReplyPreview: _omitted, ...withoutOption } = SAVED;
    state = withoutOption as NotificationDiscordState;
    render(<NotificationDiscordCard />);
    await screen.findByTestId('notification-discord-saved');
    expect(checkbox('Include a preview of the reply').checked).toBe(true);
    expect(saveButton().disabled).toBe(true);
  });

  it('replaces the webhook through a fresh URL field that can be cancelled', async () => {
    state = SAVED;
    render(<NotificationDiscordCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Replace URL' }));
    expect(urlInput().value).toBe('');
    fireEvent.change(urlInput(), { target: { value: VALID_URL.replace('QWER', 'NEW1') } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText(/Discord webhook URL/)).toBeNull();
    expect(saveButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Replace URL' }));
    fireEvent.change(urlInput(), { target: { value: VALID_URL.replace('QWER', 'NEW1') } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByTestId('notification-discord-saved').textContent).toContain('token …NEW1'));
  });

  it('sends a test message and shows the outcome: success, a deleted webhook, a rate limit', async () => {
    state = SAVED;
    render(<NotificationDiscordCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Send test message' }));
    await waitFor(() => expect(screen.getByTestId('notification-discord-status').textContent)
      .toMatch(/^Last post succeeded \(test message, .+\)\.$/));

    testStatus = 404;
    fireEvent.click(screen.getByRole('button', { name: 'Send test message' }));
    await waitFor(() => expect(screen.getByTestId('notification-discord-status').textContent)
      .toMatch(/^Last post failed \(test message, .+, attempts: 1\): Discord no longer accepts this webhook \(HTTP 404\)/));

    testStatus = 429;
    fireEvent.click(screen.getByRole('button', { name: 'Send test message' }));
    await waitFor(() => expect(screen.getByTestId('notification-discord-status').textContent)
      .toContain('Discord is rate limiting this webhook (HTTP 429).'));
  });

  it('does not offer the form when the stored settings could not be loaded', async () => {
    loadFailure = 500;
    render(<NotificationDiscordCard />);
    expect((await screen.findByRole('alert')).textContent).toBe('The request failed. Please try again.');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('removes the webhook after a confirm', async () => {
    state = SAVED;
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    render(<NotificationDiscordCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(confirm).toHaveBeenCalledWith('Remove this Discord webhook? CloudCLI will stop posting to the channel.');
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    confirm.mockReturnValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    });
    await waitFor(() => expect(screen.queryByTestId('notification-discord-saved')).toBeNull());
    expect(urlInput().value).toBe('');
    expect(calls.some((call) => call.method === 'DELETE' && call.url === '/api/notifications/discord')).toBe(true);
  });
});
