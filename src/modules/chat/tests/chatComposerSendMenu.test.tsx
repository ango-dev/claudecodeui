import assert from 'node:assert/strict';

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { PendingSteer, QueuedDraft, SessionActivity } from '@/shared/types';
import * as useVoiceInputModule from '@/modules/chat/hooks/useVoiceInput';

/**
 * Where the composer draws the send menu: as a caret beside the queue button
 * while there is something to send and the button and Enter queue it — while
 * a turn is written, or over background work that sending now would stop
 * (`backgroundSendStopReason`) — never while idle or over background work the
 * held process can take. Stop in the menu is the existing abort; Send anyway
 * is the composer's `send` choice. No dialog asks in any state.
 *
 * Every prop below is a stub of the composer's current interface; only
 * `isLoading`, `activity`, `backgroundSendStopReason`, `input` and the
 * callbacks matter here.
 */

type Props = ComponentProps<typeof ChatComposer>;

const BACKGROUND: SessionActivity = { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] };

const props = (overrides: Partial<Props>): Props => ({
  pendingPermissionRequests: [],
  handlePermissionDecision: () => undefined,
  handleGrantToolPermission: () => ({ success: true }),
  activity: null,
  isLoading: false,
  onAbortSession: () => undefined,
  permissionMode: 'default',
  availablePermissionModes: ['default'],
  onSelectPermissionMode: () => undefined,
  providerLabel: 'Claude',
  effort: 'medium',
  availableEffortOptions: [],
  onSelectEffort: () => undefined,
  model: 'test-model',
  availableModelOptions: [],
  onSelectModel: () => undefined,
  modelsLoading: false,
  tokenBudget: null,
  onShowTokenUsage: () => undefined,
  slashCommandsCount: 0,
  onSubmit: () => undefined,
  isDragActive: false,
  queuedDrafts: [],
  combineQueuedMessages: true,
  onEditAllQueuedDrafts: () => undefined,
  onDeleteAllQueuedDrafts: () => undefined,
  pastedTexts: [],
  onChangePastedText: () => undefined,
  onRemovePastedText: () => undefined,
  isEditingSentMessage: false,
  onCancelEditMessage: () => undefined,
  scheduledMessages: [],
  onScheduleMessage: () => undefined,
  onCancelScheduledMessage: () => undefined,
  onEditQueuedDraft: () => undefined,
  onDeleteQueuedDraft: () => undefined,
  attachedFiles: [],
  onRemoveAttachment: () => undefined,
  attachmentRejections: [],
  onDismissAttachmentRejections: () => {},
  showFileDropdown: false,
  filteredFiles: [],
  selectedFileIndex: -1,
  onSelectFile: () => undefined,
  filteredCommands: [],
  selectedCommandIndex: -1,
  onCommandSelect: () => undefined,
  onCloseCommandMenu: () => undefined,
  isCommandMenuOpen: false,
  frequentCommands: [],
  getRootProps: () => ({}),
  getInputProps: () => ({}),
  openAttachmentPicker: () => undefined,
  inputHighlightRef: createRef<HTMLDivElement>() as Props['inputHighlightRef'],
  renderInputWithMentions: (text) => text,
  textareaRef: createRef<HTMLTextAreaElement>() as Props['textareaRef'],
  input: 'hello',
  onInputChange: () => undefined,
  onTextareaClick: () => undefined,
  onTextareaKeyDown: () => undefined,
  onTextareaPaste: () => undefined,
  onTextareaScrollSync: () => undefined,
  onTextareaInput: () => undefined,
  placeholder: 'Message',
  isTextareaExpanded: false,
  ...overrides,
});

const hasMenuTrigger = () => screen.queryByRole('button', { name: 'Send options' }) !== null;

const menuLabels = () => Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
  .map((row) => row.textContent ?? '');

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('idle: the plain send button, and no send menu', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({})} /></UiPreferencesProvider>);

  assert.ok(screen.queryByRole('button', { name: 'Send' }) !== null, 'the send button is there');
  assert.ok(!hasMenuTrigger(), 'no menu while nothing runs');
});

