import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';

/**
 * While a turn is written, or background work runs that sending now would
 * stop, Enter queues and a caret opens a menu with the other choices that make
 * sense in that state. The destructive one is last and red, so a tap on the
 * first row can never stop anything.
 *
 * The props: which state it is drawn for, whether the composer holds input,
 * and one callback that names the choice.
 */

type SendMenuState = 'responding' | 'background';
type SendMenuChoice = 'queue' | 'queueSeparately' | 'steer' | 'sideQuestion' | 'stop' | 'send';

// Every test but the capability-gate ones draws the menu for a provider that
// answers side questions; the component's default is false until the
// capability matrix has loaded.
const renderMenu = (
  state: SendMenuState,
  hasInput: boolean,
  supportsSideQuestions = true,
  canAbortSession = true,
) => {
  const onSelect = vi.fn<(choice: SendMenuChoice) => void>();
  const view = render(
    <ComposerSendMenu
      state={state}
      hasInput={hasInput}
      supportsSideQuestions={supportsSideQuestions}
      canAbortSession={canAbortSession}
      onSelect={onSelect}
    />,
  );
  return { ...view, onSelect };
};

const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  return screen.getByRole('menu');
};

// Menu rows may be drawn as `menuitem` or `menuitemradio`; their name leads
// with the label, followed by the description.
const items = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
const labelOf = (item: HTMLElement) => {
  const text = item.textContent ?? '';
  // Longest first: "Queue separately" also starts with "Queue".
  for (const label of ['Queue separately', 'Queue', 'Side question', 'Stop', 'Send anyway']) {
    if (text.startsWith(label)) return label;
  }
  return text;
};
const item = (menu: HTMLElement, label: string) => {
  const found = items(menu).find((row) => labelOf(row) === label);
  assert.ok(found, `the menu has a "${label}" row`);
  return found;
};
const isDisabled = (row: HTMLElement) =>
  (row as HTMLButtonElement).disabled || row.getAttribute('aria-disabled') === 'true';
const looksDestructive = (row: HTMLElement) =>
  [row, ...Array.from(row.querySelectorAll<HTMLElement>('*'))]
    .some((element) => /destructive|red-/.test(element.getAttribute('class') ?? ''));

// The separator is the menu's only aria-hidden element outside a row (icons
// inside rows are aria-hidden too and do not count).
const separatorsBetween = (menu: HTMLElement, before: HTMLElement, after: HTMLElement) =>
  Array.from(menu.querySelectorAll<HTMLElement>('[aria-hidden="true"], [aria-hidden=""]'))
    .filter((element) => !element.closest('[role^="menuitem"]') && element.tagName.toLowerCase() !== 'svg')
    .filter((element) =>
      Boolean(before.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)
      && Boolean(after.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING));

afterEach(() => {
  vi.restoreAllMocks();
});

test('the trigger is the send-options button, and the menu is closed until it is pressed', () => {
  renderMenu('responding', true);

  assert.ok(screen.getByRole('button', { name: 'Send options' }));
  assert.ok(screen.queryByRole('menu') === null, 'the menu is closed');
});

test('while a turn is written the menu offers Queue, Side question and then Stop, Stop last and red', () => {
  renderMenu('responding', true);
  const menu = open();

  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Side question', 'Stop']);
  const stop = item(menu, 'Stop');
  assert.ok(looksDestructive(stop), 'Stop is drawn as the destructive choice');
  assert.ok(!looksDestructive(item(menu, 'Queue')), 'Queue is not');
  assert.ok(!looksDestructive(item(menu, 'Side question')), 'Side question is not');
  assert.equal(separatorsBetween(menu, item(menu, 'Side question'), stop).length, 1, 'a separator sets Stop apart');
  assert.match(item(menu, 'Queue').textContent ?? '', /Send when this turn ends/);
  assert.match(item(menu, 'Side question').textContent ?? '', /Ask on the side now; the session never sees it/);
  assert.match(stop.textContent ?? '', /End the response being written/);
});

test('while only background work runs the menu offers Queue, Side question and then Send anyway, Send anyway last and red', () => {
  renderMenu('background', true);
  const menu = open();

  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Side question', 'Send anyway']);
  const sendAnyway = item(menu, 'Send anyway');
  assert.ok(looksDestructive(sendAnyway), 'Send anyway is drawn as the destructive choice');
  assert.ok(!looksDestructive(item(menu, 'Queue')));
  assert.ok(!looksDestructive(item(menu, 'Side question')));
  assert.equal(separatorsBetween(menu, item(menu, 'Side question'), sendAnyway).length, 1, 'a separator sets Send anyway apart');
  assert.match(item(menu, 'Queue').textContent ?? '', /Send when the background work ends/);
  assert.match(sendAnyway.textContent ?? '', /Send now; this stops the background work/);
});

