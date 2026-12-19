/**
 * Agent questions
 * ===============
 *
 * CloudCLI's own `AskUserQuestion` tool, for agents that have no native way to
 * ask the user a structured question over the protocol CloudCLI drives them
 * with. Claude has `AskUserQuestion`; Codex has `request_user_input` (enabled
 * outside plan mode by the Codex runtime); Antigravity's ACP has nothing, so
 * the Antigravity runtime offers this tool to agy as an MCP server.
 *
 * The tool takes the same input as Claude's `AskUserQuestion`, so the chat's
 * question card shows it unchanged. A call blocks until the user answers in
 * the chat (or skips the card, or the turn ends) and returns the answers as
 * text, worded as Claude's tool words them, so the chat folds them into the
 * transcript's question card the same way.
 *
 * Transport: one streamable-HTTP MCP endpoint on CloudCLI's own server
 * (`agent-questions-mcp.routes.ts`), reached directly by an agent that speaks
 * MCP over HTTP, or through the stdio shim (`agent-questions-mcp-stdio.ts`)
 * by one that only starts stdio servers. Each run opens its own channel with
 * `openAgentQuestionChannel`: a random bearer token that reaches that run's
 * questions and nothing else, and stops working when the run closes it. The
 * token is kept only as a SHA-256 digest and is never logged.
 */

import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentQuestion, AgentQuestionOutcome, AnyRecord } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * The tool's name, Claude's own, so the chat card, the pending-approval list
 * and notifications treat it exactly like Claude's question. Used by the
 * Antigravity runtime (the card's tool name, and no separate approval for the
 * tool) and its tool-call reader (the transcript row's tool name).
 */
export const AGENT_QUESTION_TOOL_NAME = 'AskUserQuestion';

/** The MCP server name agents see the tool under. */
const MCP_SERVER_NAME = 'cloudcli';

/** Where `server/index.ts` mounts the MCP endpoint (agent-questions-mcp.routes.ts). */
const MCP_ENDPOINT_PATH = '/api/agent-questions-mcp';

/** MCP protocol versions the endpoint speaks; the newest is answered to a client asking for another. */
const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Claude's limits on one call: 1-4 questions. Options are checked only for having a label. */
const MAX_QUESTIONS = 4;

const ENV_URL = 'CLOUDCLI_AGENT_QUESTIONS_MCP_URL';
const ENV_TOKEN = 'CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN';

// ---------------------------------------------------------------------------
// What the model is told
// ---------------------------------------------------------------------------

/**
 * The short guidance an agent gets about its question tool, in the spirit of
 * Claude's own AskUserQuestion guidance: use it for genuine decisions only.
 * `toolName` is how that agent sees the tool. Used by the Codex runtime (its
 * developer instructions, for `request_user_input`) and by this module's MCP
 * server (`initialize` instructions and the tool description).
 */
export function describeAgentQuestionGuidance(toolName: string): string {
  return [
    `CloudCLI shows the \`${toolName}\` tool to the user as a question card in their chat and returns their answers.`,
    'Use it when you need a genuine decision from the user: a choice between real alternatives, an assumption that would change the work, or information you cannot find yourself.',
    'Ask 1-4 short questions with 2-4 clear options each; the user can also type their own answer.',
    'Do not use it to ask permission to run commands or edit files, for anything you can learn from the project, or just to check in.',
    'If it returns no answer, continue with your best judgment and say what you assumed.',
  ].join(' ');
}

/** Claude's AskUserQuestion input schema, so agents are asked for exactly what the chat card shows. */
const QUESTION_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_QUESTIONS,
      description: 'Questions to ask the user (1-4 questions).',
      items: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'The complete question to ask the user. Should be clear, specific, and end with a question mark.',
          },
          header: {
            type: 'string',
            description: 'Very short label displayed as a chip/tag (max 12 chars). Examples: "Auth method", "Library", "Approach".',
          },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            description: 'The available choices for this question. Must have 2-4 options. Each option should be a distinct, mutually exclusive choice (unless multiSelect is enabled). There should be no "Other" option; one is provided automatically.',
            items: {
              type: 'object',
              properties: {
                label: {
                  type: 'string',
                  description: 'The display text for this option that the user will see and select. Should be concise (1-5 words).',
                },
                description: {
                  type: 'string',
                  description: 'Explanation of what this option means or what will happen if chosen.',
                },
              },
              required: ['label', 'description'],
            },
          },
          multiSelect: {
            type: 'boolean',
            description: 'Set to true to allow the user to select multiple options instead of just one.',
          },
        },
        required: ['question', 'header', 'options', 'multiSelect'],
      },
    },
  },
  required: ['questions'],
};

