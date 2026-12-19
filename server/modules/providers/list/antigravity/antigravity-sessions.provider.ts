import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { AGENT_QUESTION_TOOL_NAME, isAgentQuestionToolName } from '@/modules/agent-questions/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import {
  isAntigravityAuthRequiredError,
  withAntigravityAcp,
} from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import { resolveAntigravityCli } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import { stampAntigravityHistory } from '@/modules/providers/list/antigravity/antigravity-history-times.store.js';
import { antigravityUsageStore } from '@/modules/providers/list/antigravity/antigravity-usage.store.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  errorMessage,
  readObjectRecord,
  readOptionalString,
  sliceTailPage,
  truncateSubagentActivity,
} from '@/shared/utils.js';

const PROVIDER = 'antigravity';

/** How long a loaded history is served from memory before agy is asked again. */
const HISTORY_CACHE_TTL_MS = 60_000;

/** How long `session/load` may take to replay a long conversation. */
const HISTORY_LOAD_TIMEOUT_MS = 120_000;

/**
 * How long a history load keeps agy open, after `session/load` has answered,
 * for the `usage_update` agy sends about the restored session. ACP has agents
 * send it after the load "if current data is available", so it can come a
 * moment later; closing agy at once lost it, and a session showed no context
 * until a turn ran.
 */
const USAGE_AFTER_LOAD_WAIT_MS = 2_000;

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

/** What is known about one ACP tool call, merged from `tool_call` and its `tool_call_update`s. */
type ToolCallState = {
  toolCallId: string;
  /** agy's own tool name (`run_command`), a non-standard field agy 1.5.19 sends. */
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: AnyRecord;
  rawOutput?: unknown;
  content: AnyRecord[];
  locations: AnyRecord[];
};

function mergeToolCall(previous: ToolCallState | undefined, update: AnyRecord): ToolCallState | null {
  const toolCallId = readOptionalString(update.toolCallId);
  if (!toolCallId) {
    return null;
  }
  const rawInput = readObjectRecord(update.rawInput) ?? readObjectRecord(update.args);
  return {
    toolCallId,
    name: readOptionalString(update.name) ?? previous?.name,
    kind: readOptionalString(update.kind) ?? previous?.kind,
    title: readOptionalString(update.title) ?? previous?.title,
    status: readOptionalString(update.status) ?? previous?.status,
    rawInput: rawInput ?? previous?.rawInput,
    rawOutput: update.rawOutput !== undefined ? update.rawOutput : previous?.rawOutput,
    content: Array.isArray(update.content)
      ? update.content.map((entry: unknown) => readObjectRecord(entry)).filter(Boolean) as AnyRecord[]
      : previous?.content ?? [],
    locations: Array.isArray(update.locations)
      ? update.locations.map((entry: unknown) => readObjectRecord(entry)).filter(Boolean) as AnyRecord[]
      : previous?.locations ?? [],
  };
}

/** The first string among `keys` in `input`, matched case-insensitively. */
function pickString(input: AnyRecord | undefined, ...keys: string[]): string | undefined {
  if (!input) {
    return undefined;
  }
  const lowerCased = new Map(Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]));
  for (const key of keys) {
    const value = lowerCased.get(key.toLowerCase());
    if (typeof value === 'string' && value) {
      return value;
    }
  }
  return undefined;
}

function pickNumber(input: AnyRecord | undefined, ...keys: string[]): number | undefined {
  if (!input) {
    return undefined;
  }
  const lowerCased = new Map(Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]));
  for (const key of keys) {
    const value = lowerCased.get(key.toLowerCase());
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

const PATH_KEYS = ['AbsolutePath', 'TargetFile', 'File', 'FilePath', 'file_path', 'Path', 'path', 'Uri'];
const DIRECTORY_KEYS = ['SearchPath', 'SearchDirectory', 'DirectoryPath', 'Directory', 'Path', 'path'];

const BASH_TOOLS = new Set(['run_command']);
const READ_TOOLS = new Set(['view_file', 'view_file_outline', 'view_code_item', 'read_file']);
const WRITE_TOOLS = new Set(['write_to_file', 'create_file']);
const EDIT_TOOLS = new Set(['replace_file_content', 'multi_replace_file_content', 'edit_file']);
const GREP_TOOLS = new Set(['grep_search', 'codebase_search']);
const GLOB_TOOLS = new Set(['find_by_name']);
const LIST_TOOLS = new Set(['list_dir']);
const FETCH_TOOLS = new Set(['read_url_content']);
const SEARCH_WEB_TOOLS = new Set(['search_web']);
const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'browser_subagent']);

/**
 * Maps one agy tool call onto the tool rows the chat already renders, by agy's
 * tool name first and the ACP `kind` second:
 *
 * | agy tool / ACP kind                                   | Row       |
 * | ----------------------------------------------------- | --------- |
 * | `run_command`, kind `execute`                         | Bash      |
 * | `view_file*`, `view_code_item`, kind `read`           | Read      |
 * | `write_to_file`, `create_file`, a diff with no old text | Write   |
 * | `replace_file_content`, `edit_file`, kind `edit`      | Edit      |
 * | `grep_search`, `codebase_search`, kind `search`       | Grep      |
 * | `find_by_name`, `list_dir`                            | Glob      |
 * | `read_url_content`, kind `fetch`                      | WebFetch  |
 * | `search_web`                                          | WebSearch |
 * | `invoke_subagent`, `browser_subagent`                 | Task      |
 * | CloudCLI's `AskUserQuestion` MCP tool, however agy prefixes it | AskUserQuestion |
 *
 * Anything else keeps agy's own name and raw input, which the chat shows as a
 * generic tool row. Only `run_command` and its `CommandLine` argument are
 * verified against agy 1.5.19; the other names come from the 1.5.19 binary
 * and their argument names are read loosely (several spellings each).
 */
