/**
 * OpenAI Codex runtime
 * ====================
 *
 * Runs Codex chat turns over the CLI's `codex app-server` JSON-RPC protocol,
 * the one Codex's own IDE clients use. One app-server process per turn (see
 * `codexAppServer.connect`): the thread is started (`thread/start`) or resumed
 * (`thread/resume`), the turn is started (`turn/start`), and the run lasts
 * until the server reports `turn/completed`.
 *
 * It used to run through `@openai/codex-sdk`, a wrapper around `codex exec`.
 * `exec` cannot ask anyone anything, so Default mode could not prompt for
 * approvals, a running turn could not be steered, and context could not be
 * compacted on demand. The app-server can do all three:
 *
 * - Approval requests (`item/commandExecution/requestApproval`,
 *   `item/fileChange/requestApproval`, `item/permissions/requestApproval`)
 *   and the agent's questions (`item/tool/requestUserInput`) reach the chat's
 *   permission banner as `permission_request` frames, the same flow the
 *   OpenCode and Antigravity runtimes use. The chat's answer comes back
 *   through `codexRuntime.permissions.resolve`.
 * - Codex offers its question tool (`request_user_input`) only in plan mode
 *   unless its `default_mode_request_user_input` feature is on. Every thread
 *   is started and resumed with that feature on, and with a short developer
 *   instruction about the tool (`buildCodexDeveloperInstructions`), so Codex
 *   can ask the user in every permission mode, as Claude can.
 * - `codexRuntime.steer` sends a message into the running turn (`turn/steer`).
 * - A message that is exactly `/compact` compacts the thread's context
 *   (`thread/compact/start`) instead of starting a turn.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Run one streamed turn
 * - codexRuntime.abort(sessionId) - Interrupt a running turn
 * - codexRuntime.steer(sessionId, command, options) - Add input to a running turn
 * - codexRuntime.permissions - Answer or list the prompts a turn is waiting on
 */

import crypto from 'node:crypto';