const TOOL_DEFINITION = {
  name: AGENT_QUESTION_TOOL_NAME,
  title: 'Ask the user',
  description: `Asks the user multiple-choice questions and waits for their answers. ${describeAgentQuestionGuidance(AGENT_QUESTION_TOOL_NAME)}`,
  inputSchema: QUESTION_INPUT_SCHEMA,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

// ---------------------------------------------------------------------------
// Input and result
// ---------------------------------------------------------------------------

/**
 * Reads an AskUserQuestion call's arguments. Lenient where the card copes
 * (a missing header or description, a missing `multiSelect` means single
 * choice), strict where it cannot (no question text, no options at all).
 */
function parseQuestions(input: unknown): { questions: AgentQuestion[] } | { error: string } {
  const rawQuestions = readObjectRecord(input)?.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { error: 'AskUserQuestion needs a non-empty "questions" array.' };
  }
  if (rawQuestions.length > MAX_QUESTIONS) {
    return { error: `AskUserQuestion takes at most ${MAX_QUESTIONS} questions per call.` };
  }
  const questions: AgentQuestion[] = [];
  for (const [index, entry] of rawQuestions.entries()) {
    const record = readObjectRecord(entry);
    const question = readOptionalString(record?.question)?.trim();
    if (!record || !question) {
      return { error: `Question ${index + 1} has no "question" text.` };
    }
    const options = (Array.isArray(record.options) ? record.options : [])
      .map((option: unknown) => readObjectRecord(option))
      .filter((option): option is AnyRecord => Boolean(readOptionalString(option?.label)?.trim()))
      .map((option) => ({
        label: String(option.label).trim(),
        description: typeof option.description === 'string' ? option.description : '',
      }));
    if (options.length === 0) {
      return { error: `Question ${index + 1} ("${question}") needs at least one option with a "label".` };
    }
    questions.push({
      question,
      header: readOptionalString(record.header)?.trim() || `Question ${index + 1}`,
      options,
      multiSelect: record.multiSelect === true,
    });
  }
  return { questions };
}

/**
 * The tool result the model reads. Answers are worded as Claude's
 * AskUserQuestion result is (`"question"="answer"`), which the chat also
 * parses to show the picked answers on the transcript's question card.
 */