function mapAntigravityToolCall(state: ToolCallState): { toolName: string; toolInput: AnyRecord } {
  const name = (state.name ?? '').toLowerCase();
  const kind = state.kind ?? '';
  const input = state.rawInput ?? {};
  const locationPath = readOptionalString(state.locations[0]?.path);
  const diff = state.content.find((entry) => entry.type === 'diff');
  const filePath = () => pickString(input, ...PATH_KEYS) ?? readOptionalString(diff?.path) ?? locationPath;

  const knownName = name.length > 0 && [
    BASH_TOOLS, READ_TOOLS, WRITE_TOOLS, EDIT_TOOLS, GREP_TOOLS, GLOB_TOOLS, LIST_TOOLS, FETCH_TOOLS, SEARCH_WEB_TOOLS, SUBAGENT_TOOLS,
  ].some((names) => names.has(name));

  // CloudCLI's question tool renders as Claude's question card; its result
  // text ("Your questions have been answered: ...") fills in the answers.
  // How agy names an MCP tool's call is not recorded, so the title counts
  // too when the name is missing.
  if (isAgentQuestionToolName(state.name) || (!state.name && isAgentQuestionToolName(state.title))) {
    return {
      toolName: AGENT_QUESTION_TOOL_NAME,
      toolInput: Array.isArray(input.questions) ? { questions: input.questions } : input,
    };
  }
  // The ACP kind decides only for a tool agy names differently, and only when
  // the input has what the row needs.
  const byKind = (expected: string, hasField: boolean) => !knownName && kind === expected && hasField;

  const commandLine = pickString(input, 'CommandLine', 'command', 'cmd');
  if (BASH_TOOLS.has(name) || byKind('execute', Boolean(commandLine))) {
    const command = commandLine ?? state.title ?? '';
    const description = pickString(input, 'toolSummary', 'description');
    return { toolName: 'Bash', toolInput: { command, ...(description ? { description } : {}) } };
  }

  const isEdit = EDIT_TOOLS.has(name) || byKind('edit', true);
  if (WRITE_TOOLS.has(name) || (isEdit && diff && !readOptionalString(diff.oldText))) {
    return {
      toolName: 'Write',
      toolInput: {
        file_path: filePath() ?? '',
        content: pickString(input, 'CodeContent', 'Content', 'content') ?? readOptionalString(diff?.newText) ?? '',
      },
    };
  }

  if (isEdit) {
    const chunks = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks.map((chunk: unknown) => readObjectRecord(chunk)) : [];
    const firstChunk = chunks.find(Boolean) ?? undefined;
    return {
      toolName: 'Edit',
      toolInput: {
        file_path: filePath() ?? '',
        old_string: readOptionalString(diff?.oldText) ?? pickString(input, 'TargetContent') ?? pickString(firstChunk, 'TargetContent') ?? '',
        new_string: readOptionalString(diff?.newText) ?? pickString(input, 'ReplacementContent') ?? pickString(firstChunk, 'ReplacementContent') ?? '',
      },
    };
  }

  if (LIST_TOOLS.has(name)) {
    return { toolName: 'Glob', toolInput: { pattern: '*', path: pickString(input, ...DIRECTORY_KEYS) ?? locationPath ?? '' } };
  }

  if (GLOB_TOOLS.has(name)) {
    return {
      toolName: 'Glob',
      toolInput: {
        pattern: pickString(input, 'Pattern', 'pattern', 'Query', 'Name') ?? state.title ?? '',
        path: pickString(input, ...DIRECTORY_KEYS) ?? locationPath ?? '',
      },
    };
  }

  if (READ_TOOLS.has(name) || byKind('read', Boolean(filePath()))) {
    const offset = pickNumber(input, 'StartLine', 'offset');
    const endLine = pickNumber(input, 'EndLine');
    return {
      toolName: 'Read',
      toolInput: {
        file_path: filePath() ?? state.title ?? '',
        ...(offset !== undefined ? { offset } : {}),
        ...(offset !== undefined && endLine !== undefined ? { limit: Math.max(0, endLine - offset + 1) } : {}),
      },
    };
  }

  if (GREP_TOOLS.has(name) || byKind('search', Boolean(pickString(input, 'Query', 'Pattern', 'query', 'pattern')))) {
    return {
      toolName: 'Grep',
      toolInput: {
        pattern: pickString(input, 'Query', 'Pattern', 'pattern', 'query', 'SearchTerm') ?? state.title ?? '',
        path: pickString(input, ...DIRECTORY_KEYS) ?? locationPath ?? '',
      },
    };
  }

  if (FETCH_TOOLS.has(name) || byKind('fetch', Boolean(pickString(input, 'Url', 'url', 'Uri')))) {
    return { toolName: 'WebFetch', toolInput: { url: pickString(input, 'Url', 'url', 'Uri') ?? state.title ?? '' } };
  }

  if (SEARCH_WEB_TOOLS.has(name)) {
    return { toolName: 'WebSearch', toolInput: { query: pickString(input, 'query', 'Query') ?? state.title ?? '' } };
  }

  if (SUBAGENT_TOOLS.has(name)) {
    return {
      toolName: 'Task',
      toolInput: {
        subagent_type: state.name,
        description: state.title ?? pickString(input, 'toolSummary', 'Description') ?? state.name,
        prompt: pickString(input, 'Prompt', 'prompt', 'Task', 'Instruction') ?? '',
      },
    };
  }

  return {
    toolName: state.name ?? state.title ?? (kind ? `agy:${kind}` : 'Tool'),
    toolInput: state.title ? { ...input, title: state.title } : input,
  };
}