test('turn running, composer empty: the green submit button is Stop, one tap aborts, and no menu opens', () => {
  const onAbortSession = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onAbortSession, input: '', attachedFiles: [] })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'an empty composer keeps the plain button, not the menu');
  const stop = screen.getByRole('button', { name: 'Stop' });
  assert.equal(onAbortSession.mock.calls.length, 0);

  fireEvent.click(stop);

  assert.equal(onAbortSession.mock.calls.length, 1, 'one tap aborts the turn');
});

// CodeRabbit: the menu's Stop row was disabled by `canAbortSession` in the
// previous commit, but the one-tap Stop button shown with an empty composer
// predates it and never got the same check, so it stayed enabled and called
// `onAbortSession` while that turn could not actually be interrupted — a tap
// that reaches the handler and does nothing.
test('turn running, composer empty, cannot be interrupted: the one-tap Stop button is disabled', () => {
  const onAbortSession = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onAbortSession, input: '', attachedFiles: [], canAbortSession: false })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'an empty composer keeps the plain button, not the menu');
  // Not a silent greyed-out Stop: its name and tooltip say why it is off.
  const stop = screen.getByRole('button', { name: 'This turn is running in a Claude CLI, not in this chat, so it cannot be stopped here' });
  assert.equal(stop.getAttribute('title'), 'This turn is running in a Claude CLI, not in this chat, so it cannot be stopped here');
  assert.ok((stop as HTMLButtonElement).disabled, 'disabled like the menu row would be');

  fireEvent.click(stop);

  assert.equal(onAbortSession.mock.calls.length, 0, 'a disabled Stop button does nothing');
});

test('background work, composer empty: the submit button is disabled', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, input: '', attachedFiles: [] })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'an empty composer keeps the plain button, not the menu');
  const submit = screen.getByRole('button', { name: 'Send' });
  assert.ok((submit as HTMLButtonElement).disabled, 'disabled with nothing to send');
});

test('turn running, transcribing: the plain submit button is disabled, so a tap cannot abort the turn', () => {
  // Transcribing draws the same spinner as a running turn, but it is not a
  // turn: a tap on the spinner must not reach `onAbortSession`, which the
  // `isLoading` branch below would otherwise wire up.
  const onAbortSession = vi.fn();
  const spy = vi.spyOn(useVoiceInputModule, 'useVoiceInput').mockReturnValue({
    state: 'transcribing',
    toggle: () => undefined,
    stop: () => undefined,
  });

  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onAbortSession })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'transcribing keeps the plain button, not the menu');
  const submit = screen.getByRole('button', { name: 'Send' });
  assert.ok((submit as HTMLButtonElement).disabled, 'disabled while transcribing, even though a turn is running');

  fireEvent.click(submit);
  assert.equal(onAbortSession.mock.calls.length, 0, 'a tap on the disabled spinner cannot end the turn');

  spy.mockRestore();
});

test('while a turn is written a send-options caret sits beside the queue button, and its Stop is the existing abort', () => {
  const onAbortSession = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onAbortSession })} /></UiPreferencesProvider>);

  assert.ok(screen.queryByRole('button', { name: 'Queue next message' }) !== null, 'the button still queues in one tap');
  const trigger = screen.queryByRole('button', { name: 'Send options' });
  assert.ok(trigger !== null, 'the caret opens the other ways to send');
  assert.equal(onAbortSession.mock.calls.length, 0);

  fireEvent.click(trigger);
  const stop = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .find((row) => (row.textContent ?? '').startsWith('Stop'));
  assert.ok(stop, 'the menu has a Stop row');
  fireEvent.click(stop);

  assert.equal(onAbortSession.mock.calls.length, 1, 'Stop calls the existing abort once');
});

