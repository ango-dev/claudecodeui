import assert from 'node:assert/strict';

import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { api } from '@/shared/api';
import type { ScheduledMessage } from '@/shared/types';

/**
 * A scheduled custom command is stored as typed and expanded by the server
 * when it is sent. The banner shows it as the command the user typed, with a
 * note that it is expanded then, and the schedule request names the command.
 */

const SESSION_ID = 'session-custom-command';

function scheduledMessage(overrides: Partial<ScheduledMessage>): ScheduledMessage {
  return {
    id: 'sm-1',
    sessionId: SESSION_ID,
    content: '/review src',
    options: {},
    scheduledFor: '2026-12-14T17:22:00.000Z',
    status: 'pending',
    failureReason: null,
    customCommand: '/review',
    createdAt: '2026-12-14T17:21:15.000Z',
    ...overrides,
  };
}

const okResponse = (data: unknown = []) => ({ ok: true, status: 200, json: async () => ({ data }) }) as unknown as Response;

afterEach(() => {
  vi.restoreAllMocks();
});

test('the banner shows a scheduled custom command as typed, noting it is expanded when sent', () => {
  render(<ScheduledMessageList scheduledMessages={[scheduledMessage({})]} onCancel={() => undefined} />);

  assert.ok(screen.getByText('/review src'));
  assert.ok(screen.getByText(/\/review is expanded when it is sent/));
});

test('a plain scheduled message carries no custom-command note', () => {
  render(
    <ScheduledMessageList
      scheduledMessages={[scheduledMessage({ content: '/compact', customCommand: null })]}
      onCancel={() => undefined}
    />,
  );

  assert.ok(screen.getByText('/compact'));
  assert.equal(screen.queryByText(/expanded when it is sent/), null);
});

test('a custom command that could not be expanded shows the server\'s reason', () => {
  render(
    <ScheduledMessageList
      scheduledMessages={[scheduledMessage({ status: 'failed', failureReason: 'The custom command /review no longer exists.' })]}
      onCancel={() => undefined}
    />,
  );

  assert.ok(screen.getByText(/Not sent — The custom command \/review no longer exists\./));
});

test('scheduling names the custom command in the request, and leaves it out for a plain message', async () => {
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse());
  const create = vi.spyOn(api.scheduledMessages, 'create').mockImplementation(async () => okResponse());
  const { result } = renderHook(() => useScheduledMessages(SESSION_ID));
  const scheduledFor = new Date('2030-01-01T09:00:00.000Z');

  await act(async () => {
    await result.current.schedule({ content: '/review src', scheduledFor, customCommand: '/review' });
    await result.current.schedule({ content: 'plain', scheduledFor, customCommand: null });
  });

  assert.deepEqual(create.mock.calls.map(([body]) => body), [
    { sessionId: SESSION_ID, content: '/review src', scheduledFor: scheduledFor.toISOString(), options: undefined, customCommand: '/review' },
    { sessionId: SESSION_ID, content: 'plain', scheduledFor: scheduledFor.toISOString(), options: undefined },
  ]);
});
