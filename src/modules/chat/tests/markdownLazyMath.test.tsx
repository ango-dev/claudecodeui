import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';
import React from 'react';

/**
 * KaTeX is not in the app's entry chunk: the first message with math loads it.
 * Until then that message shows its source; once it is in, the same message
 * re-renders as math without a remount.
 */

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor: vi.fn(), openDirectory: vi.fn() }),
}));

const { Markdown } = await import('@/modules/chat/transcript/Markdown');
const { getLoadedMathPlugin } = await import('@/modules/chat/utils/mathRenderer');

test('a message without math never loads KaTeX', () => {
  const { container } = render(<Markdown>{'Costs $5 and $10, no math here.'}</Markdown>);
  assert.equal(container.querySelectorAll('.katex').length, 0);
  assert.equal(getLoadedMathPlugin(), null);
});

test('the first math message shows its source, then renders as math once KaTeX loads', async () => {
  assert.equal(getLoadedMathPlugin(), null);
  const { container } = render(<Markdown>{'Euler: $$e^{i\\pi} + 1 = 0$$'}</Markdown>);

  // Not loaded yet: no KaTeX markup, the source text is on screen.
  assert.equal(container.querySelectorAll('.katex').length, 0);
  assert.match(container.textContent ?? '', /e\^\{i\\pi\}/);

  await waitFor(() => assert.equal(container.querySelectorAll('.katex').length, 1));
  assert.notEqual(getLoadedMathPlugin(), null);

  // Later math messages render as math on their first render.
  const later = render(<Markdown>{'$$a^2 + b^2 = c^2$$'}</Markdown>);
  assert.equal(later.container.querySelectorAll('.katex').length, 1);
});