import {
  appendFilesInputTag,
  buildCodexContextUsage,
  buildCodexInputItems,
  normalizeImageDescriptors,
  createCompleteMessage,
  createNormalizedMessage,
  createStreamDeltaRelay,
} from '@/shared/index.js';
import { describeAgentQuestionGuidance } from '@/modules/agent-questions/index.js';
import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';
// Not re-exported through the `@/shared/index.js` barrel yet (same seam the
// Claude side-question provider already uses), so imported directly.
import type {
  ProviderPermissionDecision,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import { normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import { applySkipPermissionsSetting, readObjectRecord, readOptionalString, readQuestionAnswers } from '@/shared/utils.js';
import { CodexLiveSubagents } from '@/modules/providers/list/codex/codex-live-subagents.js';

import { codexAppServer } from './codex-app-server.client.js';

const PROVIDER = 'codex';

const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

// Codex rejects a turn without non-whitespace text even when images are
// attached, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/** A message that is exactly this compacts the thread instead of starting a turn, as Codex's own `/compact` does. */
const CODEX_COMPACT_COMMAND = '/compact';

const readTimeoutFromEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

/**
 * Unanswered approval requests are declined after this long (0 waits), the
 * same default the Claude and OpenCode runtimes use, so a run nobody watches
 * does not hold its CLI forever. A declined request does not end the turn:
 * Codex tells the model the action was declined and carries on.
 */
const TOOL_APPROVAL_TIMEOUT_MS = readTimeoutFromEnv('CODEX_TOOL_APPROVAL_TIMEOUT_MS', 55_000);

/**
 * Unanswered questions (`request_user_input`) are dismissed after this long.
 * By default (0) they wait until answered, skipped, or the turn is stopped,
 * as Claude's AskUserQuestion does: a question usually needs thought, and the
 * user may only see it later through a notification.
 */
const QUESTION_TIMEOUT_MS = readTimeoutFromEnv('CODEX_QUESTION_TIMEOUT_MS', 0);

/**
 * Codex's feature flag that offers `request_user_input` outside plan mode.
 * Under development in Codex 0.177.4 (`codex features list`), where the tool
 * otherwise answers "request_user_input is unavailable in Default mode".
 * Sent as a dotted config override, which Codex merges into the user's own
 * `[features]`; a Codex that does not know it only logs a warning.
 */
const CODEX_QUESTION_FEATURE_OVERRIDE = { 'features.default_mode_request_user_input': true } as const;

/** What Codex is told about its question tool, after any developer instructions of the user's own. */
const CODEX_QUESTION_INSTRUCTIONS = describeAgentQuestionGuidance('request_user_input');

/**
 * The thread's developer instructions: the user's own (`developer_instructions`
 * in their Codex config, which `thread/start`'s field would otherwise replace),
 * then the question tool's guidance.
 *
 * Exported for tests.
 */
export function buildCodexDeveloperInstructions(userInstructions: string | null): string {
  const own = userInstructions?.trim();
  return own ? `${own}\n\n${CODEX_QUESTION_INSTRUCTIONS}` : CODEX_QUESTION_INSTRUCTIONS;
}

/** How long an abort waits for Codex to report the interrupted turn before the CLI is killed. */
const INTERRUPT_GRACE_MS = 3_000;

/** At most this often an in-flight command's growing output is sent to the chat. */
const COMMAND_OUTPUT_THROTTLE_MS = 250;

/**
 * How much of an in-flight command's output is kept and sent: its newest
 * characters, the same 40 000 the history caps a tool result at
 * (`MAX_TOOL_RESULT_CONTENT` in shared/message-unification.ts). Every
 * throttled update re-sends the output so far, so without a cap a chatty
 * command cost the chat (and the run's replay buffer) quadratically more as it
 * ran. The finished command's own `aggregatedOutput` is sent as Codex reports it.
 */
const LIVE_COMMAND_OUTPUT_LIMIT = 40_000;

/** What is kept of one running command's streamed output. */
type StreamedCommandOutput = { tail: string; trimmedCharacters: number };

/** Appends a delta to a running command's output, keeping only its newest `LIVE_COMMAND_OUTPUT_LIMIT` characters. */
function appendStreamedOutput(previous: StreamedCommandOutput | undefined, delta: string): StreamedCommandOutput {
  const combined = (previous?.tail ?? '') + delta;
  const overflow = Math.max(0, combined.length - LIVE_COMMAND_OUTPUT_LIMIT);
  return {
    tail: overflow > 0 ? combined.slice(overflow) : combined,
    trimmedCharacters: (previous?.trimmedCharacters ?? 0) + overflow,
  };
}

/**
 * The streamed output as the chat shows it: the kept tail, after a line that
 * says how much came before it (worded like the history's "… N more
 * characters" marker, at the top since the tail is what is kept).
 */
function renderStreamedOutput(output: StreamedCommandOutput | undefined): string | undefined {
  if (!output) {
    return undefined;
  }
  return output.trimmedCharacters > 0
    ? `… ${output.trimmedCharacters} earlier characters trimmed\n${output.tail}`
    : output.tail;
}

const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Upper bound on how many chats keep their "Always allow" approvals in memory. */
const MAX_REMEMBERED_APPROVAL_SESSIONS = 500;

/** How a call into the turn's app-server connection is made. */
type AppServerCall = (method: string, params: unknown) => Promise<unknown>;

type ActiveCodexSession = {
  status: 'running' | 'aborted' | 'completed';
  /** Kills the turn's app-server; set once the run starts. */
  abortController: AbortController;
  startedAt: string;
  /** Set once `thread/start` or `thread/resume` has answered. */
  threadId: string | null;
  /** Set once `turn/start` (or the compaction's `turn/started`) has named the turn. */
  turnId: string | null;
  /** True once `turn/completed` arrived; a steer then has no turn to join. */
  turnEnded: boolean;
  cwd: string;
  call: AppServerCall | null;
  /** The turn's app-server process id, once it runs. */
  processId?: number | null;
  /** Asks Codex to stop the turn and waits (briefly) for it to report so. */
  interrupt: (() => Promise<void>) | null;
  /** Sends a frame on the run's stream (the steer echo). */
  send: (message: unknown) => void;
  /** The session id the run's frames carry (the writer maps it to the app session). */
  chatSessionId: () => string | null;
  /** Withdraws every prompt this turn still has open in the chat. */
  cancelPrompts: (reason: string) => void;
  /** Settles once a requested stop has finished (turn interrupted, CLI stopped). */
  abortFinished: Promise<void> | null;
};

/** An approval or question the turn is waiting on the chat to answer. */
type PendingCodexPrompt = {
  requestId: string;
  /** Session the chat knows the prompt by: the app session id when there is one. */
  sessionId: string | null;
  /** The app-server's own id for the request, named again by `serverRequest/resolved`. */
  serverRequestId: number | string;
  toolName: string;
  input: unknown;
  context: AnyRecord;
  receivedAt: Date;
  timer: ReturnType<typeof setTimeout> | undefined;
  answer(decision: ProviderPermissionDecision): void;
  /** Drops the prompt from the chat; `reason` marks a withdrawal (timeout, stop). */
  settle(reason?: string): void;
};

/** What "Always allow" approved in one chat, remembered across its turns (in memory only). */
type RememberedCodexApprovals = {
  /** Commands allowed to run as they are, without network access. */
  commands: Set<string>;
  filePaths: Set<string>;
  /**
   * Hosts allowed for network access. Kept apart from `commands`: a command
   * allowed to run is not thereby allowed to reach a host, so a network
   * request is matched only against the hosts allowed before.
   */
  networkHosts: Set<string>;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();
const pendingPrompts = new Map<string, PendingCodexPrompt>();
// Codex's own "approve for this session" lives in the app-server's memory,
// and a turn's app-server stops with the turn. What the user allowed always is
// kept here per chat instead (never persisted), so a later turn in the same
// chat is not asked again. A command Codex offers an exec-policy rule for is
// remembered by Codex itself (its rules file), not here.
const rememberedApprovals = new Map<string, RememberedCodexApprovals>();

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

/** The Codex settings one CloudCLI permission mode runs a turn with. */
type CodexTurnPolicy = {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  /** Who answers approval requests: the chat (`user`) or Codex's own reviewer agent (`auto_review`). */
  approvalsReviewer: 'user' | 'auto_review';
  /** Codex's plan collaboration mode, or null for its default mode. */
  collaborationMode: 'plan' | null;
};

/**
 * Maps a CloudCLI permission mode onto Codex's sandbox, approval policy,
 * approvals reviewer and collaboration mode:
 *
 * | mode              | sandbox            | approvals    | reviewer    | collaboration |
 * |-------------------|--------------------|--------------|-------------|---------------|
 * | default           | workspace-write    | `untrusted`  | user        | default       |
 * | acceptEdits       | workspace-write    | `on-request` | user        | default       |
 * | auto              | workspace-write    | `on-request` | auto_review | default       |
 * | plan              | read-only          | `on-request` | user        | plan          |
 * | bypassPermissions | danger-full-access | `never`      | user        | default       |
 *
 * - default: Codex runs only known-safe read-only commands by itself and asks
 *   the chat for every other command and for file edits (Codex's
 *   `untrusted`), the closest match to Claude's Default mode.
 * - acceptEdits: Codex's own default ("Agent") preset — edits and commands
 *   inside the workspace sandbox go ahead; the chat is asked only when Codex
 *   wants to leave the sandbox (network, writes outside the project).
 * - auto: as acceptEdits, but those requests are decided by Codex's
 *   auto-review agent instead of the chat, like Claude's auto-mode
 *   classifier.
 * - plan: Codex's plan mode in a read-only sandbox; it may ask questions.
 * - bypassPermissions: no sandbox, never asks.
 *
 * The reviewer is always sent: eligible ChatGPT accounts default to
 * `auto_review`, which would answer the chat's requests without asking.
 * Unknown modes run as default.
 *
 * Exported for tests.
 */
export function mapPermissionModeToCodexPolicy(permissionMode: unknown): CodexTurnPolicy {
  switch (permissionMode) {
    case 'acceptEdits':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', collaborationMode: null };
    case 'auto':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', collaborationMode: null };
    case 'plan':
      return { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user', collaborationMode: 'plan' };
    case 'bypassPermissions':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user', collaborationMode: null };
    case 'default':
    default:
      return { sandbox: 'workspace-write', approvalPolicy: 'untrusted', approvalsReviewer: 'user', collaborationMode: null };
  }
}

// ---------------------------------------------------------------------------
// Input and event translation
// ---------------------------------------------------------------------------

/**
 * Builds a turn's `UserInput` items: the prompt (with the `<files>` tag for
 * attached files) and each image as a `localImage`, read by Codex from the
 * asset's path. Images outside the allowed roots are dropped by
 * `buildCodexInputItems`.
 */
function buildTurnInput(command: string, images: unknown, files: unknown, cwd: string): AnyRecord[] {
  const promptWithFiles = appendFilesInputTag(command, files);
  const normalizedImages = normalizeImageDescriptors(images);
  const prompt = !promptWithFiles.trim() && normalizedImages.length > 0 ? CODEX_IMAGE_ONLY_PROMPT : promptWithFiles;
  return buildCodexInputItems(prompt, normalizedImages, cwd).map((item) => (
    item.type === 'local_image'
      ? { type: 'localImage', path: item.path }
      : { type: 'text', text: item.text, text_elements: [] }
  ));
}

/**
 * The script inside the login-shell wrapper Codex reports a command in
 * (`/bin/bash -lc 'npm test'` is `npm test`), which is what the history
 * reader shows for the same command. Anything else is returned as it is.
 *
 * Exported for tests.
 */
export function unwrapCodexShellCommand(command: unknown): string {
  const text = typeof command === 'string' ? command : '';
  const match = /^(?:\S*\/)?(?:bash|zsh|sh) -l?c '((?:[^']|'\\'')*)'$/s.exec(text);
  return match ? match[1].replaceAll("'\\''", "'") : text;
}

const COMMAND_STATUS: Record<string, string> = {
  inProgress: 'in_progress',
  completed: 'completed',
  failed: 'failed',
  declined: 'failed',
};

const readCommandStatus = (status: unknown): string => COMMAND_STATUS[String(status)] ?? 'completed';

/** The tags Codex wraps parts of an agent message in that the chat never shows as text. */
const CODEX_PLAN_OPENING_TAG = '<proposed_plan>';
const CODEX_CITATION_OPENING_TAG = '<oai-mem-citation';

/**
 * How much of an agent message still being written may be shown as it streams.
 *
 * The finished message is not always its raw text: one that opens with
 * `<proposed_plan>` becomes a plan card, and a trailing `<oai-mem-citation>`
 * block is lifted out as a footnote. So a message that may still turn out to
 * be a plan streams nothing, and the text stops short of a citation block, or
 * of a last few characters that may be the start of one.
 *
 * Exported for tests.
 */
export function readStreamableCodexReply(text: string): string {
  const opening = text.trimStart().slice(0, CODEX_PLAN_OPENING_TAG.length).toLowerCase();
  if (opening && CODEX_PLAN_OPENING_TAG.startsWith(opening)) {
    return '';
  }
  const lower = text.toLowerCase();
  const citationAt = lower.indexOf(CODEX_CITATION_OPENING_TAG);
  if (citationAt >= 0) {
    return text.slice(0, citationAt);
  }
  const lastTagAt = lower.lastIndexOf('<');
  if (lastTagAt >= 0 && CODEX_CITATION_OPENING_TAG.startsWith(lower.slice(lastTagAt))) {
    return text.slice(0, lastTagAt);
  }
  return text;
}

/**
 * Translates one app-server `ThreadItem` into the live event shape the Codex
 * sessions provider normalizes (`{ type: 'item', itemType, itemId, … }`, the
 * shape the SDK runtime produced), so the chat renders it exactly as before.
 * `streamedOutput` stands in for a command's `aggregatedOutput` while the
 * command runs. null for items the chat does not show (the user's own message,
 * hook prompts, raw function outputs).
 *
 * Exported for tests.
 */
export function transformCodexThreadItem(item: AnyRecord, streamedOutput?: string): AnyRecord | null {
  const itemId = readOptionalString(item.id);
  switch (item.type) {
    case 'agentMessage':
      return { type: 'item', itemType: 'agent_message', itemId, message: { role: 'assistant', content: String(item.text ?? '') } };
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.filter((part: unknown) => typeof part === 'string') : [];
      const content = Array.isArray(item.content) ? item.content.filter((part: unknown) => typeof part === 'string') : [];
      const text = (summary.length > 0 ? summary : content).join('\n\n');
      return text.trim()
        ? { type: 'item', itemType: 'reasoning', itemId, message: { role: 'assistant', content: text, isReasoning: true } }
        : null;
    }
    case 'commandExecution': {
      const status = readCommandStatus(item.status);
      const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : (streamedOutput ?? '');
      return {
        type: 'item',
        itemType: 'command_execution',
        itemId,
        command: unwrapCodexShellCommand(item.command),
        output: item.status === 'declined' && !output ? 'The command was declined.' : output,
        exitCode: typeof item.exitCode === 'number' ? item.exitCode : undefined,
        status,
      };
    }
    case 'fileChange':
      return {
        type: 'item',
        itemType: 'file_change',
        itemId,
        changes: (Array.isArray(item.changes) ? item.changes : []).map((change: AnyRecord) => ({
          path: change?.path,
          kind: readOptionalString(change?.kind?.type) ?? 'update',
          diff: typeof change?.diff === 'string' ? change.diff : undefined,
        })),
        status: readCommandStatus(item.status),
      };
    case 'mcpToolCall':
      return {
        type: 'item',
        itemType: 'mcp_tool_call',
        itemId,
        server: item.server,
        tool: item.tool,
        arguments: item.arguments,
        result: item.result ?? undefined,
        error: item.error ?? undefined,
        status: readCommandStatus(item.status),
      };
    case 'webSearch': {
      const action = readObjectRecord(item.action);
      const query = readOptionalString(item.query)
        ?? readOptionalString(action?.query)
        ?? (Array.isArray(action?.queries) ? action.queries.join(' | ') : undefined)
        ?? readOptionalString(action?.url)
        ?? '';
      return { type: 'item', itemType: 'web_search', itemId, query };
    }
    case 'plan':
      return { type: 'item', itemType: 'plan', itemId, text: String(item.text ?? '') };
    case 'contextCompaction':
      return { type: 'item', itemType: 'context_compaction', itemId };
    case 'userMessage':
    case 'hookPrompt':
    case 'functionCallOutput':
      return null;
    default:
      return { type: 'item', itemType: item.type, itemId, item };
  }
}

/**
 * The live plan (`turn/plan/updated`) as the `todo_list` item the chat
 * renders as a TodoWrite card. One stable id per turn, so each update
 * replaces the card instead of adding one.
 *
 * Exported for tests.
 */
export function transformCodexPlanUpdate(turnId: string, plan: unknown): AnyRecord {
  const PLAN_STATUS: Record<string, string> = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' };
  return {
    type: 'item',
    itemType: 'todo_list',
    itemId: `${turnId}-plan`,
    items: (Array.isArray(plan) ? plan : []).map((step: AnyRecord) => ({
      text: String(step?.step ?? ''),
      completed: step?.status === 'completed',
      status: PLAN_STATUS[String(step?.status)] ?? 'pending',
    })),
  };
}

/**
 * The `developer_instructions` of the user's own Codex config as it applies
 * in `cwd` (`config/read`, project layers included), or null when there are
 * none or the read fails (an older or newer Codex, a broken config): the
 * turn then still runs, with only CloudCLI's instructions.
 */
async function readCodexDeveloperInstructions(call: AppServerCall, cwd: string): Promise<string | null> {
  try {
    const result = readObjectRecord(await call('config/read', { cwd, includeLayers: false }));
    return readOptionalString(readObjectRecord(result?.config)?.developer_instructions) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// "Always allow" memory
// ---------------------------------------------------------------------------

function readRememberedApprovals(chatKey: string): RememberedCodexApprovals {
  let approvals = rememberedApprovals.get(chatKey);
  if (approvals) {
    // Most recently used last, so the oldest chat is the one forgotten.
    rememberedApprovals.delete(chatKey);
  } else {
    approvals = { commands: new Set(), filePaths: new Set(), networkHosts: new Set() };
  }
  rememberedApprovals.set(chatKey, approvals);
  while (rememberedApprovals.size > MAX_REMEMBERED_APPROVAL_SESSIONS) {
    const oldest = rememberedApprovals.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    rememberedApprovals.delete(oldest);
  }
  return approvals;
}

// ---------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------

/**
 * Runs one Codex turn for a chat message.
 * @param command - The prompt to send
 * @param options - cwd, sessionId, model, effort, permissionMode, images, files
 * @param ws - The run's writer
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    toolsSettings,
  } = options;
  // Settings -> Agents -> Codex -> "Skip permission prompts" runs every turn
  // but a plan-mode one with Codex's bypass policy, as Claude Code's switch does.
  const permissionMode = applySkipPermissionsSetting(options.permissionMode ?? 'default', toolsSettings);

  // Callers pass the stable app session id; the thread is resumed by the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);

  // Resolved inside the run's try below, so a lookup that fails is shown as
  // the run's error rather than ending it without a word.
  let resolvedModel: string | undefined;
  let resolvedEffort: string | undefined;

  const workingDirectory = cwd || projectPath || process.cwd();
  const policy = mapPermissionModeToCodexPolicy(permissionMode);
  const isCompaction = command.trim() === CODEX_COMPACT_COMMAND
    && normalizeImageDescriptors(images).length === 0
    && normalizeAttachmentDescriptors(files).length === 0;

  // Provider-native thread id (starts as the resume id, or is learned from
  // `thread/start` for brand-new sessions).
  let capturedSessionId: string | null = providerSessionId;
  let terminalFailure: { message: string } | null = null;
  // A failure already shown in the chat (a failed turn) is not repeated when
  // the run then also throws.
  let errorSurfaced = false;
  const abortController = new AbortController();
  // Session-map key: the app session id when the caller supplied one, else
  // the provider-native thread id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;
  const chatSessionId = () => capturedSessionId || sessionId || null;
  const send = (message: unknown) => sendMessage(ws, message);
  // A notification that cannot be delivered must not fail the request it
  // announces: the prompt is already in the chat.
  const notify = (event: AnyRecord) => {
    try {
      notifyUserIfEnabled({ userId: ws?.userId || null, event: notificationEvent(event) });
    } catch (error) {
      console.warn('[Codex] Could not send the notification:', error instanceof Error ? error.message : error);
    }
  };
  const notifyCodexRunAborted = () => {
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: PROVIDER,
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
  };

  /** Prompts this turn raised, settled as cancelled when the turn ends. */
  const turnPromptIds = new Set<string>();

  const session: ActiveCodexSession = {
    status: 'running',
    abortController,
    startedAt: new Date().toISOString(),
    threadId: null,
    turnId: null,
    turnEnded: false,
    cwd: workingDirectory,
    call: null,
    interrupt: null,
    send,
    chatSessionId,
    cancelPrompts: (reason) => {
      for (const requestId of [...turnPromptIds]) {
        pendingPrompts.get(requestId)?.settle(reason);
      }
    },
    abortFinished: null,
  };
  /**
   * A stopped run settles only after its stop has finished: the chat
   * gateway reports a stopped turn once `abort` returns, and a run that
   * settled first would get the gateway's failed `complete` instead.
   */
  const waitForAbortToFinish = async () => {
    await session.abortFinished;
    await nextMacrotask();
  };
  const registerSession = () => {
    const key = sessionKey();
    if (key) {
      activeCodexSessions.set(key, session);
    }
  };
  registerSession();
  const approvalsKey = () => sessionId || capturedSessionId || 'codex';

  /**
   * Shows a request in the chat and resolves with the chat's answer, or null
   * when it times out or the turn ends first.
   */
  const askChat = (prompt: {
    serverRequestId: number | string;
    toolName: string;
    input: unknown;
    context: AnyRecord;
    timeoutMs: number;
    notification: AnyRecord;
  }): Promise<ProviderPermissionDecision | null> => new Promise((resolve) => {
    const requestId = `codex-${crypto.randomUUID()}`;
    const pending: PendingCodexPrompt = {
      requestId,
      // Keyed by the app session id so `chat.subscribe` can find it after a refresh.
      sessionId: sessionKey(),
      serverRequestId: prompt.serverRequestId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      receivedAt: new Date(),
      timer: undefined,
      answer: (decision) => {
        if (pendingPrompts.get(requestId) !== pending) {
          return;
        }
        // Announced on the run stream so the replay buffer and every other
        // tab watching the run drop the prompt as well.
        pending.settle();
        resolve(decision);
      },
      settle: (reason) => {
        if (pendingPrompts.get(requestId) !== pending) {
          return;
        }
        clearTimeout(pending.timer);
        pendingPrompts.delete(requestId);
        turnPromptIds.delete(requestId);
        send(createNormalizedMessage({
          kind: reason ? 'permission_cancelled' : 'permission_resolved',
          requestId,
          ...(reason ? { reason } : {}),
          sessionId: chatSessionId(),
          provider: PROVIDER,
        }));
        if (reason) {
          resolve(null);
        }
      },
    };

    pendingPrompts.set(requestId, pending);
    turnPromptIds.add(requestId);
    if (prompt.timeoutMs > 0) {
      pending.timer = setTimeout(() => pending.settle('timeout'), prompt.timeoutMs);
    }

    send(createNormalizedMessage({
      kind: 'permission_request',
      requestId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      sessionId: chatSessionId(),
      provider: PROVIDER,
    }));
    notify({
      provider: PROVIDER,
      sessionId: chatSessionId(),
      kind: 'action_required',
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `codex:prompt:${chatSessionId()}:${requestId}`,
      ...prompt.notification,
    });
  });

  /** The latest copy of each item this turn reported, for approval requests that name only its id. */
  const itemsById = new Map<string, AnyRecord>();

  const askCommandApproval = async (params: AnyRecord, serverRequestId: number | string): Promise<unknown> => {
    const commandText = unwrapCodexShellCommand(readOptionalString(params.command)
      ?? readOptionalString(itemsById.get(String(params.itemId))?.command)
      ?? '');
    // Read first: a request carrying it asks for network access (a host the
    // command wants to reach), which a remembered approval of the command
    // itself does not cover. It is matched against remembered hosts only.
    const network = readObjectRecord(params.networkApprovalContext);
    const networkHost = network ? readOptionalString(network.host) ?? '' : '';
    const remembered = readRememberedApprovals(approvalsKey());
    const alreadyAllowed = network
      ? Boolean(networkHost) && remembered.networkHosts.has(networkHost)
      : Boolean(commandText) && remembered.commands.has(commandText);
    if (alreadyAllowed) {
      return 'accept';
    }

    const amendment = Array.isArray(params.proposedExecpolicyAmendment)
      ? params.proposedExecpolicyAmendment.filter((part: unknown): part is string => typeof part === 'string')
      : [];
    const patterns = network ? [networkHost] : [commandText];
    // "Always allow" is Codex's own exec-policy rule when it offers one (the
    // command prefix, saved to its rules file); otherwise this exact command,
    // for the rest of this chat.
    const always = !network && amendment.length > 0 ? [`${amendment.join(' ')} …`] : patterns;
    const decision = await askChat({
      serverRequestId,
      toolName: network ? 'Network' : 'Bash',
      input: {
        command: commandText,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.reason ? { description: params.reason } : {}),
        ...(network ? { host: network.host, protocol: network.protocol } : {}),
      },
      context: { patterns, always },
      timeoutMs: TOOL_APPROVAL_TIMEOUT_MS,
      notification: { code: 'permission.required', meta: { toolName: network ? 'Network' : 'Bash', sessionName: sessionSummary } },
    });
    if (!decision?.allow) {
      return session.status === 'aborted' ? 'cancel' : 'decline';
    }
    if (!decision.rememberEntry) {
      return 'accept';
    }
    if (!network && amendment.length > 0) {
      return { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } };
    }
    if (network) {
      if (networkHost) {
        remembered.networkHosts.add(networkHost);
      }
    } else if (commandText) {
      remembered.commands.add(commandText);
    }
    return 'acceptForSession';
  };

  const askFileChangeApproval = async (params: AnyRecord, serverRequestId: number | string): Promise<unknown> => {
    const item = itemsById.get(String(params.itemId));
    const changes = (Array.isArray(item?.changes) ? item.changes : []) as AnyRecord[];
    const paths = changes.map((change) => String(change?.path ?? '')).filter(Boolean);
    const remembered = readRememberedApprovals(approvalsKey());
    if (paths.length > 0 && paths.every((filePath) => remembered.filePaths.has(filePath))) {
      return 'accept';
    }

    const toolName = changes.length > 0 && changes.every((change) => change?.kind?.type === 'add') ? 'Write' : 'Edit';
    const patterns = paths.length > 0 ? paths : [String(params.grantRoot ?? 'file changes')];
    const decision = await askChat({
      serverRequestId,
      toolName,
      input: {
        ...(paths.length === 1 ? { file_path: paths[0] } : {}),
        changes: changes.map((change) => ({ path: change?.path, kind: change?.kind?.type, diff: change?.diff })),
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.grantRoot ? { grantRoot: params.grantRoot } : {}),
      },
      context: { patterns, always: patterns },
      timeoutMs: TOOL_APPROVAL_TIMEOUT_MS,
      notification: { code: 'permission.required', meta: { toolName, sessionName: sessionSummary } },
    });
    if (!decision?.allow) {
      return session.status === 'aborted' ? 'cancel' : 'decline';
    }
    if (decision.rememberEntry) {
      paths.forEach((filePath) => remembered.filePaths.add(filePath));
    }
    return 'accept';
  };

  const askPermissionsApproval = async (params: AnyRecord, serverRequestId: number | string): Promise<unknown> => {
    const requested = readObjectRecord(params.permissions) ?? {};
    const fileSystem = readObjectRecord(requested.fileSystem);
    const network = readObjectRecord(requested.network);
    const patterns = [
      ...(network?.enabled ? ['network access'] : []),
      ...(Array.isArray(fileSystem?.write) ? fileSystem.write.map((entry: unknown) => `write ${String(entry)}`) : []),
      ...(Array.isArray(fileSystem?.read) ? fileSystem.read.map((entry: unknown) => `read ${String(entry)}`) : []),
    ];
    const decision = await askChat({
      serverRequestId,
      toolName: 'Permissions',
      input: { ...(params.reason ? { reason: params.reason } : {}), permissions: requested },
      context: { patterns, always: patterns },
      timeoutMs: TOOL_APPROVAL_TIMEOUT_MS,
      notification: { code: 'permission.required', meta: { toolName: 'Permissions', sessionName: sessionSummary } },
    });
    if (!decision?.allow) {
      return { permissions: {}, scope: 'turn' };
    }
    return {
      permissions: {
        ...(network ? { network } : {}),
        ...(fileSystem ? { fileSystem } : {}),
      },
      scope: decision.rememberEntry ? 'session' : 'turn',
    };
  };

  const askQuestions = async (params: AnyRecord, serverRequestId: number | string): Promise<unknown> => {
    const questions = (Array.isArray(params.questions) ? params.questions : []) as AnyRecord[];
    const unanswered = () => ({
      answers: Object.fromEntries(questions.map((question) => [String(question.id), { answers: [] }])),
    });
    // Asked in every permission mode, as Claude asks. An unattended run (an
    // /api/agent caller that only reads the response) has nobody to ask: it
    // answers at once with no answers, which the developer instructions
    // tell the model to take as "continue with your best judgment".
    if (options.unattended || session.status === 'aborted' || questions.length === 0) {
      return unanswered();
    }

    const panelQuestions = questions.map((question) => ({
      question: String(question.question ?? ''),
      header: String(question.header ?? ''),
      options: (Array.isArray(question.options) ? question.options : []).map((option: AnyRecord) => ({
        label: String(option?.label ?? ''),
        description: String(option?.description ?? ''),
      })),
      multiSelect: false,
      ...(question.isOther === false ? { custom: false } : {}),
    }));
    const decision = await askChat({
      serverRequestId,
      toolName: 'AskUserQuestion',
      input: { questions: panelQuestions },
      // Tells the panel to answer with one label list per question.
      context: { answerFormat: 'label-lists' },
      timeoutMs: QUESTION_TIMEOUT_MS,
      notification: {
        code: 'agent.notification',
        meta: { message: panelQuestions[0]?.question || 'Codex has a question for you', decision: 'question', sessionName: sessionSummary },
      },
    });
    if (!decision?.allow) {
      return unanswered();
    }
    const labels = readQuestionAnswers(decision.updatedInput, panelQuestions);
    return {
      answers: Object.fromEntries(questions.map((question, index) => [String(question.id), { answers: labels[index] ?? [] }])),
    };
  };

  /** Answers every request the app-server sends during the turn. */
  const handleServerRequest = async (method: string, rawParams: unknown, serverRequestId: number | string): Promise<unknown> => {
    const params = readObjectRecord(rawParams) ?? {};
    const automatic = session.status === 'aborted' || permissionMode === 'bypassPermissions';
    switch (method) {
      case 'item/commandExecution/requestApproval':
        if (automatic) {
          return { decision: session.status === 'aborted' ? 'cancel' : 'accept' };
        }
        return { decision: await askCommandApproval(params, serverRequestId) };
      case 'item/fileChange/requestApproval':
        if (automatic) {
          return { decision: session.status === 'aborted' ? 'cancel' : 'accept' };
        }
        return { decision: await askFileChangeApproval(params, serverRequestId) };
      case 'item/permissions/requestApproval':
        if (automatic) {
          return { permissions: session.status === 'aborted' ? {} : readObjectRecord(params.permissions) ?? {}, scope: 'turn' };
        }
        return askPermissionsApproval(params, serverRequestId);
      case 'item/tool/requestUserInput':
        return askQuestions(params, serverRequestId);
      case 'mcpServer/elicitation/request':
        // MCP forms are not shown for Codex yet; cancelling lets the tool
        // call fail cleanly instead of stalling the turn.
        return { action: 'cancel', content: null, _meta: null };
      default:
        throw new Error(`CloudCLI does not handle the Codex request "${method}".`);
    }
  };

  /**
   * Why the run failed, once the chat has been told (its error and its
   * `complete`). Thrown at the very end so the caller — the chat gateway, a
   * scheduled or queued send, /api/agent — sees the failure too, as it does
   * for the other runtimes; the gateway's own `complete` is then a no-op.
   */
  let runFailure: Error | null = null;

  try {
    resolvedModel = await context.resolveResumeModel(sessionId, model);
    const catalog = await context.getProviderModels();
    const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
    const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
    resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
      ? effort
      : undefined;

    if (abortController.signal.aborted) {
      return;
    }

    await codexAppServer.connect(async ({ call, onNotification, onExit, pid }) => {
      session.processId = pid;
      session.call = call;

      let resolveTurn!: () => void;
      let rejectTurn!: (error: Error) => void;
      const turnFinished = new Promise<void>((resolve, reject) => {
        resolveTurn = resolve;
        rejectTurn = reject;
      });
      // A failure before anything awaits it is still observed below.
      turnFinished.catch(() => {});

      const streamedOutput = new Map<string, StreamedCommandOutput>();
      const lastOutputSentAt = new Map<string, number>();

      // The agent message being written, shown while it streams: its text so
      // far and how much of that has been passed on. Its `item/completed` is
      // the stream's final row.
      let streamingReply: { itemId: string; text: string; sentLength: number } | null = null;
      const replyStream = createStreamDeltaRelay({
        send,
        provider: PROVIDER,
        getSessionId: chatSessionId,
        isStopped: () => session.status === 'aborted',
      });

      const forward = (transformed: AnyRecord | null) => {
        if (!transformed) {
          return;
        }
        for (const message of context.normalizeMessage(transformed, chatSessionId())) {
          send(message);
        }
      };

      // The agents this turn spawns: their cards and what they do.
      const subagents = new CodexLiveSubagents({
        sessionId: chatSessionId,
        itemRows: (item) => {
          const transformed = transformCodexThreadItem(item);
          return transformed ? context.normalizeMessage(transformed, chatSessionId()) : [];
        },
        send,
      });

      const removeExitListener = onExit((reason) => {
        streamingReply = null;
        replyStream.finish();
        if (!session.turnEnded) {
          rejectTurn(new Error(`Codex exited before the turn finished (${reason}).`));
        }
      });

      const removeNotificationListener = onNotification((method, rawParams) => {
        const params = readObjectRecord(rawParams);
        // Sub-agents run on threads of their own over the same connection;
        // only this thread's events are the chat's own rows, and a spawned
        // agent's go onto its card (anything else is dropped there).
        if (params && session.threadId && params.threadId !== session.threadId) {
          subagents.observeOtherThread(method, params);
          return;
        }
        if (!params || !session.threadId) {
          return;
        }

        switch (method) {
          case 'turn/started': {
            session.turnId ??= readOptionalString(params.turn?.id) ?? null;
            return;
          }
          case 'item/started':
          case 'item/completed': {
            const item = readObjectRecord(params.item);
            const itemId = readOptionalString(item?.id);
            if (!item || !itemId) {
              return;
            }
            itemsById.set(itemId, item);
            if (subagents.observeParentItem(method, item)) {
              return;
            }
            // In-flight rows are worth showing only for what a user waits on —
            // a shell command and an MCP call. Everything else arrives whole.
            if (method === 'item/started' && item.type !== 'commandExecution' && item.type !== 'mcpToolCall') {
              return;
            }
            if (method === 'item/completed' && streamingReply?.itemId === itemId) {
              // The message that has been streaming, whole: its first row takes
              // the stream's place (nothing streamed of a plan, whose row is
              // then sent as usual).
              streamingReply = null;
              const transformed = transformCodexThreadItem(item);
              const rows = transformed ? context.normalizeMessage(transformed, chatSessionId()) : [];
              rows.forEach((row, index) => {
                if (index > 0 || !replyStream.finish(row)) {
                  send(row);
                }
              });
              replyStream.finish();
              return;
            }
            // Anything else means the message that was streaming is over.
            streamingReply = null;
            replyStream.finish();
            forward(transformCodexThreadItem(item, renderStreamedOutput(streamedOutput.get(itemId))));
            if (method === 'item/completed') {
              streamedOutput.delete(itemId);
              lastOutputSentAt.delete(itemId);
            }
            return;
          }
          case 'item/agentMessage/delta': {
            const itemId = readOptionalString(params.itemId);
            if (!itemId || typeof params.delta !== 'string') {
              return;
            }
            if (streamingReply?.itemId !== itemId) {
              // A new message; one before it that never completed stands as streamed.
              replyStream.finish();
              streamingReply = { itemId, text: '', sentLength: 0 };
            }
            streamingReply.text += params.delta;
            const streamable = readStreamableCodexReply(streamingReply.text);
            if (streamable.length > streamingReply.sentLength) {
              replyStream.push(streamable.slice(streamingReply.sentLength));
              streamingReply.sentLength = streamable.length;
            }
            return;
          }
          case 'item/commandExecution/outputDelta': {
            const itemId = readOptionalString(params.itemId);
            const item = itemId ? itemsById.get(itemId) : undefined;
            if (!itemId || !item || typeof params.delta !== 'string') {
              return;
            }
            streamedOutput.set(itemId, appendStreamedOutput(streamedOutput.get(itemId), params.delta));
            // Throttled: a chatty command would otherwise send a frame per line.
            const now = Date.now();
            if (now - (lastOutputSentAt.get(itemId) ?? 0) >= COMMAND_OUTPUT_THROTTLE_MS) {
              lastOutputSentAt.set(itemId, now);
              forward(transformCodexThreadItem(item, renderStreamedOutput(streamedOutput.get(itemId))));
            }
            return;
          }
          case 'turn/plan/updated': {
            const turnId = readOptionalString(params.turnId) ?? session.turnId ?? 'turn';
            forward(transformCodexPlanUpdate(turnId, params.plan));
            return;
          }
          case 'thread/tokenUsage/updated': {
            // Measured from the notification's `last` usage, the same formula
            // the history reader applies to the rollout's `token_count`.
            const tokenBudget = buildCodexContextUsage(params.tokenUsage);
            if (tokenBudget) {
              send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: chatSessionId(), provider: PROVIDER }));
            }
            return;
          }
          case 'serverRequest/resolved': {
            // Codex withdrew a request (the turn moved on, or its reviewer
            // answered it): drop it from the chat too.
            for (const prompt of pendingPrompts.values()) {
              if (turnPromptIds.has(prompt.requestId) && prompt.serverRequestId === params.requestId) {
                prompt.settle('resolved');
              }
            }
            return;
          }
          case 'turn/completed': {
            const turn = readObjectRecord(params.turn);
            const turnId = readOptionalString(turn?.id);
            if (session.turnId && turnId && turnId !== session.turnId) {
              return;
            }
            session.turnEnded = true;
            streamingReply = null;
            replyStream.finish();
            if (turn?.status === 'failed') {
              const message = readOptionalString(readObjectRecord(turn.error)?.message) ?? 'Codex reported the turn as failed.';
              terminalFailure = { message };
              errorSurfaced = true;
              forward({ type: 'turn_failed', error: { message } });
              notifyRunFailed({
                userId: ws?.userId || null,
                provider: PROVIDER,
                sessionId: sessionId || capturedSessionId || null,
                sessionName: sessionSummary,
                error: terminalFailure,
              });
            }
            resolveTurn();
            return;
          }
          default:
            return;
        }
      });

      session.interrupt = async () => {
        const waitAtMost = (promise: Promise<unknown>) => Promise.race([
          promise.catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, INTERRUPT_GRACE_MS).unref?.()),
        ]);
        if (session.threadId && session.turnId && !session.turnEnded) {
          await waitAtMost(call('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }));
          await waitAtMost(turnFinished);
        }
      };

      try {
        const threadSettings = {
          cwd: workingDirectory,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandbox: policy.sandbox,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          // Lets the model ask the user (request_user_input) outside plan
          // mode, and tells it when to. Sent on every start and resume: the
          // app-server of each turn starts from the config files alone.
          config: CODEX_QUESTION_FEATURE_OVERRIDE,
          developerInstructions: buildCodexDeveloperInstructions(await readCodexDeveloperInstructions(call, workingDirectory)),
        };
        const threadResult = readObjectRecord(providerSessionId
          ? await call('thread/resume', { threadId: providerSessionId, excludeTurns: true, ...threadSettings })
          : await call('thread/start', threadSettings));
        const threadId = readOptionalString(threadResult?.thread?.id) ?? providerSessionId;
        if (!threadId) {
          throw new Error('Codex started a thread without an id.');
        }
        session.threadId = threadId;
        subagents.start(threadId);

        if (!capturedSessionId) {
          capturedSessionId = threadId;
          registerSession();
          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }
          send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: PROVIDER }));
        }

        if (abortController.signal.aborted || session.status === 'aborted') {
          return;
        }

        if (isCompaction) {
          await call('thread/compact/start', { threadId });
        } else {
          const turnResult = readObjectRecord(await call('turn/start', {
            threadId,
            input: buildTurnInput(command, images, files, workingDirectory),
            cwd: workingDirectory,
            approvalPolicy: policy.approvalPolicy,
            approvalsReviewer: policy.approvalsReviewer,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            ...(resolvedEffort ? { effort: resolvedEffort } : {}),
            // Sent for a plan turn, and for the first turn after one: the
            // mode a turn sets carries over to the thread's later turns, so
            // a resumed thread still in plan mode is switched back.
            ...(policy.collaborationMode || readObjectRecord(threadResult?.collaborationMode)?.mode === 'plan'
              ? {
                collaborationMode: {
                  mode: policy.collaborationMode ?? 'default',
                  settings: {
                    model: resolvedModel ?? readOptionalString(threadResult?.model) ?? '',
                    reasoning_effort: resolvedEffort ?? null,
                    // null keeps Codex's built-in instructions for the mode.
                    developer_instructions: null,
                  },
                },
              }
              : {}),
          }));
          session.turnId ??= readOptionalString(readObjectRecord(turnResult?.turn)?.id) ?? null;
        }

        await turnFinished;
      } finally {
        subagents.dispose();
        removeNotificationListener();
        removeExitListener();
        session.turnEnded = true;
        session.call = null;
        session.interrupt = null;
      }
    }, {
      signal: abortController.signal,
      onServerRequest: handleServerRequest,
      // `turn/start`'s `collaborationMode` is gated behind the experimental
      // API, and whether a turn needs it is known only once the thread is
      // resumed, after the handshake.
      experimentalApi: true,
      // Tags the app-server and the commands it runs with this chat's app
      // session, for the memory watchdog. Null only for a caller without an
      // app session; the provider thread id is not known until after spawn.
      appSessionId: sessionId || null,
    });

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) is sent by the abort handler.
    const runAborted = session.status === 'aborted' || abortController.signal.aborted;
    if (runAborted) {
      await waitForAbortToFinish();
    }
    if (!runAborted) {
      send(createCompleteMessage({
        provider: PROVIDER,
        sessionId: chatSessionId(),
        actualSessionId: capturedSessionId || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
      }));
      if (terminalFailure) {
        // Its error is already in the chat and its failure notified.
        runFailure = new Error((terminalFailure as { message: string }).message);
      } else {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: PROVIDER,
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
      }
    } else if (!terminalFailure) {
      notifyCodexRunAborted();
    }
  } catch (error) {
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted = session.status === 'aborted' || abortController.signal.aborted;

    if (!wasAborted) {
      console.error('[Codex] Error:', runError.message);

      if (!errorSurfaced) {
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: chatSessionId(), provider: PROVIDER }));
      }
      send(createCompleteMessage({
        provider: PROVIDER,
        sessionId: chatSessionId(),
        exitCode: 1,
      }));
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: PROVIDER,
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
      runFailure = runError;
    } else {
      await waitForAbortToFinish();
      if (!terminalFailure) {
        // A user abort kills the CLI, which fails whatever was in flight. Only
        // a real user abort counts; an error that merely mentions "aborted"
        // stays an error.
        notifyCodexRunAborted();
      }
    }
  } finally {
    // Whatever the turn still had open in the chat is gone with it.
    session.cancelPrompts(session.status === 'aborted' ? 'aborted' : 'turn_ended');
    session.status = session.status === 'aborted' ? 'aborted' : 'completed';
    // The run is over: a later stop has nothing to wait for or to stop.
    session.abortFinished = null;
  }

  if (runFailure) {
    throw runFailure;
  }
}