// CodeRabbit comment 4478109479: the menu's Stop row stayed enabled even
// when the session could not be interrupted, because `ChatComposer` never
// received `canAbortSession` to forward to the menu. Clicking it looked
// actionable but did nothing, since `handleAbortSession` already no-ops in
// that case.
test('turn running, cannot be interrupted: the menu Stop row is disabled', () => {
  const onAbortSession = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onAbortSession, canAbortSession: false })} /></UiPreferencesProvider>);

  const trigger = screen.getByRole('button', { name: 'Send options' });
  fireEvent.click(trigger);
  const stop = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .find((row) => (row.textContent ?? '').startsWith('Stop'));
  assert.ok(stop, 'the menu has a Stop row');
  assert.ok((stop as HTMLButtonElement).disabled || stop?.getAttribute('aria-disabled') === 'true', 'Stop is disabled');
  assert.ok(
    (stop?.textContent ?? '').includes('This turn is running in a Claude CLI, not in this chat, so it cannot be stopped here'),
    'the row says why instead of what Stop would do',
  );

  fireEvent.click(stop as HTMLElement);
  assert.equal(onAbortSession.mock.calls.length, 0, 'a disabled Stop row does nothing');
});

test('over background work the held process can take, the plain send button stays and sends', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, supportsSideQuestions: true, supportsSteering: true })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'no menu: Enter sends at once');
  const submit = screen.getByRole('button', { name: 'Send' });
  assert.ok(!(submit as HTMLButtonElement).disabled, 'the message can be sent');
  assert.equal(document.querySelector('[data-slot="prompt-input-textarea"]')?.getAttribute('placeholder'), 'Message');
});

test('over background work that sending would stop, the button queues, the caret is there and the hint says Enter queues', () => {
  const onSubmit = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'unavailable', onSubmit })} /></UiPreferencesProvider>);

  assert.ok(hasMenuTrigger(), 'the caret opens the other ways to send');
  const queue = screen.getByRole('button', { name: 'Queue next message' });
  assert.ok(screen.queryByText('Enter to queue your next message') !== null, 'the hint line says what Enter does');
  assert.equal(screen.queryByRole('alertdialog'), null, 'no dialog');
  fireEvent.click(queue);
  assert.equal(onSubmit.mock.calls.length, 1, 'the button goes through the submit, which queues');
});

test('over background work that sending would stop, an empty composer\'s placeholder says Enter queues', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'unavailable', input: '' })} /></UiPreferencesProvider>);

  assert.equal(document.querySelector('[data-slot="prompt-input-textarea"]')?.getAttribute('placeholder'), 'Enter to queue until the background work ends');
  assert.ok(!hasMenuTrigger(), 'nothing to send yet');
  assert.ok((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled);
});

test('over background work that sending would stop, the menu lists Queue (with Enter), Queue separately, Side question, and Send anyway last and red', () => {
  const onSendMenuChoice = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'effort', supportsSideQuestions: true, supportsSteering: true, onSendMenuChoice })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));

  const rows = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'));
  const labels = rows.map((row) => row.textContent ?? '');
  assert.equal(labels.length, 4, `no Steer over background work; got: ${labels.join(' | ')}`);
  assert.ok(labels[0]?.startsWith('Queue') && !labels[0]?.startsWith('Queue separately'));
  assert.ok(labels[0]?.includes('Send when the background work ends'));
  assert.equal(rows[0]?.querySelector('kbd')?.textContent, '↵', 'Queue carries the Enter hint');
  assert.ok(labels[1]?.startsWith('Queue separately'));
  assert.ok(labels[2]?.startsWith('Side question'));
  assert.ok(labels[3]?.startsWith('Send anyway'));
  assert.ok(labels[3]?.includes('Send now; this stops the background work'));
  assert.ok(/destructive/.test(rows[3]?.className ?? ''), 'Send anyway is red');

  fireEvent.click(rows[3] as HTMLElement);
  assert.deepEqual(onSendMenuChoice.mock.calls, [['send']], 'Send anyway is the composer\'s send choice');
});

test('over background work that sending would stop, Side question in the menu reaches the composer', () => {
  const onSendMenuChoice = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'unavailable', supportsSideQuestions: true, onSendMenuChoice })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  const row = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .find((candidate) => (candidate.textContent ?? '').startsWith('Side question'));
  fireEvent.click(row as HTMLElement);

  assert.deepEqual(onSendMenuChoice.mock.calls, [['sideQuestion']]);
});

