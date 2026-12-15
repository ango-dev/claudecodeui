import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createProviderTokenUsageService,
  rememberClaudeContextWindows,
  resolveClaudeContextWindow,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';
import { AppError } from '@/shared/utils.js';

function createSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'app-session',
    provider: 'claude',
    provider_session_id: 'provider-session',
    project_path: null,
    jsonl_path: null,
    custom_name: null,
    custom_name_auto: null,
    model: null,
    effort: null,
    permission_mode: null,
    forked_from_session_id: null,
    isArchived: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('token usage lookup requires only the app-facing session id for Claude', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'assistant',
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
            output_tokens: 30,
          },
        },
      }),
      '{incomplete',
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 155,
      total: 180_000,
      inputTokens: 125,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheCreationTokens: 5,
      cacheTokens: 25,
      breakdown: { input: 125, output: 30 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

/** A rollout `token_count` row as Codex 0.177.4 writes it. */
function codexTokenCountRow(
  last: { input: number; cached: number; output: number; total: number },
  total: { input: number; cached: number; output: number; total: number },
  modelContextWindow: number | null = 258_400,
) {
  const usage = (value: typeof last) => ({
    input_tokens: value.input,
    cached_input_tokens: value.cached,
    cache_write_input_tokens: 0,
    output_tokens: value.output,
    reasoning_output_tokens: 0,
    total_tokens: value.total,
  });
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: usage(total), last_token_usage: usage(last), model_context_window: modelContextWindow },
      rate_limits: null,
    },
  });
}

// The running total (`total_token_usage`) sums every request in the thread
// and never drops; read as the context, it put the ring past the window.
test('Codex token usage reads the newest snapshot\'s last request, not the thread\'s running total', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      codexTokenCountRow(
        { input: 21_480, cached: 0, output: 612, total: 22_092 },
        { input: 21_480, cached: 0, output: 612, total: 22_092 },
      ),
      codexTokenCountRow(
        { input: 96_210, cached: 94_720, output: 1_154, total: 97_364 },
        { input: 1_402_118, cached: 1_298_304, output: 18_930, total: 1_421_048 },
      ),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({
        provider: 'codex',
        jsonl_path: sessionFilePath,
      }),
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 97_364,
      total: 258_400,
      inputTokens: 96_210,
      outputTokens: 1_154,
      cacheReadTokens: 94_720,
      cacheCreationTokens: 0,
      cacheTokens: 94_720,
      breakdown: { input: 96_210, output: 1_154 },
    });

    // After /compact Codex writes the compacted estimate as `last`.
    await writeFile(sessionFilePath, `\n${codexTokenCountRow(
      { input: 0, cached: 0, output: 0, total: 11_873 },
      { input: 1_402_118, cached: 1_298_304, output: 18_930, total: 1_421_048 },
    )}`, { flag: 'a' });
    const compacted = await service.getSessionTokenUsage('app-session');
    assert.equal(compacted.used, 11_873);
    assert.equal(compacted.total, 258_400);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// Cursor and OpenCode are turned off (ENABLED_PROVIDERS): their readers stay
// in the service for merging with CloudCLI, but a session of theirs is refused.
test('token usage refuses a Cursor or OpenCode session as a turned-off agent', async () => {
  for (const provider of ['cursor', 'opencode']) {
    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider }),
      getOpenCodeDatabasePath: () => {
        throw new Error('the OpenCode database must not be read');
      },
    });

    await assert.rejects(
      () => service.getSessionTokenUsage('app-session'),
      (error: unknown) => error instanceof AppError && error.code === 'PROVIDER_DISABLED',
    );
  }
});

test('token usage reports SESSION_NOT_FOUND for an unknown app session id', async () => {
  const service = createProviderTokenUsageService({ getSessionById: () => null });

  await assert.rejects(
    () => service.getSessionTokenUsage('missing-session'),
    (error: unknown) => (
      error instanceof AppError
      && error.code === 'SESSION_NOT_FOUND'
      && error.statusCode === 404
    ),
  );
});

test('the Claude summarizer reads the newest assistant turn, not the whole conversation', () => {
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'user', message: { role: 'user', content: 'next' } },
    // The newest turn's prompt is the whole context, so its cache_read already
    // includes everything before it. Summing turns would double-count.
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 80 } } },
  ];

  assert.deepEqual(summarizeClaudeTokenUsage(entries, '200000'), {
    used: 4183,
    total: 200_000,
    inputTokens: 4103,
    outputTokens: 80,
    cacheReadTokens: 4000,
    cacheCreationTokens: 100,
    cacheTokens: 4100,
    breakdown: { input: 4103, output: 80 },
  });
});

