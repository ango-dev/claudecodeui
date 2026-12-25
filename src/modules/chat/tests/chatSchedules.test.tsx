import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
import ChatScheduleDialog from '@/modules/chat/schedules/ChatScheduleDialog';
import type { ChatScheduleView } from '@/modules/chat/schedules/ChatScheduleDialog';
import ChatScheduleEditor from '@/modules/chat/schedules/ChatScheduleEditor';
import ChatScheduleNotice from '@/modules/chat/schedules/ChatScheduleNotice';
import { describeRecurrence, previewFirstRun } from '@/modules/chat/schedules/chatScheduleFormat';
import type { ChatSchedule, ChatScheduleDraft } from '@/shared/types';

/**
 * Scheduled chats in the client: the clock menu's way in, the editor's rules,
 * and the list's actions. The server works out the runs themselves.
 */

const DRAFT: ChatScheduleDraft = {
  name: '', content: 'check the build', customCommand: null, provider: 'claude', projectPath: '/work/site', sessionId: null,
  options: { model: 'opus', permissionMode: 'plan' }, recurrence: null, startsAt: null,
};
const SCHEDULE: ChatSchedule = {
  ...DRAFT, id: 's1', name: 'Morning check', recurrence: { kind: 'week', days: [1, 2, 3, 4, 5], time: '09:00' }, timeZone: 'UTC',
  nextRunAt: '2026-12-28T09:00:00.000Z', paused: false, lastRunAt: null, lastSessionId: null, lastError: null,
};

const renderEditor = (initial: Partial<ChatScheduleDraft> = {}, currentSessionId: string | null = null) => {
  const onSave = vi.fn(async (_draft: ChatScheduleDraft) => {});
  render(
    <ChatScheduleEditor
      initial={{ ...DRAFT, ...initial }} isNew currentSessionId={currentSessionId} settingsLabel="Claude" hasAttachments={false}
      onSave={onSave} onCancel={() => {}}
    />,
  );
  const save = async () => {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Schedule' })); });
    return onSave.mock.calls.at(-1)?.[0];
  };
  return { onSave, save };
};

beforeEach(async () => { await i18n.changeLanguage('en'); });
afterEach(() => { vi.restoreAllMocks(); });

test('the preview finds the first run after now', () => {
  const friday = new Date(2026, 11, 25, 10, 0);
  assert.deepEqual(previewFirstRun({ kind: 'week', days: [1, 2, 3, 4, 5], time: '09:00' }, null, friday), new Date(2026, 11, 28, 9, 0));
  assert.deepEqual(previewFirstRun({ kind: 'week', days: [5], time: '11:00' }, null, friday), new Date(2026, 11, 25, 11, 0));
  assert.deepEqual(previewFirstRun({ kind: 'month', day: 31, time: '08:00' }, null, new Date(2027, 1, 1)), new Date(2027, 1, 28, 8, 0));
  assert.equal(previewFirstRun({ kind: 'week', days: [], time: '09:00' }, null, friday), null);
});

test('a repeat is said in words', () => {
  const t = i18n.getFixedT('en', 'chat');
  const words = [
    { kind: 'hours', every: 1 }, { kind: 'hours', every: 6 }, { kind: 'week', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' },
    { kind: 'week', days: [1, 2, 3, 4, 5], time: '09:00' }, { kind: 'week', days: [1, 4], time: '09:00' }, { kind: 'month', day: 3, time: '09:00' }, null,
  ].map((recurrence) => describeRecurrence(recurrence as ChatSchedule['recurrence'], t).replace(/\s?AM|\u202f/g, ''));
  assert.deepEqual(words, ['Every hour', 'Every 6 hours', 'Every day at 9:00', 'Every weekday at 9:00', 'Mon, Thu at 9:00', 'Day 3 of every month at 9:00', 'Once']);
});

test('the editor saves each kind of repeat', async () => {
  const { save } = renderEditor();
  const once = await save();
  assert.equal(once?.recurrence, null);
  assert.ok(Date.parse(once?.startsAt ?? '') > Date.now());

  fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'weekdays' } });
  fireEvent.change(screen.getByLabelText('At'), { target: { value: '07:30' } });
  const { recurrence, startsAt } = (await save())!;
  assert.deepEqual([recurrence, startsAt], [{ kind: 'week', days: [1, 2, 3, 4, 5], time: '07:30' }, null]);

  fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'month' } });
  fireEvent.change(screen.getByLabelText('Day of the month'), { target: { value: '31' } });
  assert.deepEqual((await save())?.recurrence, { kind: 'month', day: 31, time: '07:30' });

  fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'hours' } });
  fireEvent.change(screen.getByLabelText('Every'), { target: { value: '4' } });
  const hourly = await save();
  assert.deepEqual(hourly?.recurrence, { kind: 'hours', every: 4 });
  assert.ok(hourly?.startsAt, 'counted from its first run');
});