test('without input, Queue and Side question are disabled while a turn is written, and Stop stays enabled', () => {
  const { onSelect } = renderMenu('responding', false);
  const menu = open();

  assert.ok(isDisabled(item(menu, 'Queue')));
  assert.ok(isDisabled(item(menu, 'Side question')));
  assert.ok(!isDisabled(item(menu, 'Stop')), 'stopping needs no input');

  fireEvent.click(item(menu, 'Queue'));
  fireEvent.click(item(menu, 'Side question'));
  assert.equal(onSelect.mock.calls.length, 0, 'a disabled row does nothing');

  fireEvent.click(item(menu, 'Stop'));
  assert.deepEqual(onSelect.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : typeof arg))), [['stop']], 'Stop works with an empty composer');
});

// CodeRabbit comment 4478109479: `handleAbortSession` already no-ops when the
// session cannot be interrupted, so an enabled Stop row here looked
// actionable but did nothing — the same non-interruptible state the
// activity indicator's own Stop button already hides for.
test('while the session cannot be interrupted, Stop is disabled and a click does nothing', () => {
  const { onSelect } = renderMenu('responding', true, true, false);
  const menu = open();

  const stop = item(menu, 'Stop');
  assert.ok(isDisabled(stop), 'Stop is disabled when the session cannot be interrupted');

  fireEvent.click(stop);
  assert.equal(onSelect.mock.calls.length, 0, 'a disabled Stop row does nothing');
});

// The background-state rule is about input, not interruptibility: "Send
// anyway" does not stop anything, so a session that cannot be interrupted
// must not disable it.
test('while only background work runs, a non-interruptible session leaves Send anyway enabled', () => {
  renderMenu('background', true, true, false);
  const menu = open();

  assert.ok(!isDisabled(item(menu, 'Send anyway')), 'Send anyway does not depend on interruptibility');
});

test('without input, Queue, Side question and Send anyway are all disabled while background work runs', () => {
  const { onSelect } = renderMenu('background', false);
  const menu = open();

  assert.ok(isDisabled(item(menu, 'Queue')));
  assert.ok(isDisabled(item(menu, 'Side question')));
  assert.ok(isDisabled(item(menu, 'Send anyway')));

  fireEvent.click(item(menu, 'Send anyway'));
  assert.equal(onSelect.mock.calls.length, 0);
});

test('with input, every row is enabled', () => {
  renderMenu('background', true);
  const menu = open();

  for (const row of items(menu)) {
    assert.ok(!isDisabled(row), `${labelOf(row)} is enabled`);
  }
});

const choicesFor: Array<[SendMenuState, string, SendMenuChoice]> = [
  ['responding', 'Queue', 'queue'],
  ['responding', 'Side question', 'sideQuestion'],
  ['responding', 'Stop', 'stop'],
  ['background', 'Queue', 'queue'],
  ['background', 'Side question', 'sideQuestion'],
  ['background', 'Send anyway', 'send'],
];

for (const [state, label, choice] of choicesFor) {
  test(`${label} while ${state} calls back once with "${choice}"`, () => {
    const { onSelect, unmount } = renderMenu(state, true);
    const menu = open();

    fireEvent.click(item(menu, label));

    // Mapped to strings first: an event passed along must not be deep-printed.
    assert.deepEqual(onSelect.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : typeof arg))), [[choice]]);
    unmount();
  });
}

// The capability gate: a provider that cannot answer side questions (Cursor,
// or any provider before the capability matrix has loaded) gets no
// side-question row at all, not a disabled one.
test('without side-question support, a turn being written offers only Queue and Stop', () => {
  renderMenu('responding', true, false);
  const menu = open();

  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Stop']);
  assert.ok(looksDestructive(item(menu, 'Stop')), 'Stop is still last and red');
});

test('without side-question support, background work offers only Queue and Send anyway', () => {
  renderMenu('background', true, false);
  const menu = open();

  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Send anyway']);
  assert.ok(looksDestructive(item(menu, 'Send anyway')), 'Send anyway is still last and red');
});

test('with side-question support, both states carry the side-question row', () => {
  for (const state of ['responding', 'background'] as const) {
    const { unmount } = renderMenu(state, true, true);
    const menu = open();

    assert.ok(items(menu).map(labelOf).includes('Side question'), `the ${state} menu has the row`);
    unmount();
  }
});

test('without the supportsSideQuestions prop, the menu has no side-question row', () => {
  const onSelect = vi.fn<(choice: SendMenuChoice) => void>();
  render(<ComposerSendMenu state="responding" hasInput onSelect={onSelect} />);
  const menu = open();

  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Stop'], 'the default is false until the matrix loads');
});

// The hint names the key that actually performs the row's action in that
// state: Enter queues in both, Esc stops a running turn, and Send anyway has
// no key on purpose.
const hintOf = (row: HTMLElement) => row.querySelector('kbd')?.textContent ?? null;
const hintClass = (row: HTMLElement) => row.querySelector('kbd')?.className ?? '';