test('over background work that sending would stop, the queued card shows and Enter adds to it', () => {
  const { container } = render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'unavailable', queuedDrafts: [QUEUED] })} /></UiPreferencesProvider>);

  assert.ok(container.querySelector('[data-testid="queued-message-merged-card"]'), 'the queued card');
  assert.ok(screen.queryByRole('button', { name: 'Add to queued message' }) !== null);
  assert.ok(screen.queryByText('Enter to add to the queued message') !== null);
});

test('a different effort that needs a new process says so by the effort chip, only once there is something to queue', () => {
  const { unmount } = render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'effort' })} /></UiPreferencesProvider>);
  assert.equal(
    screen.getByTestId('composer-effort-queue-note').textContent,
    'The new effort needs a new session process, so Enter queues until the background work ends',
  );
  unmount();

  const queued = render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'effort', input: '', queuedDrafts: [QUEUED] })} /></UiPreferencesProvider>);
  assert.equal(
    screen.getByTestId('composer-effort-queue-note').textContent,
    'Queued: the new effort needs a new session process; it will start when the background work ends',
  );
  queued.unmount();

  // Another reason needs no note: the placeholder and hint already say Enter queues.
  const other = render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'unavailable' })} /></UiPreferencesProvider>);
  assert.equal(screen.queryByTestId('composer-effort-queue-note'), null);
  other.unmount();

  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'effort', input: '' })} /></UiPreferencesProvider>);
  assert.equal(screen.queryByTestId('composer-effort-queue-note'), null, 'nothing typed or queued yet');
});

test('a Codex permission mode that needs another sandbox says so, and the menu offers Queue or Send anyway', () => {
  const onSendMenuChoice = vi.fn();
  const { unmount } = render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, providerLabel: 'Codex', backgroundSendStopReason: 'permissionMode', supportsSideQuestions: true, onSendMenuChoice })} /></UiPreferencesProvider>);
  assert.equal(
    screen.getByTestId('composer-permission-mode-queue-note').textContent,
    'The new permission mode needs a new session process, so Enter queues until the background work ends',
  );
  assert.equal(screen.queryByTestId('composer-effort-queue-note'), null);
  assert.ok(screen.queryByRole('button', { name: 'Queue next message' }) !== null, 'Enter and the button queue');

  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  const labels = menuLabels();
  assert.ok(labels[0]?.startsWith('Queue') && labels[0]?.includes('Send when the background work ends'));
  const sendAnyway = labels.at(-1);
  assert.ok(sendAnyway?.startsWith('Send anyway') && sendAnyway.includes('this stops the background work'));
  const rows = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'));
  fireEvent.click(rows.at(-1) as HTMLElement);
  assert.deepEqual(onSendMenuChoice.mock.calls, [['send']]);
  unmount();

  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'permissionMode', input: '', queuedDrafts: [QUEUED] })} /></UiPreferencesProvider>);
  assert.equal(
    screen.getByTestId('composer-permission-mode-queue-note').textContent,
    'Queued: the new permission mode needs a new session process; it will start when the background work ends',
  );
});

test('over a Codex process kept idle with unread subagent results, a send that loses them is warned about but not gated: no queueing, no menu', () => {
  // No activity: the session looks finished and nothing runs, so the send
  // goes as usual; only the line says what the new process costs.
  const { unmount } = render(<UiPreferencesProvider><ChatComposer {...props({ activity: null, providerLabel: 'Codex', sendLosesUnreadResults: true })} /></UiPreferencesProvider>);
  assert.equal(
    screen.getByTestId('composer-unread-results-note').textContent,
    'Codex hasn\'t read its subagents\' results yet; starting a new process loses them',
  );
  assert.ok(!hasMenuTrigger(), 'no send menu: there is nothing to wait for');
  assert.equal(screen.queryByRole('button', { name: 'Queue next message' }), null, 'Enter and the button send');
  assert.ok(screen.getByRole('button', { name: 'Send' }));
  assert.equal(document.querySelector('[data-slot="prompt-input-textarea"]')?.getAttribute('placeholder'), 'Message');
  unmount();

  // Visible before anything is typed, so the settings can be changed back.
  render(<UiPreferencesProvider><ChatComposer {...props({ sendLosesUnreadResults: true, input: '' })} /></UiPreferencesProvider>);
  assert.ok(screen.getByTestId('composer-unread-results-note'));
});