test('certain days need at least one, and nothing is saved without a prompt', async () => {
  const { onSave } = renderEditor({ recurrence: { kind: 'week', days: [2], time: '09:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tue' }));
  assert.ok(screen.getByText('Pick at least one day'));
  assert.ok((screen.getByRole('button', { name: 'Schedule' }) as HTMLButtonElement).disabled);
  fireEvent.click(screen.getByRole('button', { name: 'Wed' }));
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: '  ' } });
  assert.ok((screen.getByRole('button', { name: 'Schedule' }) as HTMLButtonElement).disabled);
  assert.equal(onSave.mock.calls.length, 0);
});

test('the open chat can take the runs, and only an open one is offered', async () => {
  const { save } = renderEditor({}, 'chat-1');
  assert.equal((await save())?.sessionId, null, 'a new chat unless asked');
  fireEvent.click(screen.getByLabelText('This chat'));
  assert.equal((await save())?.sessionId, 'chat-1');
});

test('a custom command stays one while the text opens with it', async () => {
  const { save } = renderEditor({ content: '/review src', customCommand: '/review' });
  assert.equal((await save())?.customCommand, '/review');
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: '/reviews src' } });
  assert.equal((await save())?.customCommand, null);
});

test('a refused save says why and keeps the form', async () => {
  render(
    <ChatScheduleEditor
      initial={DRAFT} isNew currentSessionId={null} settingsLabel="" hasAttachments={false}
      onSave={async () => { throw new Error('too many'); }} onCancel={() => {}}
    />,
  );
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Schedule' })); });
  assert.equal(screen.getByRole('alert').textContent, 'Could not save: too many');
  assert.equal((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value, 'check the build');
});

test('the list runs, pauses and edits a schedule, and opens its last chat', async () => {
  const actions = { schedules: [SCHEDULE, { ...SCHEDULE, id: 's2', name: 'Paused one', paused: true, lastRunAt: SCHEDULE.nextRunAt, lastSessionId: 'chat-9', lastError: 'no luck' }], save: vi.fn(), setPaused: vi.fn(async () => {}), runNow: vi.fn(async () => { throw new Error('starting'); }), remove: vi.fn() };
  const onChangeView = vi.fn<(view: ChatScheduleView | null) => void>();
  const onOpenChat = vi.fn();
  render(
    <ChatScheduleDialog
      view={{ kind: 'list' }} onChangeView={onChangeView} createDraft={() => DRAFT} actions={actions} currentSessionId={null}
      hasAttachments={false} describeSettings={() => ''} onOpenChat={onOpenChat}
    />,
  );
  assert.ok(screen.getAllByText(/Every weekday at .* · new chat in site/).length === 2);
  assert.ok(screen.getByText(/Last run .*: no luck/));
  fireEvent.click(screen.getByRole('button', { name: 'Pause: Morning check' }));
  fireEvent.click(screen.getByRole('button', { name: 'Resume: Paused one' }));
  await waitFor(() => assert.deepEqual(actions.setPaused.mock.calls, [['s1', true], ['s2', false]] as never));
  fireEvent.click(screen.getByRole('button', { name: 'Run now: Morning check' }));
  await waitFor(() => assert.equal(screen.getByRole('alert').textContent, 'That did not work: starting'));
  fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
  assert.deepEqual(onOpenChat.mock.calls, [['chat-9']]);
  fireEvent.click(screen.getByRole('button', { name: 'Edit: Morning check' }));
  const view = onChangeView.mock.calls.at(-1)?.[0];
  assert.ok(view?.kind === 'edit' && view.id === 's1' && view.draft.name === 'Morning check');
});

test('the clock offers a repeat with or without a message, and quick times only with one', () => {
  const onScheduleRepeat = vi.fn();
  const props = { isNewChat: true, onSchedule: vi.fn(), onScheduleRepeat, onShowSchedules: vi.fn(), scheduleCount: 2 };
  const { rerender } = render(<ScheduleMessagePopover {...props} hasMessage />);
  fireEvent.click(screen.getByRole('button', { name: 'Schedule this message' }));
  assert.ok(screen.getByText('Start this chat later'));
  assert.ok(screen.getByText('In an hour'));
  rerender(<ScheduleMessagePopover {...props} hasMessage={false} />);
  assert.equal(screen.queryByText('In an hour'), null);
  assert.ok(screen.getByText('2 scheduled chats'));
  fireEvent.click(screen.getByText('Repeat, or more options…'));
  assert.equal(onScheduleRepeat.mock.calls.length, 1);
});

test('the notice names one schedule and counts several', () => {
  const { container, rerender } = render(<ChatScheduleNotice schedules={[SCHEDULE]} onManage={() => {}} />);
  assert.match(container.textContent ?? '', /Morning check · Every weekday at .* · next /);
  rerender(<ChatScheduleNotice schedules={[SCHEDULE, SCHEDULE]} onManage={() => {}} />);
  assert.match(container.textContent ?? '', /2 scheduled chats here/);
});