/**
 * The chat tool row for one ACP tool call (`tool_call`, or the `toolCall` of a
 * `session/request_permission`), plus the one-line target it acts on. Used by
 * the Antigravity runtime to show a permission request the way the call's row
 * will look, and by the tests of the tool mapping above.
 */
export function describeAntigravityToolCall(toolCall: unknown): {
  toolCallId: string;
  toolName: string;
  toolInput: AnyRecord;
  target: string;
} | null {
  const record = readObjectRecord(toolCall);
  const state = record ? mergeToolCall(undefined, record) : null;
  if (!state) {
    return null;
  }
  const { toolName, toolInput } = mapAntigravityToolCall(state);
  const target = pickString(toolInput, 'command', 'file_path', 'url', 'pattern', 'query', 'description')
    ?? state.title
    ?? toolName;
  return { toolCallId: state.toolCallId, toolName, toolInput, target };
}

/** The text of a finished tool call: its `rawOutput.output`, else its text content blocks. */
function readToolResultText(state: ToolCallState, toolName: string): string {
  const rawOutput = readObjectRecord(state.rawOutput);
  let text = typeof rawOutput?.output === 'string'
    ? rawOutput.output
    : state.content
      .map((entry) => (entry.type === 'content' ? readOptionalString(readObjectRecord(entry.content)?.text) : undefined))
      .filter((value): value is string => Boolean(value))
      .join('\n');
  if (!text && typeof state.rawOutput === 'string') {
    text = state.rawOutput;
  }
  if (!text && rawOutput && Object.keys(rawOutput).length > 0) {
    text = JSON.stringify(rawOutput, null, 2);
  }
  if (toolName === 'Bash') {
    // agy prefixes command output with its own run record ("Created At: …,
    // Command exited with code 0.\n\nCommand output:\n"); the row shows the output.
    const marker = text.indexOf('Command output:\n');
    if (marker >= 0) {
      text = text.slice(marker + 'Command output:\n'.length);
    }
    text = text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  }
  return text;
}

function isFinishedStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'failed';
}

function isToolFailure(state: ToolCallState): boolean {
  if (state.status === 'failed') {
    return true;
  }
  const exitCode = readObjectRecord(state.rawOutput)?.exit_code;
  return typeof exitCode === 'number' && exitCode !== 0;
}

// ---------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------

/** Upper bound on how much of a subagent's timeline a history load sends, as for the other providers. */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

/**
 * A subagent's foreground state as ACP reports it: a child session's own
 * `state_update`, or the `state` its parent mirrors on `subagent_update`
 * (`running`, `requires_action`, `idle` with a `stopReason`, `unknown`).
 */
type ChildSessionState = { state: string; stopReason?: string };

function readChildSessionState(value: unknown): ChildSessionState | null {
  if (typeof value === 'string' && value) {
    return { state: value };
  }
  const record = readObjectRecord(value);
  const state = readOptionalString(record?.state);
  return state ? { state, stopReason: readOptionalString(record?.stopReason) } : null;
}

/** One session a subagent call spawned, and the normalizer its updates go through. */
type ChildSession = {
  sessionId: string;
  /** The subagent call it belongs to, once known. */
  callId?: string;
  state?: ChildSessionState;
  normalizer?: AntigravityUpdateNormalizer;
  /** Whether anything of the agent's own work has arrived. */
  reported: boolean;
};

/** A subagent call (`invoke_subagent`, `browser_subagent`) and what is known of its agents. */
type SubagentCall = {
  toolCallId: string;
  childSessionIds: string[];
  /** History: the agent's rows, turned into its timeline when the card is written. */
  historyRows: NormalizedMessage[];
  /** Live: the card last sent, so a re-send happens only when it changed. */
  lastSentCard?: string;
};

/**
 * The timeline entry for one replayed row of a subagent's own session, or
 * null for a row the timeline skips. Without a time: agy's replay carries
 * none, so the row's stamp is only when this load ran, and the chat shows no
 * time rather than that one. (Live, the rows reach the chat with the time
 * they arrived and are folded into the card there.)
 */
function toSubagentActivity(message: NormalizedMessage): SubagentActivity | null {
  if (message.kind === 'tool_use') {
    return {
      kind: 'tool',
      toolId: message.toolId,
      toolName: message.toolName,
      toolInput: message.toolInput,
      toolResult: message.toolResult ?? null,
    };
  }
  if ((message.kind === 'text' && message.role === 'assistant') || message.kind === 'thinking') {
    return message.content?.trim()
      ? { kind: message.kind === 'thinking' ? 'thinking' : 'text', content: message.content }
      : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Session updates
// ---------------------------------------------------------------------------

type UserAttachment = { path: string; name?: string; mimeType?: string; data?: string };

function readUriPath(uri: string | undefined): string | undefined {
  if (!uri) {
    return undefined;
  }
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri;
    }
  }
  return uri;
}

