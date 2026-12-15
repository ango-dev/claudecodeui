import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexContextUsage } from '@/shared/utils.js';

/**
 * Codex reports a thread's usage as `{ total, last, modelContextWindow }`
 * (app-server `thread/tokenUsage/updated`) and writes the same numbers to the
 * rollout as `token_count` `{ total_token_usage, last_token_usage,
 * model_context_window }`. `total` is the running sum of every request, so it
 * passes the window within a few turns; the context ring must read `last`.
 *
 * The numbers follow a gpt-6.3-astra thread: Codex reports 95% of its 272K
 * window, 258,400 tokens.
 */
const WINDOW = 258_400;

type Usage = { input: number; cached: number; output: number; reasoning: number; total: number };

const camel = (usage: Usage) => ({
  totalTokens: usage.total,
  inputTokens: usage.input,
  cachedInputTokens: usage.cached,
  cacheWriteInputTokens: 0,
  outputTokens: usage.output,
  reasoningOutputTokens: usage.reasoning,
});
const snake = (usage: Usage) => ({
  input_tokens: usage.input,
  cached_input_tokens: usage.cached,
  cache_write_input_tokens: 0,
  output_tokens: usage.output,
  reasoning_output_tokens: usage.reasoning,
  total_tokens: usage.total,
});

/** The live notification's `tokenUsage` and the rollout's `info` for one snapshot. */
const snapshot = (last: Usage, total: Usage, window: number | null = WINDOW) => ({
  live: { total: camel(total), last: camel(last), modelContextWindow: window },
  rollout: { total_token_usage: snake(total), last_token_usage: snake(last), model_context_window: window },
});

const firstTurn = { input: 21_480, cached: 0, output: 612, reasoning: 256, total: 22_092 };
const thirdTurn = { input: 96_210, cached: 94_720, output: 1_154, reasoning: 512, total: 97_364 };
const threadAfterThirdTurn = { input: 1_402_118, cached: 1_298_304, output: 18_930, reasoning: 7_204, total: 1_421_048 };
/** What Codex sets `last` to after a compaction: an estimate of the compacted history. */
const compacted = { input: 0, cached: 0, output: 0, reasoning: 0, total: 11_873 };
const turnAfterCompaction = { input: 14_920, cached: 11_264, output: 388, reasoning: 64, total: 15_308 };
const threadAfterCompactedTurn = { input: 1_417_038, cached: 1_309_568, output: 19_318, reasoning: 7_268, total: 1_436_356 };

test('measures the last request, not the thread\'s running total, in both spellings', () => {
  const steps = [
    snapshot(firstTurn, firstTurn),
    snapshot(thirdTurn, threadAfterThirdTurn),
  ];
  const expected = [
    { used: 22_092, total: WINDOW, inputTokens: 21_480, outputTokens: 612, cacheReadTokens: 0, cacheCreationTokens: 0, cacheTokens: 0, breakdown: { input: 21_480, output: 612 } },
    { used: 97_364, total: WINDOW, inputTokens: 96_210, outputTokens: 1_154, cacheReadTokens: 94_720, cacheCreationTokens: 0, cacheTokens: 94_720, breakdown: { input: 96_210, output: 1_154 } },
  ];

  // The running total is far past the window by the third turn: measured
  // from it, the ring was full and red for the rest of the thread.
  assert.ok(threadAfterThirdTurn.total > WINDOW);
  steps.forEach((step, index) => {
    assert.deepEqual(buildCodexContextUsage(step.live), expected[index]);
    assert.deepEqual(buildCodexContextUsage(step.rollout), expected[index], 'after a reload too');
  });
});

test('drops to the compacted size after /compact, while the running total keeps growing', () => {
  const afterCompaction = snapshot(compacted, threadAfterThirdTurn);
  const nextTurn = snapshot(turnAfterCompaction, threadAfterCompactedTurn);

  for (const spelling of ['live', 'rollout'] as const) {
    assert.deepEqual(buildCodexContextUsage(afterCompaction[spelling]), {
      used: 11_873,
      total: WINDOW,
      // Codex's estimate has no breakdown; it is all prompt, as the Claude
      // reader reports a compacted context.
      inputTokens: 11_873,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheTokens: 0,
      breakdown: { input: 11_873, output: 0 },
    });
    assert.equal(buildCodexContextUsage(nextTurn[spelling])?.used, 15_308);
  }
});

test('reads a context that overflowed the window as full', () => {
  // Codex's `fill_to_context_window`: the total becomes exactly the window,
  // with no input or output, and `last` only what was left of it.
  const live = {
    total: { ...camel(firstTurn), totalTokens: WINDOW, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
    last: { ...camel(firstTurn), totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
    modelContextWindow: WINDOW,
  };

  const usage = buildCodexContextUsage(live);
  assert.equal(usage?.used, WINDOW);
  assert.equal(usage?.total, WINDOW);
});

test('leaves the window out when Codex reports none, rather than guessing one', () => {
  const usage = buildCodexContextUsage(snapshot(thirdTurn, threadAfterThirdTurn, null).live);
  assert.equal(usage?.used, 97_364);
  assert.equal('total' in (usage ?? {}), false);
});

test('falls back to the running total only for a snapshot without `last`', () => {
  assert.equal(buildCodexContextUsage({ total_token_usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 } })?.used, 49);
  assert.equal(buildCodexContextUsage(null), null);
  assert.equal(buildCodexContextUsage({ modelContextWindow: WINDOW }), null);
});