test('editing over an idle Codex process: the banner warns, and the edit saves as usual', () => {
  const onSendMenuChoice = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ sendLosesUnreadResults: true, isEditingSentMessage: true, onSendMenuChoice })} /></UiPreferencesProvider>);

  assert.equal(
    screen.getByTestId('composer-edit-unread-results').textContent,
    'Saving restarts the session, and Codex loses its subagents\' results it hasn\'t read yet.',
  );
  assert.equal(screen.queryByRole('button', { name: 'Save & stop background work' }), null, 'no explicit save is needed');
  assert.equal(screen.queryByTestId('composer-unread-results-note'), null, 'said once, in the banner');
  assert.ok(!hasMenuTrigger());
  assert.ok(screen.getByRole('button', { name: 'Send' }));
});

test('editing over background work: no menu or queueing, and only the banner\'s red Save & stop sends the edit', () => {
  const onSendMenuChoice = vi.fn();
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'edit', isEditingSentMessage: true, onSendMenuChoice })} /></UiPreferencesProvider>);

  assert.ok(!hasMenuTrigger(), 'an edit cannot be queued');
  assert.equal(screen.queryByRole('button', { name: 'Queue next message' }), null);
  const banner = screen.getByTestId('composer-edit-banner');
  assert.ok(banner.textContent?.includes('Saving restarts the session, which stops its background work.'));
  const saveAndStop = screen.getByRole('button', { name: 'Save & stop background work' });
  assert.ok(/destructive/.test(saveAndStop.className), 'it is red');

  fireEvent.click(saveAndStop);
  assert.deepEqual(onSendMenuChoice.mock.calls, [['send']], 'Save & stop is the explicit send');
});

test('an edit whose Enter was held back says so in the banner', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ activity: BACKGROUND, backgroundSendStopReason: 'edit', isEditingSentMessage: true, editStopConfirmRequested: true })} /></UiPreferencesProvider>);

  assert.ok(screen.getByTestId('composer-edit-banner').textContent?.includes('Not saved yet: saving this edit restarts the session'));
});

test('editing with no background work has no Save & stop', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ isEditingSentMessage: true })} /></UiPreferencesProvider>);

  assert.equal(screen.queryByRole('button', { name: 'Save & stop background work' }), null);
});

test('turn running, input present, steering supported: Queue reaches this turn, and waiting for its end is a row of its own', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, supportsSideQuestions: true, supportsSteering: true })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));

  const labels = menuLabels();
  assert.equal(labels.length, 5, `Queue, After this turn, Queue separately, Side question, Stop, got: ${labels.join(' | ')}`);
  assert.ok(labels[0]?.startsWith('QueueClaude reads it at its next step'));
  assert.match(labels[0] ?? '', /↵$/, 'it is what Enter does');
  assert.ok(labels[1]?.startsWith('After this turn') && !labels[1]?.includes('↵'));
  assert.ok(labels[2]?.startsWith('Queue separately'));
  assert.ok(labels[3]?.startsWith('Side question'));
  assert.ok(labels[4]?.startsWith('Stop'));
});