/**
 * Turns the `session/update` notifications of one Antigravity session into
 * chat messages, statefully: agy streams assistant text and thoughts as many
 * small chunks and a tool call as a `tool_call` followed by updates.
 *
 * - `live` (a running turn): assistant text streams as `stream_delta` and ends
 *   with `stream_end` when something else arrives; a thought is sent as one
 *   `thinking` message when it ends; a tool call is sent as `tool_use` when it
 *   first appears and as `tool_result` when it finishes; user chunks are
 *   dropped (the chat gateway announces the turn's prompt itself).
 * - `history` (a `session/load` replay): chunks are joined into whole `text`,
 *   `thinking` and user messages, and a tool call's result is attached to its
 *   `tool_use` row.
 *
 * In both modes `plan` becomes a `TodoWrite` row, the fork's checklist, and
 * `usage_update` / `session_info_update` are kept on the normalizer
 * (`usage`, `title`) rather than turned into rows.
 *
 * A subagent call (`invoke_subagent`, `browser_subagent`) is a `Task` card
 * carrying `subagent`. What the agent itself does reaches it in the shapes
 * ACP defines for subagents: the parent announces the child session with a
 * `subagent_update` (`update.sessionId`, `state`), a tool call names the
 * session it spawned in a `{ type: "session", sessionId }` content item, and
 * the child's own `session/update`s carry its session id, which the caller
 * hands to `pushSubagentUpdate`. Live, the child's rows are sent stamped with
 * `parentToolUseId` (the chat folds them into the card); in history they
 * become the card's `subagentTools`. Never a row of the chat's own. An agent
 * of which agy reported nothing but its call is shown with its task and
 * result and `activityUnavailable`. Whether agy 1.5.19 sends any of the
 * subagent shapes is not recorded; they are read when present.
 *
 * Used by the Antigravity runtime (live) and this provider's history reader.
 */
export class AntigravityUpdateNormalizer {
  /** Last `usage_update`: tokens in context and the window size. */
  usage: { used: number; size: number } | null = null;
  /** Last title agy gave the session (`session_info_update`). */
  title: string | null = null;

  private readonly mode: 'live' | 'history';
  private readonly sessionId: string;
  private readonly idPrefix: string;
  private counter = 0;
  private segment: { kind: 'assistant' | 'thought' | 'user'; text: string; images: UserAttachment[]; files: UserAttachment[] } | null = null;
  private liveTextOpen = false;
  private readonly tools = new Map<string, ToolCallState>();
  private readonly emittedToolUse = new Set<string>();
  private readonly emittedToolResult = new Set<string>();
  private readonly historyToolMessages = new Map<string, NormalizedMessage>();
  /** Set on the normalizer of a subagent's own session: the card its rows belong on. */
  private readonly nested: { parentToolUseId: string; childSessionId: string } | null;
  private readonly subagentCalls = new Map<string, SubagentCall>();
  private readonly childSessions = new Map<string, ChildSession>();

  constructor(options: {
    mode: 'live' | 'history';
    sessionId: string;
    idPrefix: string;
    nested?: { parentToolUseId: string; childSessionId: string };
  }) {
    this.mode = options.mode;
    this.sessionId = options.sessionId;
    this.idPrefix = options.idPrefix;
    this.nested = options.nested ?? null;
  }

