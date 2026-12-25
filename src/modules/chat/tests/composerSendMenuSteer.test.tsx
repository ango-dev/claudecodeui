import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';

/**
 * The send menu while a turn is written: for a provider that can take a
 * message into the running turn, Queue hands it over (choice `steer`) and
 * "After this turn" is the row that waits for the turn's end (choice `queue`).
 * Without that capability, and over background-only work, Queue waits.
 */

const renderMenu = (
  state: 'responding' | 'background',
  { supportsSteering = true, hasInput = true }: { supportsSteering?: boolean; hasInput?: boolean } = {},
) => {
  const onSelect = vi.fn<(choice: string) => void>();
  render(
    <ComposerSendMenu
      state={state}
      hasInput={hasInput}
      supportsSideQuestions
      supportsSteering={supportsSteering}
      onSelect={onSelect}
    />,
  );
  return { onSelect };
};

const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Send options' }));
  return screen.getByRole('menu');
};

const labels = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'))
  .map((row) => (row.textContent ?? '').replace(/(Queue|After this turn|Side question|Stop|Send anyway).*/s, '$1'));

const row = (menu: HTMLElement, label: string) => {
  const found = Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'))
    .find((candidate) => (candidate.textContent ?? '').startsWith(label));
  assert.ok(found, `the menu has a "${label}" row`);
  return found;
};

afterEach(() => {
  vi.restoreAllMocks();
});

test('while a turn is written, Queue goes into it and After this turn waits for its end', () => {
  const { onSelect } = renderMenu('responding');
  const menu = open();

  assert.deepEqual(labels(menu), ['Queue', 'After this turn', 'Side question', 'Stop']);
  assert.match(row(menu, 'Queue').textContent ?? '', /reads it at its next step/);

  fireEvent.click(row(menu, 'Queue'));
  fireEvent.click(row(open(), 'After this turn'));
  assert.deepEqual(onSelect.mock.calls, [['steer'], ['queue']]);
});

test('a provider that cannot steer has one Queue row, which waits', () => {
  renderMenu('responding', { supportsSteering: false });

  assert.deepEqual(labels(open()), ['Queue', 'Side question', 'Stop']);
});

test('background-only work has no turn to read it, so Queue waits', () => {
  renderMenu('background');

  assert.deepEqual(labels(open()), ['Queue', 'Side question', 'Send anyway']);
});

test('without input, Queue is disabled', () => {
  const { onSelect } = renderMenu('responding', { hasInput: false });
  const menu = open();

  const steer = row(menu, 'Queue') as HTMLButtonElement;
  assert.ok(steer.disabled || steer.getAttribute('aria-disabled') === 'true');
  fireEvent.click(steer);
  assert.equal(onSelect.mock.calls.length, 0);
});