/**
 * Stops a running Codex turn: asks Codex to interrupt it (so the transcript
 * records the turn as interrupted), waits briefly for it to say so, then
 * stops the CLI.
 * @param sessionId - Session ID to abort
 * @returns Whether a running turn was found
 */
async function abortCodexSession(sessionId: string): Promise<boolean> {
  const session = activeCodexSessions.get(sessionId);
  if (!session) {
    return false;
  }

  // A second stop (Stop pressed twice, Esc twice) waits for the first one, so
  // the run is reported stopped only once the turn really has been.
  if (session.abortFinished) {
    await session.abortFinished;
    return true;
  }
  if (session.status !== 'running') {
    return false;
  }

  // Flagged synchronously so the turn sends no `complete` of its own.
  session.status = 'aborted';
  session.abortFinished = (async () => {
    // Prompts still open would hold the turn; they answer `cancel` once
    // settled. Their answers are written a few microtasks later, so they go
    // out before the interrupt rather than racing it.
    session.cancelPrompts('aborted');
    await nextMacrotask();
    try {
      await session.interrupt?.();
    } catch (error) {
      console.warn(`[Codex] Failed to interrupt session ${sessionId}:`, error);
    }
    session.abortController.abort();
  })();

  await session.abortFinished;
  return true;
}