  /**
   * Normalizes one `session/update` of another session than this one's: a
   * subagent's own session (or one of its agents'). Returns the rows to send
   * (none in history mode, where they go onto the card), or null when the
   * session is not one of this conversation's agents, whose updates the
   * caller then drops.
   *
   * A session announced by `subagent_update` or named by a call's `session`
   * content belongs to that call. One that arrives unannounced is taken as
   * the agent of the newest subagent call still running without one; with no
   * such call it is not this conversation's.
   *
   * Used by the Antigravity runtime (live turns) and this provider's history
   * reader (`session/load` replays), for every update whose session is not
   * the conversation's own.
   */
  pushSubagentUpdate(childSessionId: string, update: unknown): NormalizedMessage[] | null {
    const record = readObjectRecord(update);
    let child = this.childSessions.get(childSessionId);
    if (!child) {
      for (const owner of this.childSessions.values()) {
        const rows = owner.normalizer?.pushSubagentUpdate(childSessionId, update);
        if (rows) {
          return rows;
        }
      }
      const call = this.findCallAwaitingAgent();
      if (!call || !record) {
        return null;
      }
      child = this.trackChildSession(childSessionId);
      this.linkChildSession(child, call.toolCallId);
    }
    if (!record || !child.callId) {
      return [];
    }

    const kind = readOptionalString(record.sessionUpdate);
    if (kind === 'state_update') {
      child.state = readChildSessionState(record) ?? child.state;
      return this.writeSubagentCard(child.callId);
    }
    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'plan') {
      child.reported = true;
    }
    const rows = child.normalizer?.push(update) ?? [];
    if (this.mode === 'history') {
      this.subagentCalls.get(child.callId)?.historyRows.push(...rows);
      return [];
    }
    return rows;
  }

  private trackChildSession(childSessionId: string): ChildSession {
    let child = this.childSessions.get(childSessionId);
    if (!child) {
      child = { sessionId: childSessionId, reported: false };
      this.childSessions.set(childSessionId, child);
    }
    return child;
  }

  /** The newest subagent call that has no agent session yet and has not settled. */
  private findCallAwaitingAgent(): SubagentCall | undefined {
    return [...this.subagentCalls.values()].reverse().find((call) => (
      call.childSessionIds.length === 0 && !isFinishedStatus(this.tools.get(call.toolCallId)?.status)
    ));
  }

  private linkChildSession(child: ChildSession, callId: string): void {
    if (child.callId) {
      return;
    }
    const call = this.subagentCalls.get(callId);
    if (!call) {
      return;
    }
    child.callId = callId;
    call.childSessionIds.push(child.sessionId);
    // A grandchild's rows go onto the same card as its parent agent's.
    const parentToolUseId = this.nested?.parentToolUseId ?? this.toolRowId(callId);
    child.normalizer = new AntigravityUpdateNormalizer({
      mode: this.mode,
      sessionId: this.sessionId,
      idPrefix: `${this.idPrefix}_agent${this.childSessions.size}`,
      nested: { parentToolUseId, childSessionId: child.sessionId },
    });
  }

  /** The `toolId` a call's row is sent under: a subagent's own calls are prefixed with its session. */
  private toolRowId(toolCallId: string): string {
    return this.nested ? `${this.nested.childSessionId}:${toolCallId}` : toolCallId;
  }

  /** Where a subagent call's agent stands, from the call and from what its sessions reported. */
  private readSubagentInfo(callId: string): SubagentInfo {
    const call = this.subagentCalls.get(callId);
    const state = this.tools.get(callId);
    const children = (call?.childSessionIds ?? []).map((id) => this.childSessions.get(id)).filter(Boolean) as ChildSession[];
    const childStates = children.map((child) => child.state).filter(Boolean) as ChildSessionState[];

    let status: SubagentInfo['status'];
    if (state?.status === 'failed') {
      status = 'failed';
    } else if (this.mode === 'live' && childStates.some((child) => child.state === 'running' || child.state === 'requires_action')) {
      // A call can return as soon as it has launched its agent. Only live: a
      // replay never repeats a child's state, so a mirrored `running` in it
      // is stale.
      status = 'running';
    } else if (childStates.some((child) => child.state === 'idle' && child.stopReason === 'error')) {
      status = 'failed';
    } else if (childStates.some((child) => child.state === 'idle' && child.stopReason === 'cancelled')) {
      status = 'stopped';
    } else if (isFinishedStatus(state?.status) || (childStates.length > 0 && childStates.every((child) => child.state === 'idle'))) {
      status = 'completed';
    } else {
      // A replay that ends with the call still open: its run was cut off.
      status = this.mode === 'live' ? 'running' : 'stopped';
    }

    const { toolInput } = state ? mapAntigravityToolCall(state) : { toolInput: {} as AnyRecord };
    const reported = children.some((child) => child.reported);
    return {
      id: children[0]?.sessionId ?? callId,
      ...(state?.name ? { type: state.name } : {}),
      ...(readOptionalString(toolInput.description) ? { description: readOptionalString(toolInput.description) } : {}),
      status,
      ...(status !== 'running' && !reported ? { activityUnavailable: true } : {}),
    };
  }

  /**
   * Brings a subagent call's card up to date: in history, its row's
   * `subagent` and timeline; live, a re-send of its row when what it says
   * changed (the chat updates the row in place).
   */
  private writeSubagentCard(callId: string): NormalizedMessage[] {
    const call = this.subagentCalls.get(callId);
    const state = this.tools.get(callId);
    if (!call || !state) {
      return [];
    }
    const subagent = this.readSubagentInfo(callId);
    if (this.mode === 'history') {
      const row = this.historyToolMessages.get(this.toolRowId(callId));
      if (row) {
        const activity = call.historyRows.map(toSubagentActivity).filter(Boolean) as SubagentActivity[];
        row.subagent = { ...subagent, ...(activity.length > 0 ? { activityCount: activity.length } : {}) };
        row.subagentTools = activity.length > 0
          ? activity.slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES).map(truncateSubagentActivity)
          : undefined;
      }
      return [];
    }
    const card = JSON.stringify(subagent);
    if (call.lastSentCard === card || !this.emittedToolUse.has(this.toolRowId(callId))) {
      return [];
    }
    call.lastSentCard = card;
    const { toolName, toolInput } = mapAntigravityToolCall(state);
    const toolId = this.toolRowId(callId);
    return [this.message({ id: `agy_tool_${toolId}`, kind: 'tool_use', toolName, toolInput, toolId, subagent })];
  }

  /** Records a subagent call and links the sessions its content names. */
  private observeSubagentCall(state: ToolCallState): void {
    let call = this.subagentCalls.get(state.toolCallId);
    if (!call) {
      call = { toolCallId: state.toolCallId, childSessionIds: [], historyRows: [] };
      this.subagentCalls.set(state.toolCallId, call);
      // A session announced before its call appeared waits for the call.
      const waiting = [...this.childSessions.values()].find((child) => !child.callId);
      if (waiting) {
        this.linkChildSession(waiting, state.toolCallId);
      }
    }
    for (const entry of state.content) {
      const sessionId = entry.type === 'session' ? readOptionalString(entry.sessionId) : undefined;
      if (sessionId) {
        this.linkChildSession(this.trackChildSession(sessionId), state.toolCallId);
      }
    }
  }

  /** A parent's `subagent_update`: a child session announced, or its state mirrored. */
  private pushSubagentAnnouncement(update: AnyRecord): NormalizedMessage[] {
    const childSessionId = readOptionalString(update.sessionId);
    if (!childSessionId) {
      return [];
    }
    const child = this.trackChildSession(childSessionId);
    if ('state' in update) {
      child.state = readChildSessionState(update.state) ?? undefined;
    }
    if (!child.callId) {
      const call = this.findCallAwaitingAgent();
      if (call) {
        this.linkChildSession(child, call.toolCallId);
      }
    }
    return child.callId ? this.writeSubagentCard(child.callId) : [];
  }

  /** Normalizes one `session/update` notification's `update` object. */
  push(update: unknown): NormalizedMessage[] {
    const record = readObjectRecord(update);
    const kind = readOptionalString(record?.sessionUpdate);
    if (!record || !kind) {
      return [];
    }

    switch (kind) {
      case 'agent_message_chunk':
        return this.pushChunk('assistant', record.content);
      case 'agent_thought_chunk':
        return this.pushChunk('thought', record.content);
      case 'user_message_chunk':
        return this.mode === 'live' ? [] : this.pushChunk('user', record.content);
      case 'tool_call':
      case 'tool_call_update':
        return this.pushToolCall(record);
      case 'subagent_update':
        return [...this.closeSegment(), ...this.pushSubagentAnnouncement(record)];
      case 'plan':
        return [...this.closeSegment(), ...this.pushPlan(record)];
      case 'usage_update': {
        const used = Number(record.used);
        const size = Number(record.size);
        if (Number.isFinite(used)) {
          this.usage = { used, size: Number.isFinite(size) ? size : 0 };
        }
        return [];
      }
      case 'session_info_update': {
        const title = readOptionalString(record.title);
        if (title) {
          this.title = title;
        }
        return [];
      }
      default:
        // available_commands_update, current_mode_update, config_option_update,
        // background_commands_update: session state, not transcript rows.
        return [];
    }
  }

  /** Ends whatever text or thought is still open (turn end, replay end), and brings the agents' cards up to date. */
  flush(): NormalizedMessage[] {
    const messages = this.closeSegment();
    for (const child of this.childSessions.values()) {
      const rows = child.normalizer?.flush() ?? [];
      if (this.mode === 'history' && child.callId) {
        this.subagentCalls.get(child.callId)?.historyRows.push(...rows);
      } else {
        messages.push(...rows);
      }
    }
    for (const callId of this.subagentCalls.keys()) {
      messages.push(...this.writeSubagentCard(callId));
    }
    return messages;
  }

  private nextId(label: string): string {
    this.counter += 1;
    return `${this.idPrefix}_${label}_${this.counter}`;
  }

  private message(fields: { kind: NormalizedMessage['kind'] } & Record<string, unknown>): NormalizedMessage {
    return createNormalizedMessage({
      ...fields,
      sessionId: this.sessionId,
      provider: PROVIDER,
      ...(this.nested ? { parentToolUseId: this.nested.parentToolUseId } : {}),
    });
  }

  private pushChunk(kind: 'assistant' | 'thought' | 'user', contentValue: unknown): NormalizedMessage[] {
    const content = readObjectRecord(contentValue);
    const messages: NormalizedMessage[] = [];
    if (this.segment && this.segment.kind !== kind) {
      messages.push(...this.closeSegment());
    }
    this.segment ??= { kind, text: '', images: [], files: [] };

    const type = readOptionalString(content?.type);
    if (type === 'text') {
      const text = typeof content?.text === 'string' ? content.text : '';
      this.segment.text += text;
      // A subagent's text is not the chat's reply: it is sent whole, as a row
      // its card can hold, when it ends.
      if (kind === 'assistant' && this.mode === 'live' && text && !this.nested) {
        this.liveTextOpen = true;
        messages.push(this.message({ kind: 'stream_delta', content: text }));
      }
    } else if (kind === 'user' && type === 'image' && typeof content?.data === 'string') {
      const mimeType = readOptionalString(content.mimeType) ?? 'image/png';
      this.segment.images.push({
        path: readUriPath(readOptionalString(content.uri)) ?? 'image',
        mimeType,
        data: `data:${mimeType};base64,${content.data}`,
      });
    } else if (kind === 'user' && (type === 'resource_link' || type === 'resource')) {
      const resource = type === 'resource' ? readObjectRecord(content?.resource) : content;
      const filePath = readUriPath(readOptionalString(resource?.uri));
      if (filePath) {
        this.segment.files.push({
          path: filePath,
          name: readOptionalString(content?.name) ?? filePath.split(/[\\/]/).pop(),
          ...(readOptionalString(resource?.mimeType) ? { mimeType: readOptionalString(resource?.mimeType) } : {}),
        });
      }
    }
    return messages;
  }

  private closeSegment(): NormalizedMessage[] {
    const segment = this.segment;
    this.segment = null;
    const messages: NormalizedMessage[] = [];
    if (this.liveTextOpen) {
      this.liveTextOpen = false;
      messages.push(this.message({ kind: 'stream_end' }));
    }
    if (!segment) {
      return messages;
    }

    if (segment.kind === 'thought' && segment.text.trim()) {
      messages.push(this.message({ id: this.nextId('thinking'), kind: 'thinking', content: segment.text }));
    } else if (segment.kind === 'assistant' && (this.mode === 'history' || this.nested) && segment.text.trim()) {
      messages.push(this.message({ id: this.nextId('text'), kind: 'text', role: 'assistant', content: segment.text }));
    } else if (segment.kind === 'user' && (segment.text.trim() || segment.images.length || segment.files.length)) {
      messages.push(this.message({
        id: this.nextId('user'),
        kind: 'text',
        role: 'user',
        content: segment.text,
        ...(segment.images.length ? { images: segment.images } : {}),
        ...(segment.files.length ? { files: segment.files } : {}),
      }));
    }
    return messages;
  }

  private pushToolCall(update: AnyRecord): NormalizedMessage[] {
    const toolCallId = readOptionalString(update.toolCallId);
    const state = mergeToolCall(toolCallId ? this.tools.get(toolCallId) : undefined, update);
    if (!state) {
      return [];
    }
    this.tools.set(state.toolCallId, state);
    const messages = this.closeSegment();
    const { toolName, toolInput } = mapAntigravityToolCall(state);
    const toolId = this.toolRowId(state.toolCallId);
    const isSubagentCall = toolName === 'Task';
    if (isSubagentCall) {
      this.observeSubagentCall(state);
    }

    if (this.mode === 'history') {
      let toolMessage = this.historyToolMessages.get(toolId);
      if (!toolMessage) {
        toolMessage = this.message({ id: `agy_tool_${toolId}`, kind: 'tool_use', toolName, toolInput, toolId });
        this.historyToolMessages.set(toolId, toolMessage);
        messages.push(toolMessage);
      } else {
        toolMessage.toolName = toolName;
        toolMessage.toolInput = toolInput;
      }
      if (isFinishedStatus(state.status)) {
        toolMessage.toolResult = { content: readToolResultText(state, toolName), isError: isToolFailure(state) };
      }
      if (isSubagentCall) {
        this.writeSubagentCard(state.toolCallId);
      }
      return messages;
    }

    if (!this.emittedToolUse.has(toolId)) {
      this.emittedToolUse.add(toolId);
      const subagent = isSubagentCall ? this.readSubagentInfo(state.toolCallId) : undefined;
      const call = this.subagentCalls.get(state.toolCallId);
      if (call && subagent) {
        call.lastSentCard = JSON.stringify(subagent);
      }
      messages.push(this.message({ id: `agy_tool_${toolId}`, kind: 'tool_use', toolName, toolInput, toolId, ...(subagent ? { subagent } : {}) }));
    } else if (isSubagentCall) {
      messages.push(...this.writeSubagentCard(state.toolCallId));
    }
    if (isFinishedStatus(state.status) && !this.emittedToolResult.has(toolId)) {
      this.emittedToolResult.add(toolId);
      messages.push(this.message({
        id: `agy_tool_${toolId}_result`,
        kind: 'tool_result',
        toolId,
        content: readToolResultText(state, toolName),
        isError: isToolFailure(state),
      }));
    }
    return messages;
  }

  private pushPlan(update: AnyRecord): NormalizedMessage[] {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const todos = entries
      .map((entry: unknown) => readObjectRecord(entry))
      .filter((entry): entry is AnyRecord => Boolean(entry && readOptionalString(entry.content)))
      .map((entry) => ({
        content: String(entry.content),
        status: readOptionalString(entry.status) ?? 'pending',
        ...(readOptionalString(entry.priority) ? { priority: readOptionalString(entry.priority) } : {}),
      }));
    if (todos.length === 0) {
      return [];
    }
    const toolId = this.nextId('plan');
    return [this.message({
      id: toolId,
      kind: 'tool_use',
      toolName: 'TodoWrite',
      toolInput: { todos },
      toolId,
      toolResult: { content: '', isError: false },
    })];
  }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