test('turn running, input present: the menu offers Queue, Side question, Stop in that order', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, supportsSideQuestions: true })} /></UiPreferencesProvider>);

  const trigger = screen.getByRole('button', { name: 'Send options' });
  fireEvent.click(trigger);

  const labels = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .map((row) => row.textContent ?? '');
  assert.equal(labels.length, 4, `Queue, Queue separately, Side question, Stop, got: ${labels.join(' | ')}`);
  assert.ok(labels[0]?.startsWith('Queue') && !labels[0]?.startsWith('Queue separately'), `first row is Queue, got: ${labels.join(' | ')}`);
  assert.ok(labels[1]?.startsWith('Queue separately'), `second row is Queue separately, got: ${labels.join(' | ')}`);
  assert.ok(labels[2]?.startsWith('Side question'), `third row is Side question, got: ${labels.join(' | ')}`);
  assert.ok(labels[3]?.startsWith('Stop'), `fourth row is Stop, got: ${labels.join(' | ')}`);
});

test('Queue separately is offered only while queued messages are combined, and hands its choice to the composer', () => {
  const onSendMenuChoice = vi.fn();
  const { unmount } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, onSendMenuChoice })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  const row = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .find((candidate) => (candidate.textContent ?? '').startsWith('Queue separately'));
  assert.ok(row, 'the row is there while combining');
  assert.ok(row?.textContent?.includes('Send as its own message when this turn ends'));
  fireEvent.click(row as HTMLElement);
  assert.deepEqual(onSendMenuChoice.mock.calls, [['queueSeparately']]);
  unmount();

  // With combining off, Queue already sends every message as its own turn.
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, combineQueuedMessages: false })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  assert.ok(!menuLabels().some((label) => label.startsWith('Queue separately')), `got: ${menuLabels().join(' | ')}`);
});

test('Enter joins the queued message only when the newest one merges', () => {
  const separate: QueuedDraft = { id: 'q-s', content: 'on its own', attachments: [], separate: true };
  const { unmount } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, queuedDrafts: [QUEUED] })} /></UiPreferencesProvider>);
  assert.ok(screen.queryByRole('button', { name: 'Add to queued message' }) !== null);
  assert.ok(screen.queryByText('Enter to add to the queued message') !== null);
  unmount();

  // Nothing can join a separately queued message, so Enter starts the next one.
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, queuedDrafts: [QUEUED, separate] })} /></UiPreferencesProvider>);
  assert.ok(screen.queryByRole('button', { name: 'Queue next message' }) !== null);
  assert.ok(screen.queryByText('Enter to queue your next message') !== null);
});

test('a message pulled back from a separate one is queued separately again by Enter, and the menu says so', () => {
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, queuedDrafts: [QUEUED], requeuesSeparately: true })} /></UiPreferencesProvider>);
  assert.ok(screen.queryByRole('button', { name: 'Queue as its own message' }) !== null);
  assert.ok(screen.queryByText('Enter to queue it again as its own message') !== null);

  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  const rows = Array.from(screen.getByRole('menu').querySelectorAll<HTMLElement>('[role^="menuitem"]'));
  // The Enter hint moves to the row Enter now does.
  assert.ok(!rows[0]?.textContent?.includes('↵'), `Queue: ${rows[0]?.textContent}`);
  assert.ok(rows[1]?.textContent?.startsWith('Queue separately') && rows[1]?.textContent?.includes('↵'), `Queue separately: ${rows[1]?.textContent}`);
});

test('the side-question shortcut hint shows for a fine pointer with hover, not by screen width', () => {
  // A landscape phone is wide enough for `sm:`, but has neither hover nor a
  // fine pointer, so the hint must gate on `(hover: hover) and (pointer: fine)`
  // rather than a breakpoint.
  render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, supportsSideQuestions: true })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));

  const hint = screen.getByText(/⌥↵|Alt\+↵/);
  assert.ok(
    hint.className.includes('[@media(hover:hover)_and_(pointer:fine)]:inline-block'),
    `expected the hover/fine-pointer gate, got: ${hint.className}`,
  );
  assert.ok(!hint.className.includes('sm:inline-block'), `expected no width-based gate, got: ${hint.className}`);
});