/**
 * Sends a message into the session's running turn (`turn/steer`). Codex adds
 * it to the turn's input, and the model reads it at its next step. The
 * message is echoed on the run's stream once Codex has taken it, which is how
 * every attached tab learns it was sent. Resolves false when no turn can take
 * it (none running, or it has already ended); the caller then sends it as a
 * new turn.
 */
async function steerCodexTurn(sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
  const session = activeCodexSessions.get(sessionId);
  if (!session || session.status !== 'running' || session.turnEnded || !session.call || !session.threadId || !session.turnId) {
    return false;
  }

  const messageId = typeof options.messageId === 'string' && options.messageId ? options.messageId : crypto.randomUUID();
  try {
    await session.call('turn/steer', {
      threadId: session.threadId,
      expectedTurnId: session.turnId,
      clientUserMessageId: messageId,
      input: buildTurnInput(command, options.images, options.files, session.cwd),
    });
  } catch {
    // The turn ended (or moved on) between the check and the request.
    return false;
  }

  const images = normalizeAttachmentDescriptors(options.images);
  const files = normalizeAttachmentDescriptors(options.files);
  session.send(createNormalizedMessage({
    id: messageId,
    kind: 'text',
    role: 'user',
    content: command,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
    sessionId: session.chatSessionId(),
    provider: PROVIDER,
  }));
  return true;
}

