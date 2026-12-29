import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { test } from 'vitest';

import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';

/** The rows of what Codex does besides running commands: its pauses and its bare scripts. */

const show = (toolName: string, toolInput: unknown) => {
  const { container, unmount } = render(<ToolRenderer toolName={toolName} toolInput={toolInput} mode="input" />);
  const text = container.textContent ?? '';
  unmount();
  return text;
};

test('a pause says how long it is', () => {
  assert.match(show('sleep', JSON.stringify({ duration_ms: 1000 * 60 * 17 })), /Wait.*17 min/);
  assert.match(show('sleep', { duration_ms: 45000 }), /45 sec/);
  assert.match(show('sleep', { duration_ms: 5400000 }), /1 hr 30 min/);
  assert.match(show('sleep', { duration_ms: 3599000 }), /1 hr(?! \d)/);
});

test('a script that ran no commands is titled by the tools it called', () => {
  render(<ToolRenderer toolName="exec" toolInput="const t = await tools.clock__curr_time({}); text(t);" mode="input" />);
  assert.ok(screen.getByText('Script: clock curr time'));
  assert.match(show('exec', 'text(load("s"));'), /Script that ran no commands/);
});