function describeOutcome(questions: AgentQuestion[], outcome: AgentQuestionOutcome): { text: string; isError: boolean } {
  switch (outcome.status) {
    case 'answered': {
      const answered = questions
        .map((question, index) => ({ question: question.question, labels: outcome.answers[index] ?? [] }))
        .filter((entry) => entry.labels.length > 0);
      const unanswered = questions.filter((_, index) => (outcome.answers[index] ?? []).length === 0);
      if (answered.length === 0) {
        return {
          text: 'The user submitted the questions without picking any answer. Continue with your best judgment, and say what you assumed.',
          isError: false,
        };
      }
      const pairs = answered.map((entry) => `"${entry.question}"="${entry.labels.join(', ')}"`).join(', ');
      const skipped = unanswered.length > 0
        ? ` The user left ${unanswered.map((question) => `"${question.question}"`).join(', ')} unanswered.`
        : '';
      return {
        text: `Your questions have been answered: ${pairs}.${skipped} You can now continue with the user's answers in mind.`,
        isError: false,
      };
    }
    case 'dismissed':
      return {
        text: 'The user dismissed the questions without answering. Do not ask them again; continue with your best judgment, and say what you assumed.',
        isError: false,
      };
    case 'unattended':
      return {
        text: 'Nobody can answer questions in this run: it runs unattended. Do not ask again; continue with your best judgment, and say what you assumed.',
        isError: true,
      };
    case 'timeout':
      return {
        text: 'The user did not answer in time. Continue with your best judgment, and say what you assumed.',
        isError: true,
      };
    case 'cancelled':
    default:
      return { text: 'The question was withdrawn before the user answered: the turn was stopped or the call was cancelled.', isError: true };
  }
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/**
 * Shows one round of questions to the user of the run that owns the channel
 * and resolves how it ended. `signal` aborts when the agent withdraws the
 * call (MCP `notifications/cancelled`, a dropped connection) or the channel
 * closes; the card must then be withdrawn and the promise settle `cancelled`.
 */
type AgentQuestionAsk = (questions: AgentQuestion[], signal: AbortSignal) => Promise<AgentQuestionOutcome>;

type ChannelState = {
  ask: AgentQuestionAsk;
  /** Calls waiting on the user, by their JSON-RPC id, so `notifications/cancelled` can withdraw one. */
  inFlight: Map<string, AbortController>;
};

/**
 * Open channels by the SHA-256 digest of their token. Keyed by digest so the
 * lookup costs the same however much of a guessed token matches, and so the
 * token itself is held only by the run that opened it.
 */
const channels = new Map<string, ChannelState>();

const digestToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** One run's question channel: its token, and `close` to revoke it. */
type AgentQuestionChannel = {
  /** 256 random bits, base64url; what the agent's MCP client presents as its bearer token. */
  token: string;
  /** Revokes the token and withdraws every call still waiting (idempotent). */
  close(): void;
};

/**
 * Opens a question channel for one run: questions sent with its token reach
 * `ask` and no other run's. Used by the Antigravity runtime once per turn; the
 * runtime closes it when the turn ends.
 */
export function openAgentQuestionChannel(ask: AgentQuestionAsk): AgentQuestionChannel {
  const token = randomBytes(32).toString('base64url');
  const key = digestToken(token);
  const state: ChannelState = { ask, inFlight: new Map() };
  channels.set(key, state);
  return {
    token,
    close: () => {
      if (channels.get(key) !== state) {
        return;
      }
      channels.delete(key);
      for (const controller of state.inFlight.values()) {
        controller.abort();
      }
      state.inFlight.clear();
    },
  };
}

/** Whether `token` belongs to an open channel. Used by the MCP route to refuse anything else with 401. */
export function isAgentQuestionChannelOpen(token: string): boolean {
  return channels.has(digestToken(token));
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/**
 * Answers one MCP JSON-RPC message sent with `token`: `initialize`, `ping`,
 * `tools/list`, `tools/call` (AskUserQuestion, which waits for the user) and
 * `notifications/cancelled`. Resolves the response, or null for a
 * notification or a response, which get none. `signal` aborts when the
 * caller's connection drops. Used by the MCP route, which has checked the token.
 */
export async function handleAgentQuestionsMcpMessage(
  token: string,
  message: unknown,
  signal: AbortSignal,
): Promise<AnyRecord | null> {
  const record = readObjectRecord(message);
  const method = readOptionalString(record?.method);
  const hasId = record?.id !== undefined && record?.id !== null;
  if (!record || !method) {
    // A response to a request this server never sends, or not JSON-RPC at all.
    return hasId ? rpcError(record?.id, -32600, 'Invalid request.') : null;
  }
  const params = readObjectRecord(record.params) ?? {};
  const state = channels.get(digestToken(token));

  if (!hasId) {
    if (method === 'notifications/cancelled' && state) {
      state.inFlight.get(String(params.requestId))?.abort();
    }
    return null;
  }
  const { id } = record;
  if (!state) {
    return rpcError(id, -32001, 'This CloudCLI question channel is closed.');
  }

  switch (method) {
    case 'initialize': {
      const requested = readOptionalString(params.protocolVersion);
      return rpcResult(id, {
        protocolVersion: requested && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: 'CloudCLI', version: '1.0.0' },
        instructions: describeAgentQuestionGuidance(AGENT_QUESTION_TOOL_NAME),
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: [TOOL_DEFINITION] });
    case 'tools/call': {
      if (params.name !== AGENT_QUESTION_TOOL_NAME) {
        return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      }
      const parsed = parseQuestions(params.arguments);
      if ('error' in parsed) {
        return rpcResult(id, { content: [{ type: 'text', text: parsed.error }], isError: true });
      }
      const callKey = String(id);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      state.inFlight.get(callKey)?.abort();
      state.inFlight.set(callKey, controller);
      let outcome: AgentQuestionOutcome;
      try {
        outcome = signal.aborted
          ? { status: 'cancelled' }
          : await state.ask(parsed.questions, controller.signal);
      } catch (error) {
        console.warn('[AgentQuestions] A question could not be shown:', error instanceof Error ? error.message : error);
        outcome = { status: 'cancelled' };
      } finally {
        signal.removeEventListener('abort', abort);
        if (state.inFlight.get(callKey) === controller) {
          state.inFlight.delete(callKey);
        }
      }
      const { text, isError } = describeOutcome(parsed.questions, outcome);
      return rpcResult(id, { content: [{ type: 'text', text }], isError });
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// How agents reach the endpoint
// ---------------------------------------------------------------------------

/**
 * The URL agents reach the MCP endpoint at: CloudCLI's own port on the
 * address it listens on, loopback when it listens on every interface.
 * `CLOUDCLI_AGENT_QUESTIONS_MCP_URL` overrides it (tests, unusual setups).
 */
function resolveAgentQuestionsMcpUrl(): string {
  const override = process.env[ENV_URL]?.trim();
  if (override) {
    return override;
  }
  const host = process.env.HOST?.trim() || '0.0.0.0';
  let connectHost = host;
  if (host === '0.0.0.0') {
    connectHost = '127.0.0.1';
  } else if (host === '::' || host === '::1' || host === '[::1]') {
    connectHost = '[::1]';
  } else if (host.includes(':') && !host.startsWith('[')) {
    connectHost = `[${host}]`;
  }
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://${connectHost}:${port}${MCP_ENDPOINT_PATH}`;
}

/**
 * The stdio shim's command line. Next to this file: compiled `.js` runs on
 * Node as is; the `.ts` source (development, tests) runs through tsx.
 * ELECTRON_RUN_AS_NODE makes a desktop build's executable run it as Node.
 */
function resolveStdioShimCommand(): { command: string; args: string[] } {
  const thisFile = fileURLToPath(import.meta.url);
  const extension = path.extname(thisFile);
  const script = path.join(path.dirname(thisFile), `agent-questions-mcp-stdio${extension}`);
  return {
    command: process.execPath,
    args: extension === '.ts' ? ['--import', import.meta.resolve('tsx/esm'), script] : [script],
  };
}

/**
 * The ACP `mcpServers` entry that gives an agent this run's question tool:
 * `http` (bearer token in a header) when the agent declared
 * `mcpCapabilities.http`, else `stdio` (the shim, with the URL and token in
 * its environment; every ACP agent must support stdio servers). Used by the
 * Antigravity runtime for `session/new`, `session/load` and `session/resume`.
 */
export function buildAgentQuestionsAcpMcpServer(token: string, transport: 'http' | 'stdio'): AnyRecord {
  const url = resolveAgentQuestionsMcpUrl();
  if (transport === 'http') {
    return { type: 'http', name: MCP_SERVER_NAME, url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] };
  }
  const { command, args } = resolveStdioShimCommand();
  return {
    name: MCP_SERVER_NAME,
    command,
    args,
    env: [
      { name: ENV_URL, value: url },
      { name: ENV_TOKEN, value: token },
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
    ],
  };
}

/**
 * Whether an agent's tool call is this module's question tool, however the
 * agent prefixes MCP tool names (`AskUserQuestion`, `cloudcli/AskUserQuestion`,
 * `mcp_cloudcli_AskUserQuestion`, ...). Used by the Antigravity runtime (no
 * separate approval for it) and its history reader (shown as the question card).
 *
 * A prefixed name must name CloudCLI's own server: the runtime skips agy's
 * approval for this tool, so another MCP server's tool that happens to be
 * called AskUserQuestion must not slip through without asking.
 */
export function isAgentQuestionToolName(name: unknown): boolean {
  if (typeof name !== 'string') {
    return false;
  }
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const tool = AGENT_QUESTION_TOOL_NAME.toLowerCase();
  return normalized === tool || normalized.endsWith(`${MCP_SERVER_NAME}${tool}`);
}