test('the Claude summarizer skips synthetic rows that carry an all-zero usage block', () => {
  // Interrupts, API errors and "No response requested." are written as
  // assistant rows with a fully zeroed usage block. Reading one as the newest
  // turn dropped the composer counter to 0 until the next turn pushed it back.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer skips a subagent sidechain turn', () => {
  // A sidechain turn reports the subagent's own context window. Reading it
  // made the counter drop to the subagent's number mid-run.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      isSidechain: true,
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 5 } },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer reports zero for a transcript with no assistant turn yet', () => {
  const usage = summarizeClaudeTokenUsage([{ type: 'user', message: { role: 'user', content: 'hi' } }], '200000');

  assert.equal(usage.used, 0);
  assert.equal(usage.total, 200_000);
});

/** Padding rows large enough to push earlier rows out of the 4MB tail window. */
function paddingLines(totalBytes: number): string {
  const line = JSON.stringify({ type: 'attachment', filler: 'x'.repeat(4096) });
  return Array.from({ length: Math.ceil(totalBytes / line.length) }, () => line).join('\n');
}

test('Claude token usage reads only the tail of a large transcript', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 7, output_tokens: 2 } } }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
      // Reading the whole file here would defeat the tail read; fail loudly.
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 7);
    assert.equal(usage.outputTokens, 2);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Claude token usage falls back to the whole file when the tail has no usage row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 11, output_tokens: 3 } } }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 3);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage reads only the tail of a large rollout', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      codexTokenCountRow(
        { input: 21, cached: 0, output: 8, total: 29 },
        { input: 210, cached: 0, output: 80, total: 290 },
        150_000,
      ),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 29,
      total: 150_000,
      inputTokens: 21,
      outputTokens: 8,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheTokens: 0,
      breakdown: { input: 21, output: 8 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex token usage falls back to the whole file when the tail has no token_count row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-codex-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'rollout-provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
        },
      }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: sessionFilePath }),
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 6);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('the Claude summarizer reads the compacted size when a compaction is the newest event', () => {
  const entries = [
    { type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_read_input_tokens: 33_000, output_tokens: 80 } } },
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 33_083, postTokens: 2_100 } },
    { type: 'user', message: { role: 'user', content: 'summary of the conversation so far' } },
  ];

  const usage = summarizeClaudeTokenUsage(entries, undefined);
  assert.equal(usage.used, 2_100);
  assert.equal(usage.inputTokens, 2_100);
  assert.equal(usage.outputTokens, 0);
});

test('the Claude summarizer keeps the last turn when the boundary records no compacted size', () => {
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 4083 } },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('a reply after a compaction is read as usual', () => {
  const entries = [
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 33_083, postTokens: 2_100 } },
    { type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 2_500, output_tokens: 40 } } },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 2_550);
});

test('the Claude context window follows the model, the setting and the session size', () => {
  assert.equal(resolveClaudeContextWindow('claude-opus-5-5', 0, undefined), 1_000_000, 'Opus 5.5 has a 1M window');
  assert.equal(resolveClaudeContextWindow('claude-sonnet-5-5[1m]', 0, undefined), 1_000_000, 'a [1m] model has a 1M window');
  assert.equal(resolveClaudeContextWindow('claude-haiku-5-5', 0, undefined), 1_000_000, 'Haiku 5.5 has a 1M window');
  assert.equal(resolveClaudeContextWindow('claude-sonnet-4-6', 0, undefined), 1_000_000, 'so does Sonnet 4.6');
  assert.equal(resolveClaudeContextWindow('claude-haiku-4-5', 0, undefined), 200_000, 'otherwise the standard 200k');
  assert.equal(resolveClaudeContextWindow('claude-haiku-4-5', 250_000, undefined), 1_000_000, 'a prompt past 200k proves a larger window');
  assert.equal(resolveClaudeContextWindow('claude-opus-5-5', 0, '300000'), 300_000, 'CONTEXT_WINDOW overrides a guess');
});

test('a window the SDK reports beats the setting and every guess', () => {
  rememberClaudeContextWindows({ 'claude-test-model-1[1m]': { contextWindow: 640_000 } });

  assert.equal(resolveClaudeContextWindow('claude-test-model-1', 0, '300000'), 640_000);
  assert.equal(resolveClaudeContextWindow('claude-test-model-1[1m]', 0, undefined), 640_000);
});

test('the Claude summarizer measures against the transcript model\'s window', () => {
  const entries = [
    { type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, undefined).total, 1_000_000);
});

test('a 1M session does not lend its window to a standard session of the same model', () => {
  rememberClaudeContextWindows({ 'claude-test-model-2': { contextWindow: 200_000 } });
  rememberClaudeContextWindows({ 'claude-test-model-2[1m]': { contextWindow: 1_000_000 } });

  assert.equal(resolveClaudeContextWindow('claude-test-model-2', 0, ''), 200_000);
  assert.equal(resolveClaudeContextWindow('claude-test-model-2[1m]', 0, ''), 1_000_000);
});
