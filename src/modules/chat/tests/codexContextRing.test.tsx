import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it, vi } from 'vitest';

import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';

// The ring's tooltip is its English default, interpolated.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      const template = typeof values?.defaultValue === 'string' ? values.defaultValue : key;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''));
    },
  }),
}));

/**
 * The Codex ring sat full and red with no usable limit: it was fed the
 * thread's running total (1.4M tokens by the third turn) against a 258K
 * window. These are the budgets the server now sends for that thread: the
 * newest request's context, and the compacted size after /compact.
 */
const codexBudgetAfterThirdTurn = {
  used: 97_364,
  total: 258_400,
  inputTokens: 96_210,
  outputTokens: 1_154,
  cacheReadTokens: 94_720,
  cacheCreationTokens: 0,
  cacheTokens: 94_720,
  breakdown: { input: 96_210, output: 1_154 },
};
const codexBudgetAfterCompaction = {
  used: 11_873,
  total: 258_400,
  inputTokens: 11_873,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  cacheTokens: 0,
  breakdown: { input: 11_873, output: 0 },
};

const renderRing = (usage: Record<string, unknown>) => {
  const view = render(<TokenUsageSummary usage={usage} />);
  const button = view.getByRole('button');
  const arc = view.container.querySelectorAll('circle')[1];
  const circumference = Number(arc.getAttribute('stroke-dasharray'));
  const filled = 1 - Number(arc.getAttribute('stroke-dashoffset')) / circumference;
  const result = { title: button.getAttribute('title'), filled, arcClass: arc.getAttribute('class') ?? '' };
  view.unmount();
  return result;
};

describe('the Codex context ring', () => {
  it('fills part of the way and names the window it is measured against', () => {
    const ring = renderRing(codexBudgetAfterThirdTurn);

    assert.equal(ring.title, '38% of context used (97K / 258K)');
    assert.ok(Math.abs(ring.filled - 97_364 / 258_400) < 1e-9);
    assert.ok(!ring.arcClass.includes('stroke-red-500'), 'not the full-context red');
  });

  it('empties back to the compacted size after /compact', () => {
    const ring = renderRing(codexBudgetAfterCompaction);

    assert.equal(ring.title, '5% of context used (12K / 258K)');
    assert.ok(ring.filled < 0.05);
  });

  it('caps a budget past its window at a full red ring', () => {
    // What the running total produced: kept as the ring's overflow behavior.
    const ring = renderRing({ used: 1_421_048, total: 258_400 });

    assert.equal(ring.title, '100% of context used (1.4M / 258K)');
    assert.equal(ring.filled, 1);
    assert.ok(ring.arcClass.includes('stroke-red-500'));
  });
});