test('while a turn is written, Queue hints Enter and Stop hints esc', () => {
  renderMenu('responding', true);
  const menu = open();

  assert.equal(hintOf(item(menu, 'Queue')), '↵');
  assert.equal(hintOf(item(menu, 'Stop')), 'esc');
});

test('with "send with Ctrl+Enter" on, Queue hints the Ctrl/⌘ form instead', () => {
  const onSelect = vi.fn<(choice: SendMenuChoice) => void>();
  render(
    <ComposerSendMenu state="responding" hasInput supportsSideQuestions sendByCtrlEnter onSelect={onSelect} />,
  );
  const menu = open();

  assert.match(hintOf(item(menu, 'Queue')) ?? '', /^(Ctrl\+↵|⌘↵)$/);
});

test('while background work runs that sending would stop, Queue hints Enter and Send anyway carries no key hint', () => {
  renderMenu('background', true);
  const menu = open();

  assert.equal(hintOf(item(menu, 'Queue')), '↵', 'Enter queues behind the work');
  assert.equal(hintOf(item(menu, 'Send anyway')), null);
  // Side question's own shortcut is unaffected by the menu's state.
  assert.match(hintOf(item(menu, 'Side question')) ?? '', /^(⌥↵|Alt\+↵)$/);
});

test('every hint, wherever it appears, gates on hover and a fine pointer', () => {
  renderMenu('responding', true);
  const menu = open();

  for (const label of ['Queue', 'Side question', 'Stop']) {
    const hint = hintClass(item(menu, label));
    assert.ok(hint.includes('[@media(hover:hover)_and_(pointer:fine)]:inline-block'), `${label}'s hint carries the gate, got: ${hint}`);
  }
});

// "Queue separately": queues the message as a turn of its own. Offered only
// while queued messages are combined (with combining off, Queue already does
// that), right under Queue, with Queue's input rule.
const renderWithQueueSeparately = (state: SendMenuState, hasInput: boolean, enterQueuesSeparately = false) => {
  const onSelect = vi.fn<(choice: SendMenuChoice) => void>();
  render(
    <ComposerSendMenu
      state={state}
      hasInput={hasInput}
      supportsSideQuestions
      offersQueueSeparately
      enterQueuesSeparately={enterQueuesSeparately}
      onSelect={onSelect}
    />,
  );
  return { onSelect };
};

test('Queue separately sits right under Queue in both states, and is left out unless offered', () => {
  for (const state of ['responding', 'background'] as const) {
    const onSelect = vi.fn<(choice: SendMenuChoice) => void>();
    const { unmount } = render(<ComposerSendMenu state={state} hasInput supportsSideQuestions offersQueueSeparately onSelect={onSelect} />);
    const menu = open();
    const last = state === 'responding' ? 'Stop' : 'Send anyway';
    assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Queue separately', 'Side question', last]);
    assert.ok(!looksDestructive(item(menu, 'Queue separately')));
    unmount();
  }

  renderMenu('responding', true);
  assert.ok(!items(open()).map(labelOf).includes('Queue separately'), 'not offered by default');
});

test('Queue separately says what it does and calls back with "queueSeparately"', () => {
  const { onSelect } = renderWithQueueSeparately('responding', true);
  const menu = open();
  const row = item(menu, 'Queue separately');
  assert.match(row.textContent ?? '', /Send as its own message when this turn ends/);
  // Enter keeps Queue's behaviour, so the Enter hint stays on Queue.
  assert.equal(hintOf(item(menu, 'Queue')), '↵');
  assert.equal(hintOf(row), null);

  fireEvent.click(row);
  assert.deepEqual(onSelect.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : typeof arg))), [['queueSeparately']]);
});

test('without input, Queue separately is disabled like Queue', () => {
  const { onSelect } = renderWithQueueSeparately('responding', false);
  const menu = open();
  assert.ok(isDisabled(item(menu, 'Queue separately')));
  fireEvent.click(item(menu, 'Queue separately'));
  assert.equal(onSelect.mock.calls.length, 0);
});

test('when Enter queues separately, the Enter hint moves to Queue separately', () => {
  renderWithQueueSeparately('responding', true, true);
  const menu = open();
  assert.equal(hintOf(item(menu, 'Queue')), null);
  assert.equal(hintOf(item(menu, 'Queue separately')), '↵');
});

test('over background work, Queue separately says it waits for the work, not a turn', () => {
  renderWithQueueSeparately('background', true);
  const menu = open();
  assert.match(item(menu, 'Queue separately').textContent ?? '', /Send as its own message when the background work ends/);
  assert.deepEqual(items(menu).map(labelOf), ['Queue', 'Queue separately', 'Side question', 'Send anyway']);
});