// The capability gate has to travel: every component defaults
// `supportsSideQuestions` to false, so a composer that never hands the flag on
// would silently drop side questions for every provider. These pin that
// `ChatComposer` passes it to its send menu, in both of the menu's states.
for (const [state, overrides] of [
  ['while a turn is written', { isLoading: true }],
  ['over background work that sending would stop', { activity: BACKGROUND, backgroundSendStopReason: 'unavailable' as const }],
] as const) {
  test(`${state}, supportsSideQuestions true reaches the menu as a side-question row`, () => {
    render(<UiPreferencesProvider><ChatComposer {...props({ ...overrides, supportsSideQuestions: true })} /></UiPreferencesProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Send options' }));

    assert.ok(menuLabels().some((label) => label.startsWith('Side question')), `got: ${menuLabels().join(' | ')}`);
  });

  test(`${state}, supportsSideQuestions false leaves the side-question row out of the menu`, () => {
    render(<UiPreferencesProvider><ChatComposer {...props({ ...overrides, supportsSideQuestions: false })} /></UiPreferencesProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Send options' }));

    assert.ok(!menuLabels().some((label) => label.startsWith('Side question')), `got: ${menuLabels().join(' | ')}`);
  });
}

// A steered message and the combined queue are drawn as one block on top of
// the message box: steered first (the agent reads it before the queue is
// sent), each with its own label, under one border and surface.
const STEER: PendingSteer = {
  messageId: '00000000-0000-4000-8000-000000000001',
  sessionKey: 'session-1',
  content: 'use the other file',
  attachments: [],
  uploadedAttachments: [],
  sendOptions: {},
  sentAt: 0,
  status: 'accepted',
};
const QUEUED: QueuedDraft = { id: 'q-1', content: 'then run the tests', attachments: [] };

test('a steered message is drawn on top of the message box, saying who reads it when', () => {
  const { container } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, input: '', pendingSteers: [STEER] })} /></UiPreferencesProvider>);

  const stack = container.querySelector('[data-slot="queued-attached"]');
  assert.ok(stack, 'one attached block');
  assert.ok(stack?.textContent?.includes('Queued'));
  assert.ok(stack?.textContent?.includes('Claude reads it at its next step'));
  assert.ok(stack?.textContent?.includes('use the other file'));
  assert.ok(container.querySelector('[data-slot="prompt-input-box"]')?.className.includes('rounded-t-none'), 'the box joins it flush');
});

test('a steered message and the combined queue share one attached block, steered first', () => {
  const { container } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, input: '', pendingSteers: [STEER], queuedDrafts: [QUEUED] })} /></UiPreferencesProvider>);

  const stacks = container.querySelectorAll('[data-slot="queued-attached"]');
  assert.equal(stacks.length, 1, 'a single attached block, not two');
  const sections = Array.from(stacks[0]?.children ?? []).map((section) => section.getAttribute('data-testid'));
  assert.deepEqual(sections, ['steered-message-card', 'queued-message-merged-card']);
});

test('with combining off, the queued strip stands apart and only the steered message is attached', () => {
  const { container } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, input: '', pendingSteers: [STEER], queuedDrafts: [QUEUED], combineQueuedMessages: false })} /></UiPreferencesProvider>);

  const stack = container.querySelector('[data-slot="queued-attached"]');
  assert.ok(stack?.querySelector('[data-testid="steered-message-card"]'));
  assert.equal(stack?.querySelector('[data-testid="queued-message-card"]'), null, 'the strip is not inside the attached block');
  assert.ok(container.querySelector('[data-testid="queued-message-card"]'), 'the strip is shown');
});

test('a message the agent has not read yet can be edited or deleted, where the provider can take it back', () => {
  const onTakeBackSteer = vi.fn();
  const { rerender } = render(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, input: '', pendingSteers: [STEER], onTakeBackSteer })} /></UiPreferencesProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete queued message' }));
  assert.deepEqual(onTakeBackSteer.mock.calls, [[STEER.messageId, 'edit'], [STEER.messageId, 'delete']]);

  rerender(<UiPreferencesProvider><ChatComposer {...props({ isLoading: true, input: '', pendingSteers: [STEER] })} /></UiPreferencesProvider>);
  assert.equal(screen.queryByRole('button', { name: 'Edit queued message' }), null);
});