type CachedHistory = { loadedAt: number; messages: NormalizedMessage[] };

const historyCache = new Map<string, CachedHistory>();
const MAX_CACHED_HISTORIES = 16;
/** Sessions a turn is running for: their history is not reloaded mid-turn. */
const busySessions = new Set<string>();
/**
 * The `session/load` in flight per session. Reads that arrive while one runs
 * (the chat and the sidebar asking together) wait for it instead of starting
 * another agy on the same conversation.
 */
const historyLoadsInFlight = new Map<string, Promise<NormalizedMessage[]>>();
/**
 * Sessions whose history load got no `usage_update` even after waiting:
 * their later loads do not wait again. Bounded like the other per-session
 * maps here.
 */
const sessionsWithoutLoadUsage = new Set<string>();
/** When each session's last history load ended, to recognise its echo in the watcher. */
const historyLoadEndedAt = new Map<string, number>();
/** How long after a load the store's file events are taken as that load's own. */
const HISTORY_LOAD_ECHO_MS = 10_000;

/**
 * Whether a change to a session's store is most likely CloudCLI's own history
 * load: `session/load` opens the conversation's SQLite store, which creates
 * and touches its -shm/-wal files. Treating that as a change dropped the
 * cached history and started another agy for a listing, and clients that
 * refetched on it started yet another load. Used by the Antigravity session
 * synchronizer.
 */
