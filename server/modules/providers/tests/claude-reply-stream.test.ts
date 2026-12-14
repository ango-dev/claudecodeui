import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Claude's reply is shown while it is written: the SDK's partial-message
 * events become `stream_delta` frames, and the whole `assistant` message that
 * ends each text block is sent as the stream's final row. These drive
 * `queryClaudeSDK` with a scripted SDK stream (the seam is
 * `context.createQuery`) and read the frames it writes.
 */

const NATIVE_ID = 'native-stream-session';

const textDelta = (text: string, extra: AnyRecord = {}) => ({
  type: 'stream_event',
  session_id: NATIVE_ID,
  parent_tool_use_id: null,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ...extra,
});

const assistant = (content: AnyRecord[], extra: AnyRecord = {}) => ({
  type: 'assistant',
  session_id: NATIVE_ID,
  uuid: `uuid-${Math.random().toString(36).slice(2)}`,
  parent_tool_use_id: null,
  message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', content },
  ...extra,
});

const RESULT = { type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 };

async function runScript(script: AnyRecord[]): Promise<{ sdkOptions: AnyRecord | null; sent: NormalizedMessage[] }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-reply-stream-'));
  let sdkOptions: AnyRecord | null = null;
  const sent: NormalizedMessage[] = [];

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    sdkOptions = options;
    void (async () => {
      for await (const _message of prompt) { /* the CLI reads its stdin */ }
    })();
    const iterator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: NATIVE_ID };
      for (const message of script) yield message;
    })();
    return Object.assign(iterator, { interrupt: async () => {}, stopTask: async () => {} });
  };

  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, setSessionId: () => {}, userId: null };

  try {
    await queryClaudeSDK('hello', { sessionId: 'app-stream-session', cwd }, writer as never, context);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  return { sdkOptions, sent };
}

/** The frames a transcript is made of, in order, without status and bookkeeping frames. */
const transcriptFrames = (sent: NormalizedMessage[]) => sent
  .filter((message) => ['stream_delta', 'stream_end', 'text', 'tool_use', 'thinking', 'complete'].includes(message.kind))
  .map((message) => (message.kind === 'text' || message.kind === 'stream_delta'
    ? `${message.kind}${message.streamed ? '*' : ''}:${message.content}`
    : message.kind));

test('the SDK is asked for partial messages', async () => {
  const { sdkOptions } = await runScript([RESULT]);
  assert.equal(sdkOptions?.includePartialMessages, true);
});

test('a reply streams as gathered deltas and ends with its whole row, flagged as the stream\'s', async () => {
  const { sent } = await runScript([
    { type: 'stream_event', session_id: NATIVE_ID, parent_tool_use_id: null, event: { type: 'message_start', message: { usage: { input_tokens: 5 } } } },
    textDelta('All '),
    textDelta('tests '),
    textDelta('pass.'),
    assistant([{ type: 'text', text: 'All tests pass.' }]),
    RESULT,
  ]);

  const frames = transcriptFrames(sent);
  const deltas = sent.filter((message) => message.kind === 'stream_delta');
  assert.ok(deltas.length <= 1, 'tokens are gathered, not sent one frame each');
  assert.ok('All tests pass.'.startsWith(deltas.map((message) => message.content).join('')));
  assert.deepEqual(frames.slice(deltas.length), ['text*:All tests pass.', 'stream_end', 'complete']);

  const reply = sent.find((message) => message.kind === 'text');
  assert.equal(reply?.model, 'claude-sonnet-4-5', 'the final row is the SDK message, with everything it carries');
});

test('text, a tool call, then more text: each block is its own stream, in order', async () => {
  const { sent } = await runScript([
    textDelta('Let me check.'),
    assistant([{ type: 'text', text: 'Let me check.' }]),
    { type: 'stream_event', session_id: NATIVE_ID, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command"' } } },
    assistant([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }]),
    textDelta('Done.'),
    assistant([{ type: 'text', text: 'Done.' }]),
    RESULT,
  ]);

  const frames = transcriptFrames(sent).filter((frame) => !frame.startsWith('stream_delta'));
  assert.deepEqual(frames, ['text*:Let me check.', 'stream_end', 'tool_use', 'text*:Done.', 'stream_end', 'complete']);
});

test('a subagent\'s text and the model\'s thinking are not streamed into the reply', async () => {
  const { sent } = await runScript([
    textDelta('from the subagent', { parent_tool_use_id: 'toolu_agent' }),
    { type: 'stream_event', session_id: NATIVE_ID, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } },
    assistant([{ type: 'text', text: 'Answer.' }]),
    RESULT,
  ]);

  assert.deepEqual(transcriptFrames(sent), ['text:Answer.', 'complete'], 'a reply that did not stream arrives as it always did');
});

test('text whose whole message never arrives stands as streamed and is closed before the turn ends', async () => {
  const { sent } = await runScript([textDelta('Half a rep'), RESULT]);

  assert.deepEqual(transcriptFrames(sent), ['stream_delta:Half a rep', 'stream_end', 'complete']);
});