/**
 * Applies the chat's answer to a pending Codex approval or question. Called
 * for every provider's requests, so unknown ids are ignored.
 */
function resolveCodexPrompt(requestId: string, decision: ProviderPermissionDecision): void {
  pendingPrompts.get(requestId)?.answer(decision);
}

/**
 * Pending prompts of a session, replayed to a client that subscribes after a
 * refresh. Same shape as the other runtimes' pending approvals.
 */
function getPendingCodexPrompts(sessionId: string) {
  return Array.from(pendingPrompts.values())
    .filter((prompt) => prompt.sessionId === sessionId)
    .map((prompt) => ({
      requestId: prompt.requestId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      sessionId,
      receivedAt: prompt.receivedAt,
    }));
}

/**
 * Answers one side question on `request.providerSessionId` through
 * `codexAppServer.askSideQuestion` (an ephemeral, read-only fork — see its
 * doc comment), without touching the parent thread or `activeCodexSessions`.
 *
 * Never throws: a missing provider session (no prior turn to fork from, or a
 * resume id not yet captured) and any rejection from the app-server both
 * resolve as an error outcome, as `SideQuestionRuntime` requires.
 */
async function askCodexSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This Codex session has no provider thread to ask a side question on yet.', answer: '' };
  }

  let answer = '';
  try {
    const text = await codexAppServer.askSideQuestion({
      threadId: request.providerSessionId,
      cwd: request.projectPath || '',
      model: request.model || '',
      question: request.question,
      signal: request.signal,
    }, (delta) => {
      answer += delta;
      sink.delta(delta);
    });
    return { status: 'done', answer: text };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
  }
}

/**
 * The Codex runtime facet. Used by the Codex provider wrapper, through which
 * providerRuntimeService runs chat turns, queued and scheduled messages and
 * /api/agent runs, steers messages into a running turn, answers side
 * questions, and routes the chat's permission answers.
 */
/** The app-server each running turn talks to, by the session id it runs under. */
function listCodexProcesses(): Array<{ sessionId: string; processIds: number[] }> {
  const processes: Array<{ sessionId: string; processIds: number[] }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    if (session.status === 'running' && session.processId) {
      processes.push({ sessionId, processIds: [session.processId] });
    }
  }
  return processes;
}

export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  listProcesses: listCodexProcesses,
  steer: steerCodexTurn,
  askSideQuestion: askCodexSideQuestion,
  permissions: {
    resolve: resolveCodexPrompt,
    listPending: getPendingCodexPrompts,
  },
};

/**
 * Helper to send message via WebSocket or writer
 * @param ws - WebSocket or response writer
 * @param data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      // The gateway writer handles stringification
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