export function isAntigravityHistoryLoadEcho(providerSessionId: string): boolean {
  if (historyLoadsInFlight.has(providerSessionId)) {
    return true;
  }
  const endedAt = historyLoadEndedAt.get(providerSessionId);
  return endedAt !== undefined && Date.now() - endedAt < HISTORY_LOAD_ECHO_MS;
}

/**
 * Drops a session's cached history, or all of them. Used by the Antigravity
 * runtime when a turn ends and by the session synchronizer when agy's
 * conversation store changes.
 */
export function invalidateAntigravityHistory(providerSessionId?: string): void {
  if (providerSessionId) {
    historyCache.delete(providerSessionId);
  } else {
    historyCache.clear();
  }
}

/**
 * Marks a session as having a turn running (or not). Used by the Antigravity
 * runtime: reloading a conversation from a second agy process while the
 * first is writing it would race the turn, so the cached copy is served, or
 * an empty page when nothing is cached (the turn reaches the chat live).
 */
export function setAntigravitySessionBusy(providerSessionId: string, busy: boolean): void {
  if (busy) {
    busySessions.add(providerSessionId);
  } else {
    busySessions.delete(providerSessionId);
  }
}

/**
 * Replays a session's history through `session/load` (agy sends the whole
 * conversation as `session/update` notifications before answering) in a
 * short-lived agy process. agy's replay carries no timestamps; each row keeps
 * the time it was first given (see antigravity-history-times.store).
 */
async function loadHistory(providerSessionId: string, cwd: string): Promise<NormalizedMessage[]> {
  const normalizer = new AntigravityUpdateNormalizer({
    mode: 'history',
    sessionId: providerSessionId,
    idPrefix: `agy_${providerSessionId}`,
  });
  const messages: NormalizedMessage[] = [];
  // The context agy reports here is the conversation as of now; a turn that
  // reports after this point is newer (see antigravityUsageStore.recordContext).
  const readingStartedAt = Date.now();
  let markUsageReported!: () => void;
  const usageReported = new Promise<void>((resolve) => {
    markUsageReported = resolve;
  });
  await withAntigravityAcp({ cwd }, async (connection) => {
    connection.onNotification((method, params) => {
      const record = readObjectRecord(params);
      if (method !== 'session/update') {
        return;
      }
      const updateSessionId = readOptionalString(record?.sessionId);
      if (updateSessionId !== providerSessionId) {
        // A subagent's own session goes onto its card, which is a row of
        // this history already; anything else is not this conversation's.
        if (updateSessionId) {
          normalizer.pushSubagentUpdate(updateSessionId, record?.update);
        }
        return;
      }
      messages.push(...normalizer.push(record?.update));
      if (normalizer.usage) {
        markUsageReported();
      }
    });
    await connection.request('session/load', { sessionId: providerSessionId, cwd, mcpServers: [] }, {
      timeoutMs: HISTORY_LOAD_TIMEOUT_MS,
    });
    // Only worth the wait when nothing at all is known of the session's
    // context: otherwise the ring already has a value to show.
    if (
      !normalizer.usage
      && (antigravityUsageStore.read(providerSessionId)?.used ?? null) === null
      && !sessionsWithoutLoadUsage.has(providerSessionId)
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        usageReported,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, USAGE_AFTER_LOAD_WAIT_MS); }),
      ]);
      clearTimeout(timer);
      if (!normalizer.usage) {
        sessionsWithoutLoadUsage.add(providerSessionId);
        while (sessionsWithoutLoadUsage.size > MAX_CACHED_HISTORIES * 4) {
          const oldest = sessionsWithoutLoadUsage.values().next().value;
          if (oldest === undefined) {
            break;
          }
          sessionsWithoutLoadUsage.delete(oldest);
        }
      }
    }
    // Closed so agy stops its backend for this session right away.
    await connection.request('session/close', { sessionId: providerSessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
  });
  messages.push(...normalizer.flush());
  if (normalizer.usage) {
    antigravityUsageStore.recordContext(providerSessionId, normalizer.usage.used, normalizer.usage.size, { readingStartedAt });
  }

  stampAntigravityHistory(providerSessionId, messages, {
    updatedAt: sessionsDb.getSessionByProviderSessionId(providerSessionId)?.updated_at ?? null,
  });
  return messages;
}

/** Loads a session's history and caches it, or joins the load already in flight for the session. */
function loadHistoryOnce(providerSessionId: string, cwd: string): Promise<NormalizedMessage[]> {
  const inFlight = historyLoadsInFlight.get(providerSessionId);
  if (inFlight) {
    return inFlight;
  }
  const load = loadHistory(providerSessionId, cwd)
    .then((messages) => {
      historyCache.delete(providerSessionId);
      historyCache.set(providerSessionId, { loadedAt: Date.now(), messages });
      while (historyCache.size > MAX_CACHED_HISTORIES) {
        const oldest = historyCache.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        historyCache.delete(oldest);
      }
      return messages;
    })
    .finally(() => {
      historyLoadsInFlight.delete(providerSessionId);
      historyLoadEndedAt.delete(providerSessionId);
      historyLoadEndedAt.set(providerSessionId, Date.now());
      while (historyLoadEndedAt.size > MAX_CACHED_HISTORIES * 4) {
        const oldest = historyLoadEndedAt.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        historyLoadEndedAt.delete(oldest);
      }
    });
  historyLoadsInFlight.set(providerSessionId, load);
  return load;
}

export class AntigravitySessionsProvider implements IProviderSessions {
  /**
   * Stateless mapping of one `session/update` (or its `update` object), for
   * callers that hold no normalizer. Live turns use `AntigravityUpdateNormalizer`
   * directly, which joins chunks and pairs tool results.
   */
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const record = readObjectRecord(raw);
    const update = readObjectRecord(record?.update) ?? record;
    const normalizer = new AntigravityUpdateNormalizer({
      mode: 'live',
      sessionId: sessionId ?? readOptionalString(record?.sessionId) ?? '',
      idPrefix: `agy_${Date.now().toString(36)}`,
    });
    return [...normalizer.push(update), ...normalizer.flush()];
  }

  /**
   * Reads history by replaying the conversation through agy (`session/load`),
   * cached for a minute and dropped when a turn ends. Returns an empty page
   * when agy is not installed or not signed in.
   */
  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;
    const empty: FetchHistoryResult = { messages: [], total: 0, hasMore: false, offset, limit };
    if (!resolveAntigravityCli()) {
      return empty;
    }

    let cached = historyCache.get(providerSessionId);
    const busy = busySessions.has(providerSessionId);
    const fresh = cached && (busy || Date.now() - cached.loadedAt < HISTORY_CACHE_TTL_MS);
    if (!fresh && busy) {
      // A turn is running and nothing is cached: a second agy loading the
      // conversation now would race the one writing it. Its rows reach the
      // chat live, and the history is read once the turn has ended.
      return empty;
    }
    if (!fresh) {
      try {
        const messages = await loadHistoryOnce(providerSessionId, options.projectPath || os.homedir());
        cached = { loadedAt: Date.now(), messages };
      } catch (error) {
        if (!isAntigravityAuthRequiredError(error)) {
          console.warn(`[Antigravity] Could not load the history of ${providerSessionId}:`, errorMessage(error));
        }
        if (!cached) {
          return empty;
        }
      }
    }

    const all = (cached?.messages ?? []).map((message) => ({ ...message, sessionId }));
    const { page, hasMore } = sliceTailPage(all, limit, Math.max(0, offset));
    // The same budget the runtime sends live and the token-usage endpoint
    // answers, so opening a session and a running turn agree.
    const tokenUsage = antigravityUsageStore.readBudget(providerSessionId);
    return {
      messages: page,
      total: all.length,
      hasMore,
      offset,
      limit,
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  }
}
