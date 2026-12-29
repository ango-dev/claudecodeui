/**
 * OpenAI Codex runtime
 * ====================
 *
 * Runs Codex chat turns over the CLI's `codex app-server` JSON-RPC protocol,
 * the one Codex's own IDE clients use. One app-server process per turn (see
 * `codexAppServer.connect`): the thread is started (`thread/start`) or resumed
 * (`thread/resume`), the turn is started (`turn/start`), and the turn lasts
 * until the server reports `turn/completed`.
 *
 * Agents a turn spawns (`spawn_agent`) run on threads of their own inside that
 * process, and Codex does not wait for them: a turn can end with agents still
 * running. The process is then held open for them, as the Claude runtime holds
 * its CLI for background work — the turn is reported complete, the agents
 * keep filling their cards, the session's next message runs as a turn of the
 * same process, and the process is let go once the last agent has settled.
 *
 * Unless an agent finished after its parent's turn: Codex 0.177.4 then queues
 * the agent's result in the app-server's memory for the parent's next turn
 * (`trigger_turn: false`), and a new process would never deliver it. The
 * process is then kept open, idle, for that next turn (`status: 'idle'`): the
 * session looks finished and is no background work, but its next message goes
 * to the same process. See `runCodexProcess`.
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
 * - codexRuntime.abort(sessionId) - Interrupt a running turn (and its agents)
 * - codexRuntime.listBackgroundWork / listHeldProcesses - Agents a session's process is held for
 * - codexRuntime.listIdleProcesses - Processes kept idle for agents' unread results
 * - codexRuntime.stopBackgroundTask(sessionId, taskId) - Stop one agent
 * - codexRuntime.wouldStopBackgroundWork / releaseHeldProcess / onBackgroundWorkEnded - As for Claude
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
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  describeBackgroundWaitNotice,
  describeWaitDuration,
} from '@/modules/providers/services/background-wait-notice.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';
// Not re-exported through the `@/shared/index.js` barrel yet (same seam the
// Claude side-question provider already uses), so imported directly.
import type {
  BackgroundTaskSummary,
  BackgroundWorkStopReason,
  ProviderPermissionDecision,
  SendBackgroundWorkImpact,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import { normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import {
  applySkipPermissionsSetting,
  readObjectRecord,
  readOptionalString,
  readQuestionAnswers,
  readWaitCeilingMs,
} from '@/shared/utils.js';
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

/**
 * The backstop on a process held open for agents: how long it may go with
 * nothing heard before CloudCLI checks whether its agents still run. Agents
 * Codex still reports active are always waited for — silence is normal for an
 * agent on a long job — so the ceiling only ends a hold for agents Codex no
 * longer reports running (one whose end never reached CloudCLI). It resets on
 * every notification, so it measures silence, not total time.
 *
 * Self-hosters set it with CODEX_BG_WAIT_CEILING_MS (milliseconds; 0 = no
 * ceiling), the same 6-hour default as Claude's CLAUDE_BG_WAIT_CEILING_MS.
 *
 * It is also the idle limit of a process kept open, idle, for agents' unread
 * results (see `holdIdle` in runCodexProcess): with no next message by then,
 * the process is let go, quietly — nothing was running.
 */
const CODEX_BG_WAIT_CEILING_MS = readWaitCeilingMs(process.env.CODEX_BG_WAIT_CEILING_MS, 'CODEX_BG_WAIT_CEILING_MS');

/**
 * How long a held process waits, once its last agent has settled, for what
 * Codex still sends about it (the parent's `subAgentActivity` `completed`
 * follows the agent's own `turn/completed`) before it is let go. Any
 * notification restarts it.
 */
const HOLD_SETTLE_GRACE_MS = 250;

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

/**
 * Why the held process can take a turn with given options, with the settings
 * it would run with, or why it cannot (see `canContinueWith` in runCodexProcess).
 */
type CodexContinueVerdict =
  | { ok: true; permissionMode: unknown; policy: CodexTurnPolicy; resolved: { model?: string; effort?: string } }
  | { ok: false; reason: BackgroundWorkStopReason };

type CanContinueCodexWith = (
  nextOptions: AnyRecord,
  nextContext: ProviderRuntimeContext,
  resolveModel: ProviderRuntimeContext['resolveResumeModel'],
) => Promise<CodexContinueVerdict>;

/** Hands a turn to a held process; null when it cannot take it. `done` settles as the turn's run would. */
type ContinueCodexTurn = (turn: {
  command: string;
  options: AnyRecord;
  ws: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
}) => Promise<{ done: Promise<void> } | null>;

type ActiveCodexSession = {
  /**
   * `running` while a turn runs, `held` while the process is kept open after
   * its turn for agents still running, `idle` while it is kept open after
   * they have all settled because Codex holds a result of theirs for the
   * parent's next turn, then `completed` (or `aborted` after a stop) once the
   * process has ended or is on its way out.
   */
  status: 'running' | 'held' | 'idle' | 'aborted' | 'completed';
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
  /** Withdraws the prompts the process still has open in the chat: all, or only those of one thread. */
  cancelPrompts: (reason: string, threadId?: string) => void;
  /** Settles once a requested stop has finished (turn interrupted, CLI stopped). */
  abortFinished: Promise<void> | null;
  /** When the current hold for agents began (epoch ms); null while not held. */
  heldSince: number | null;
  /** When the process went idle with agents' results unread (epoch ms); null unless `idle`. */
  idleSince: number | null;
  /** Takes the session's next turn while held; see `continueTurn` in runCodexProcess. */
  continueTurn: ContinueCodexTurn | null;
  /** Whether the held process could take a turn with given options, changing nothing. */
  canContinueWith: CanContinueCodexWith | null;
  /** The agents the process still runs, as background tasks. */
  listTasks: () => BackgroundTaskSummary[];
  /** Stops one agent; see stopCodexTask. */
  stopTask: ((taskId: string, confirmMs: number) => Promise<boolean>) | null;
  /** Lets go of a held (or idle) process, stopping its agents; resolves once it has exited. */
  release: (() => Promise<void>) | null;
};

/** An approval or question the turn is waiting on the chat to answer. */
type PendingCodexPrompt = {
  requestId: string;
  /** Session the chat knows the prompt by: the app session id when there is one. */
  sessionId: string | null;
  /** The app-server's own id for the request, named again by `serverRequest/resolved`. */
  serverRequestId: number | string;
  /** The thread that asked: the parent's, or an agent's (whose prompts outlive the parent's turn). */
  threadId?: string;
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
// and a turn's app-server stops with the turn (or with the agents it was held
// for). What the user allowed always is kept here per chat instead (never
// persisted), so a later turn in the same chat is not asked again. A command Codex offers an exec-policy rule for is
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
    case 'sleep':
      return {
        type: 'item',
        itemType: 'sleep',
        itemId,
        durationMs: item.durationMs,
        status: typeof item.completedAtMs === 'number' ? 'completed' : 'in_progress',
      };
    case 'imageView':
      return { type: 'item', itemType: 'image_view', itemId, path: item.path };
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

/** The model and effort one turn runs with, resolved against the provider's catalog. */
type ResolvedCodexTurnModel = { model?: string; effort?: string };

/**
 * Resolves the model and reasoning effort a turn runs with: the requested
 * model (or the session's), and the requested effort when that model offers
 * it. `resolveModel` defaults to the context's; a send preview passes its own.
 */
async function resolveCodexTurnModel(
  options: AnyRecord,
  context: ProviderRuntimeContext,
  resolveModel: ProviderRuntimeContext['resolveResumeModel'] = context.resolveResumeModel,
): Promise<ResolvedCodexTurnModel> {
  const model = await resolveModel(options.sessionId, options.model);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === model) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const effort = typeof options.effort === 'string' && options.effort !== 'default' && allowedEfforts.includes(options.effort)
    ? options.effort
    : undefined;
  return { model, effort };
}

/** The working directory a turn's options run in. */
const readWorkingDirectory = (options: AnyRecord): string => options.cwd || options.projectPath || process.cwd();

/**
 * Runs a Codex chat turn: on the app-server this session's agents hold open
 * (or that is kept idle for their unread results) when it can take the turn
 * (see `continueTurn`), else on a new one.
 *
 * A held or idle process that cannot take the turn (an edit, another folder,
 * another sandbox) is let go first, and waited for: two app-servers on one
 * thread would both write its rollout.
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
  const providerSessionId = context.resolveProviderSessionId(options.sessionId);
  const heldKey = options.sessionId || providerSessionId || null;
  const held = heldKey ? activeCodexSessions.get(heldKey) : undefined;
  if (held?.continueTurn) {
    const continued = await held.continueTurn({ command, options, ws, context });
    if (continued) {
      return continued.done;
    }
  }
  if ((held?.status === 'held' || held?.status === 'idle') && held.release) {
    await held.release();
  }
  return runCodexProcess(command, options, ws, context, providerSessionId);
}

/** One turn of a Codex app-server process, and how its caller learns it ended. */
type CodexTurn = {
  command: string;
  images: unknown;
  files: unknown;
  model?: string;
  effort?: string;
  isCompaction: boolean;
  /** Settles at the turn's `turn/completed`; rejects when the process exits first. */
  finished: Promise<void>;
  resolveFinished: () => void;
  rejectFinished: (error: Error) => void;
  /** Settles once the turn has been reported to the chat; rejects with the run's failure. */
  done: Promise<void>;
  /** Set once the turn has been reported (its `complete`, or the abort's). */
  reported: boolean;
  /** A failed turn's error, already shown in the chat. */
  terminalFailure: { message: string } | null;
  /** True once the turn's failure is in the chat, so a later throw does not repeat it. */
  errorSurfaced: boolean;
};

function createCodexTurn(
  command: string,
  options: AnyRecord,
  resolved: ResolvedCodexTurnModel,
): CodexTurn & { settleDone: (failure: Error | null) => void } {
  let resolveFinished!: () => void;
  let rejectFinished!: (error: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });
  // A failure before anything awaits it is still observed where it is awaited.
  finished.catch(() => {});
  let settleDone!: (failure: Error | null) => void;
  const done = new Promise<void>((resolve, reject) => {
    settleDone = (failure) => (failure ? reject(failure) : resolve());
  });
  done.catch(() => {});
  return {
    command,
    images: options.images,
    files: options.files,
    model: resolved.model,
    effort: resolved.effort,
    isCompaction: command.trim() === CODEX_COMPACT_COMMAND
      && normalizeImageDescriptors(options.images).length === 0
      && normalizeAttachmentDescriptors(options.files).length === 0,
    finished,
    resolveFinished,
    rejectFinished,
    done,
    reported: false,
    terminalFailure: null,
    errorSurfaced: false,
    settleDone,
  };
}

/**
 * Starts a `codex app-server` for the session and runs its first turn on it.
 *
 * The process normally ends with the turn. When the turn ends while agents it
 * spawned are still running, the process is held open for them instead, as
 * the Claude runtime holds its CLI for background work: the turn is reported
 * complete at once, the agents' steps keep filling their cards, and the
 * process is let go once the last agent has settled (see `afterTurn`). While
 * held it takes the session's next turn (`continueTurn`), and the ceiling
 * (`CODEX_BG_WAIT_CEILING_MS`) is the backstop for agents that stop reporting.
 *
 * When an agent finished after its parent's turn, the process is not let go
 * at the last agent's end but kept open, idle (`holdIdle`): Codex queued that
 * agent's result in this process's memory for the parent's next turn, and
 * only this process can deliver it. The idle process takes the next turn like
 * a held one; one that cannot take it is let go. So is it at Stop, a session
 * delete or context clear, server exit, and the idle limit
 * (`CODEX_BG_WAIT_CEILING_MS` again).
 *
 * Resolves once the process has ended or gone idle (nothing of the session
 * runs from then on), like the Claude runtime's run; throws the first turn's
 * failure after reporting it in the chat.
 */
async function runCodexProcess(
  command: string,
  options: AnyRecord,
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
  providerSessionId: string | null,
) {
  const { sessionId, toolsSettings } = options;
  // Replaced, with `ws` and `context`, when the held process takes a later
  // turn (continueTurn): approvals, questions and notifications follow it.
  let turnOptions = options;
  let sessionSummary = options.sessionSummary;
  // Settings -> Agents -> Codex -> "Skip permission prompts" runs every turn
  // but a plan-mode one with Codex's bypass policy, as Claude Code's switch does.
  let permissionMode = applySkipPermissionsSetting(options.permissionMode ?? 'default', toolsSettings);
  let policy = mapPermissionModeToCodexPolicy(permissionMode);

  // A process starts in one folder and one sandbox (`thread/start` and
  // `thread/resume` take them); a later turn that needs another of either
  // needs a process of its own.
  const workingDirectory = readWorkingDirectory(options);
  const threadSandbox = policy.sandbox;

  // Provider-native thread id (starts as the resume id, or is learned from
  // `thread/start` for brand-new sessions).
  let capturedSessionId: string | null = providerSessionId;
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

  /** Prompts this process raised and still has open, settled when the turn (or the process) that owns them ends. */
  const processPromptIds = new Set<string>();

  // The turn the process is on (or last ran); replaced by each turn it takes.
  let currentTurn: (CodexTurn & { settleDone: (failure: Error | null) => void }) | null = null;
  // Set once the app-server has ended: nothing more can run on it.
  let processEnded = false;
  // Set when the process has been held for agents at least once, so its end
  // is announced to whatever waited for that work (onCodexBackgroundWorkEnded).
  let wasHeld = false;
  // Set when an agent finished (or failed) on its own during the current hold:
  // what makes the hold's end worth a "background work completed" notification.
  let heldWorkCompleted = false;
  // Set when an agent finished (or failed) on its own after its parent's turn
  // had ended, until the parent's next turn starts: Codex 0.177.4 then holds
  // the agent's result in this process's memory for that turn
  // (`notify_parent_of_terminal_turn`, `trigger_turn: false`). It is what
  // keeps the process open, idle, once the last agent has settled.
  let agentResultsUnread = false;
  // The idle limit's countdown while the process is kept idle for those results.
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  // A parent turn Codex started on its own while the process was held, by
  // id, until its `turn/completed`: its rows are relayed, and the hold waits
  // for it. Codex 0.177.4 queues an agent's result for the parent's next turn
  // rather than starting one, so this is a guard for a version that does.
  let codexTurnId: string | null = null;
  // The idle ceiling's countdown while held; reset by any activity.
  let ceilingTimer: ReturnType<typeof setTimeout> | null = null;
  // Set while the ceiling asks Codex about the agents: activity meanwhile
  // re-arms the countdown, and one check at a time decides the hold.
  let ceilingCheckInFlight = false;
  // The short wait, once the last agent has settled, for whatever Codex
  // still sends about it before the process is let go.
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  // Calls waiting for an agent to settle (a ✕, a release); see waitForAgents.
  const agentWaiters = new Set<() => void>();

  let resolveProcessEnd!: () => void;
  const processEnd = new Promise<void>((resolve) => {
    resolveProcessEnd = resolve;
  });
  let resolveProcessExited!: () => void;
  const processExited = new Promise<void>((resolve) => {
    resolveProcessExited = resolve;
  });
  // Settles the first turn's run once the process goes idle: from then on
  // nothing of the session runs, so the chat run, the in-flight row and
  // anything else waiting on the run must not wait for the process too.
  let resolveProcessIdle!: () => void;
  const processIdle = new Promise<void>((resolve) => {
    resolveProcessIdle = resolve;
  });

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
    cancelPrompts: (reason, threadId) => {
      for (const requestId of [...processPromptIds]) {
        const prompt = pendingPrompts.get(requestId);
        if (prompt && (!threadId || !prompt.threadId || prompt.threadId === threadId)) {
          prompt.settle(reason);
        }
      }
    },
    abortFinished: null,
    heldSince: null,
    idleSince: null,
    continueTurn: null,
    canContinueWith: null,
    listTasks: () => [],
    stopTask: null,
    release: null,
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
  const isAborted = () => session.status === 'aborted' || abortController.signal.aborted;

  /**
   * Shows a request in the chat and resolves with the chat's answer, or null
   * when it times out or the turn ends first.
   */
  const askChat = (prompt: {
    serverRequestId: number | string;
    threadId: string | undefined;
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
      threadId: prompt.threadId,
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
        processPromptIds.delete(requestId);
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
    processPromptIds.add(requestId);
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

  /** The latest copy of each item the process reported, for approval requests that name only its id. */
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
      threadId: readOptionalString(params.threadId),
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
      threadId: readOptionalString(params.threadId),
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
      threadId: readOptionalString(params.threadId),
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
    if (turnOptions.unattended || session.status === 'aborted' || questions.length === 0) {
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
      threadId: readOptionalString(params.threadId),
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

  /**
   * Answers every request the app-server sends: during a turn, and while the
   * process is held, for the agents it is held for (an agent asks like the
   * parent does, and the chat answers it under the session's latest settings).
   */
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
   * Reports a turn's end to the chat once, the way a run ends: its `complete`
   * and notification, or for a failure its error first, or for a stop the
   * stop's own (the chat gateway sends the aborted `complete`). Settles the
   * turn's `done` with the failure the caller should see.
   */
  const finishTurn = async (turn: NonNullable<typeof currentTurn>, failure: unknown) => {
    if (turn.reported) {
      return;
    }
    turn.reported = true;
    const aborted = isAborted();
    let runFailure: Error | null = null;
    if (failure === null) {
      if (aborted) {
        await waitForAbortToFinish();
        if (!turn.terminalFailure) {
          notifyCodexRunAborted();
        }
      } else {
        send(createCompleteMessage({
          provider: PROVIDER,
          sessionId: chatSessionId(),
          actualSessionId: capturedSessionId || sessionId || null,
          exitCode: turn.terminalFailure ? 1 : 0,
        }));
        if (turn.terminalFailure) {
          // Its error is already in the chat and its failure notified.
          runFailure = new Error(turn.terminalFailure.message);
        } else {
          notifyRunStopped({
            userId: ws?.userId || null,
            provider: PROVIDER,
            sessionId: sessionId || capturedSessionId || null,
            sessionName: sessionSummary,
            stopReason: 'completed'
          });
        }
      }
    } else {
      const runError = failure instanceof Error ? failure : new Error(String(failure));
      if (!aborted) {
        console.error('[Codex] Error:', runError.message);
        if (!turn.errorSurfaced) {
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
        if (!turn.terminalFailure) {
          notifyRunFailed({
            userId: ws?.userId || null,
            provider: PROVIDER,
            sessionId: sessionId || capturedSessionId || null,
            sessionName: sessionSummary,
            error: failure
          });
        }
        runFailure = runError;
      } else {
        await waitForAbortToFinish();
        if (!turn.terminalFailure) {
          // A user abort kills the CLI, which fails whatever was in flight. Only
          // a real user abort counts; an error that merely mentions "aborted"
          // stays an error.
          notifyCodexRunAborted();
        }
      }
    }
    // What the turn still had open in the chat is gone with it. An agent's
    // prompts stay while the process is held for that agent.
    session.cancelPrompts(aborted ? 'aborted' : 'turn_ended', aborted ? undefined : session.threadId ?? undefined);
    // A later stop has nothing of this turn to wait for.
    session.abortFinished = null;
    turn.settleDone(runFailure);
  };

  // ---- Holding the process for agents ----

  /** Resolves once no agent runs any more, or after `ms`, whichever is first. */
  const waitForAgents = (ms: number, stillWaiting: () => boolean): Promise<void> => new Promise((resolve) => {
    if (!stillWaiting()) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      agentWaiters.delete(check);
      resolve();
    };
    const check = () => {
      if (!stillWaiting()) {
        finish();
      }
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    agentWaiters.add(check);
  });

  /** Ends the process: the connection's run returns and the app-server is stopped. */
  const endProcess = () => {
    if (ceilingTimer) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    session.heldSince = null;
    session.idleSince = null;
    if (session.status === 'held' || session.status === 'idle') {
      session.status = 'completed';
    }
    resolveProcessEnd();
  };

  /**
   * Tells the chat that the idle ceiling ended the hold. Stored in the
   * session's history first, at the moment it happened, and sent live as that
   * same row, as the Claude runtime does; live-only as an error row when it
   * could not be stored.
   */
  const announceBackgroundWaitEnded = () => {
    const notice = { silentForMs: CODEX_BG_WAIT_CEILING_MS, waitedFor: 'subagents' as const };
    const stored = typeof sessionId === 'string' && sessionId && context.postBackgroundWaitNotice
      ? context.postBackgroundWaitNotice({ sessionId, provider: PROVIDER, ...notice, at: new Date() })
      : null;
    send(stored ?? createNormalizedMessage({
      kind: 'error',
      content: describeBackgroundWaitNotice(notice),
      sessionId: chatSessionId(),
      provider: PROVIDER,
    }));
  };

  /**
   * Interrupts the agents still running (`turn/interrupt` on each agent's
   * thread) and waits briefly for them to report it, so their transcripts
   * record the stop rather than ending mid-line when the process goes.
   */
  const interruptAgents = async (call: AppServerCall) => {
    const running = subagentsRef.current?.listRunning() ?? [];
    await Promise.all(running.map(async (agent) => {
      if (!agent.agentThreadId || !agent.agentTurnId) {
        return;
      }
      try {
        await withTimeout(call('turn/interrupt', { threadId: agent.agentThreadId, turnId: agent.agentTurnId }), INTERRUPT_GRACE_MS);
      } catch (error) {
        console.warn(`[Codex] Could not interrupt agent ${agent.spawnId}:`, error instanceof Error ? error.message : error);
      }
    }));
    if (running.length > 0) {
      await waitForAgents(INTERRUPT_GRACE_MS, () => Boolean(subagentsRef.current?.hasRunning()));
    }
  };

  /**
   * Lets go of the process while it is held (or idle): stops the agents it
   * holds, then ends it, and resolves once the app-server has exited. A no-op
   * (resolving with the process's end) while a turn runs: that is a Stop's to
   * end. An idle process has no agent left to stop; its agents' unread
   * results go with it.
   */
  const releaseHold = async () => {
    if (session.status !== 'held' && session.status !== 'idle') {
      return processExited;
    }
    // From here no turn can be handed to the process.
    session.status = 'completed';
    session.heldSince = null;
    session.idleSince = null;
    if (ceilingTimer) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const call = session.call;
    if (call) {
      await interruptAgents(call);
    }
    endProcess();
    await processExited;
  };

  /**
   * The idle ceiling: while held, a countdown that every notification resets.
   * When it runs out, the agents CloudCLI still has as running are checked
   * with Codex (`thread/read`): one Codex reports active is waited for, and
   * the countdown starts again, however long the agent takes, as the Claude
   * runtime waits for tracked tasks. Agents Codex no longer reports active
   * (or that it cannot report on) settle as stopped, and with none left the
   * process is let go with a notice in the session's history.
   */
  const scheduleCeiling = () => {
    if (ceilingTimer) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
    if (session.status !== 'held' || CODEX_BG_WAIT_CEILING_MS === 0) {
      // CODEX_BG_WAIT_CEILING_MS=0: hold until the agents report back.
      return;
    }
    ceilingTimer = setTimeout(() => {
      ceilingTimer = null;
      void checkCeiling();
    }, CODEX_BG_WAIT_CEILING_MS);
    // Never let the hold keep the server process alive on its own.
    ceilingTimer.unref?.();
  };

  const checkCeiling = async () => {
    const call = session.call;
    const subagents = subagentsRef.current;
    if (session.status !== 'held' || !call || !subagents || ceilingCheckInFlight) {
      return;
    }
    ceilingCheckInFlight = true;
    try {
      await runCeilingCheck(call, subagents);
    } finally {
      ceilingCheckInFlight = false;
    }
  };

  const runCeilingCheck = async (call: AppServerCall, subagents: CodexLiveSubagents) => {
    let active = 0;
    const gone: string[] = [];
    for (const agent of subagents.listRunning()) {
      if (!agent.agentThreadId) {
        // Codex never named its thread: nothing can say it still runs.
        gone.push(agent.spawnId);
        continue;
      }
      try {
        const result = readObjectRecord(await call('thread/read', { threadId: agent.agentThreadId }));
        const status = readObjectRecord(readObjectRecord(result?.thread)?.status);
        if (status?.type === 'active') {
          active += 1;
        } else {
          gone.push(agent.spawnId);
        }
      } catch {
        gone.push(agent.spawnId);
      }
    }
    // A turn may have been handed to the process while Codex answered.
    if (session.status !== 'held') {
      return;
    }
    const key = sessionKey();
    if (active > 0) {
      console.log(`[Codex] Session ${key} has been quiet for ${describeWaitDuration(CODEX_BG_WAIT_CEILING_MS)} with ${active} agent(s) still running; still holding it open.`);
      if (gone.length > 0) {
        subagents.markStopped(gone);
      }
      scheduleCeiling();
      return;
    }
    console.warn(`[Codex] Session ${key} sent nothing for ${describeWaitDuration(CODEX_BG_WAIT_CEILING_MS)} while held for its agents; releasing it.`);
    // Announced before the cards settle, so the notice is in the history
    // before the chat re-reads it for the agents' ends.
    announceBackgroundWaitEnded();
    subagents.markStopped(gone);
    await releaseHold();
  };

  /**
   * The idle limit: a process kept idle for its agents' unread results is let
   * go after `CODEX_BG_WAIT_CEILING_MS` without a next message (0: kept until
   * one of the other ends). Quietly: nothing was running, so nothing in the
   * chat was cut off.
   */
  const scheduleIdleLimit = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (session.status !== 'idle' || CODEX_BG_WAIT_CEILING_MS === 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (session.status !== 'idle') {
        return;
      }
      console.log(`[Codex] Session ${sessionKey()} sat idle for ${describeWaitDuration(CODEX_BG_WAIT_CEILING_MS)} with its subagents' results unread; releasing its app-server.`);
      void releaseHold();
    }, CODEX_BG_WAIT_CEILING_MS);
    // Never let an idle process keep the server process alive on its own.
    idleTimer.unref?.();
  };

  /**
   * Keeps the process open, idle, once its last agent has settled with a
   * result Codex holds for the parent's next turn (`agentResultsUnread`).
   * Nothing runs any more, so it ends as background work: the first turn's
   * run settles (the chat run and in-flight row go with it), the hold's end
   * is announced (a queued message goes now, whatever settings it has: an
   * idle process never holds a turn back), and the process is no longer
   * listed as held. It stays the session's process: the next message runs on
   * it (`continueTurn`), and the memory watchdog still sees it as the
   * session's.
   */
  const holdIdle = () => {
    if (ceilingTimer) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
    session.status = 'idle';
    session.heldSince = null;
    session.idleSince = Date.now();
    scheduleIdleLimit();
    const key = sessionKey();
    if (key) {
      // A page cached while the agents ran still says `running` for them.
      sessionHistoryCache.invalidate(key);
      announceBackgroundWorkEnded(key);
    }
    resolveProcessIdle();
  };

  /**
   * While held: once no agent runs and no Codex turn is in flight, waits a
   * moment for whatever Codex still sends about the last agent (the parent's
   * `subAgentActivity` `completed` follows the agent's `turn/completed`),
   * then lets the process go — or keeps it idle, when Codex holds a result
   * for the parent's next turn. Every notification restarts the wait.
   */
  const scheduleSettleCheck = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (session.status !== 'held' || codexTurnId || subagentsRef.current?.hasRunning()) {
      return;
    }
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (session.status !== 'held' || codexTurnId || subagentsRef.current?.hasRunning()) {
        return;
      }
      if (heldWorkCompleted) {
        // In a timer: a notification that cannot be sent must not take the
        // server down, nor keep the process from being let go.
        try {
          notifyBackgroundWorkCompleted({
            userId: ws?.userId || null,
            provider: PROVIDER,
            sessionId: sessionId || capturedSessionId || null,
            sessionName: sessionSummary,
          });
        } catch (error) {
          console.warn('[Codex] Could not send the background-work notification:', error instanceof Error ? error.message : error);
        }
      }
      if (agentResultsUnread && !processEnded) {
        holdIdle();
        return;
      }
      endProcess();
    }, HOLD_SETTLE_GRACE_MS);
    settleTimer.unref?.();
  };

  /**
   * After each turn: holds the process while agents it spawned still run (or
   * a turn Codex started is in flight), and otherwise ends it, as it always
   * has. A stopped run or a gone process is never held.
   */
  const afterTurn = () => {
    if (processEnded || isAborted()) {
      endProcess();
      return;
    }
    if (subagentsRef.current?.hasRunning() || codexTurnId) {
      if (session.heldSince === null) {
        session.heldSince = Date.now();
      }
      session.status = 'held';
      wasHeld = true;
      heldWorkCompleted = false;
      scheduleCeiling();
      scheduleSettleCheck();
      return;
    }
    session.status = 'completed';
    endProcess();
  };

  // The agents the process's turns spawn; set once the connection is up.
  const subagentsRef: { current: CodexLiveSubagents | null } = { current: null };

  // A turn handed to the held process: run on the same connection, so the
  // agents carry on and their thread never has two writers.
  let runTurnOnConnection: ((turn: NonNullable<typeof currentTurn>) => Promise<void>) | null = null;

  /**
   * Whether the held process can take a turn run with `nextOptions`, without
   * taking it; `continueTurn` and the send preview both ask it, so a preview
   * cannot drift from what the send then does. `turn/start` switches the
   * model, effort, approval policy and reviewer, and plan mode, for the turn
   * and the ones after it, so those never need a new process. What does:
   * an edit (the session now points at a rewound copy of the thread), another
   * working directory, or another sandbox (plan mode is read-only and Bypass
   * has none; a thread takes its sandbox when it starts or resumes, and
   * `turn/start`'s full `sandboxPolicy` would drop the user's own
   * `[sandbox_workspace_write]` settings).
   */
  const canContinueWith: CanContinueCodexWith = async (nextOptions, nextContext, resolveModel) => {
    // Mid-turn (one Codex started on its own): a `turn/start` would join it as a steer.
    if ((session.status !== 'held' && session.status !== 'idle') || !session.call || processEnded || codexTurnId) {
      return { ok: false, reason: 'unavailable' };
    }
    const nextThreadId = nextContext.resolveProviderSessionId(nextOptions.sessionId);
    if (nextOptions.resumeAnchorId || nextOptions.resumeFromScratch || (nextThreadId && session.threadId && nextThreadId !== session.threadId)) {
      return { ok: false, reason: 'edit' };
    }
    if (readWorkingDirectory(nextOptions) !== workingDirectory) {
      return { ok: false, reason: 'cwd' };
    }
    const nextPermissionMode = applySkipPermissionsSetting(nextOptions.permissionMode ?? 'default', nextOptions.toolsSettings);
    const nextPolicy = mapPermissionModeToCodexPolicy(nextPermissionMode);
    if (nextPolicy.sandbox !== threadSandbox) {
      return { ok: false, reason: 'permissionMode' };
    }
    const resolved = await resolveCodexTurnModel(nextOptions, nextContext, resolveModel);
    return { ok: true, permissionMode: nextPermissionMode, policy: nextPolicy, resolved };
  };

  /**
   * Takes the session's next turn into this process while it is held for
   * agents, rather than a new process replacing it: the agents keep running
   * and reporting onto their cards, as Claude's held CLI takes the next turn.
   * While the process is idle, the turn is what Codex kept its agents'
   * results for: it delivers them into the parent's thread.
   * Resolves to null when it cannot (canContinueWith says why); the caller
   * then lets the process go and starts a new one.
   */
  const continueTurn: ContinueCodexTurn = async ({ command: nextCommand, options: nextOptions, ws: nextWs, context: nextContext }) => {
    let verdict: Awaited<ReturnType<CanContinueCodexWith>>;
    try {
      verdict = await canContinueWith(nextOptions, nextContext, nextContext.resolveResumeModel);
    } catch (error) {
      console.warn('[Codex] The held process could not take the next turn; starting a new one:', error instanceof Error ? error.message : error);
      return null;
    }
    // The awaits above gave the hold time to end.
    if (!verdict.ok || (session.status !== 'held' && session.status !== 'idle') || !runTurnOnConnection) {
      return null;
    }

    if (ceilingTimer) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    // A turn of its own again: whether to hold is decided afresh at its end.
    session.status = 'running';
    session.heldSince = null;
    session.idleSince = null;
    session.turnId = null;
    session.turnEnded = false;
    // This turn is the one Codex kept the results for, and they reach the
    // thread during it; agents that finish while it runs are its own.
    agentResultsUnread = false;

    // From here the process streams to the new turn's writer, and every
    // closure above (approvals, questions, notifications) follows it.
    ws = nextWs;
    context = nextContext;
    turnOptions = nextOptions;
    sessionSummary = nextOptions.sessionSummary;
    permissionMode = verdict.permissionMode;
    policy = verdict.policy;
    if (capturedSessionId && typeof ws.setSessionId === 'function') {
      ws.setSessionId(capturedSessionId);
    }

    const turn = createCodexTurn(nextCommand, nextOptions, verdict.resolved);
    void runTurnOnConnection(turn);
    return { done: turn.done };
  };

  /** The agents still running, as background tasks, while the process is up. */
  session.listTasks = () => (processEnded ? [] : subagentsRef.current?.listRunningTasks() ?? []);

  /**
   * Stops one agent (`turn/interrupt` on its thread), the background-tasks
   * strip's ✕. The stop counts once Codex reports the agent's turn over;
   * otherwise this throws and the user hears it did not take.
   */
  session.stopTask = async (taskId, confirmMs) => {
    const agent = subagentsRef.current?.findRunning(taskId);
    const call = session.call;
    if (!agent || !call || processEnded) {
      return false;
    }
    if (!agent.agentThreadId || !agent.agentTurnId) {
      throw new Error(`Codex has not started agent "${taskId}" on a thread of its own yet, so it cannot be stopped on its own.`);
    }
    await call('turn/interrupt', { threadId: agent.agentThreadId, turnId: agent.agentTurnId });
    await waitForAgents(confirmMs, () => Boolean(subagentsRef.current?.findRunning(taskId)));
    if (subagentsRef.current?.findRunning(taskId)) {
      throw new Error(`Codex acknowledged the stop, but agent "${taskId}" is still running.`);
    }
    return true;
  };
  session.release = releaseHold;
  session.canContinueWith = canContinueWith;
  session.continueTurn = continueTurn;

  const firstTurn = createCodexTurn(command, options, {});
  currentTurn = firstTurn;
  let firstTurnStarted = false;

  const processDone = (async () => {
    try {
      // Resolved inside the run, so a lookup that fails is shown as the
      // run's error rather than ending it without a word.
      const resolved = await resolveCodexTurnModel(options, context);
      firstTurn.model = resolved.model;
      firstTurn.effort = resolved.effort;
      if (abortController.signal.aborted) {
        return;
      }

      await codexAppServer.connect(async ({ call, onNotification, onExit, pid }) => {
        session.processId = pid;
        session.call = call;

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

        // The agents this process's turns spawn: their cards and what they do.
        const subagents = new CodexLiveSubagents({
          sessionId: chatSessionId,
          itemRows: (item) => {
            const transformed = transformCodexThreadItem(item);
            return transformed ? context.normalizeMessage(transformed, chatSessionId()) : [];
          },
          send,
          onStatusChange: (status) => {
            if (session.status === 'held' && (status === 'completed' || status === 'failed')) {
              heldWorkCompleted = true;
              // Its parent's turn is over (none Codex started is running):
              // Codex keeps the result for the next one. A stopped agent's
              // end was asked for and leaves nothing worth keeping a process for.
              if (!codexTurnId) {
                agentResultsUnread = true;
              }
            }
            for (const check of [...agentWaiters]) {
              check();
            }
            scheduleSettleCheck();
          },
        });
        subagentsRef.current = subagents;

        const removeExitListener = onExit((reason) => {
          // Nothing can be held on a process that is gone.
          processEnded = true;
          streamingReply = null;
          replyStream.finish();
          if (currentTurn && !session.turnEnded) {
            currentTurn.rejectFinished(new Error(`Codex exited before the turn finished (${reason}).`));
          }
          endProcess();
        });

        const removeNotificationListener = onNotification((method, rawParams) => {
          const params = readObjectRecord(rawParams);
          if (session.status === 'held') {
            // Anything heard while held is activity: the ceiling measures silence.
            scheduleCeiling();
          }
          // Sub-agents run on threads of their own over the same connection;
          // only this thread's events are the chat's own rows, and a spawned
          // agent's go onto its card (anything else is dropped there).
          if (params && session.threadId && params.threadId !== session.threadId) {
            subagents.observeOtherThread(method, params);
            scheduleSettleCheck();
            return;
          }
          if (!params || !session.threadId) {
            return;
          }

          switch (method) {
            case 'turn/started': {
              const turnId = readOptionalString(readObjectRecord(params.turn)?.id) ?? null;
              if (session.status === 'idle') {
                // Codex started a turn of the parent on its own on the idle
                // process (none in 0.177.4): work again, held for like any.
                if (idleTimer) {
                  clearTimeout(idleTimer);
                  idleTimer = null;
                }
                session.status = 'held';
                session.idleSince = null;
                session.heldSince = Date.now();
                wasHeld = true;
                heldWorkCompleted = false;
                scheduleCeiling();
              }
              if (session.status === 'held') {
                // Codex started a turn of the parent on its own: relayed like
                // one of ours, and held for until it ends. It takes the
                // results Codex kept for the parent.
                codexTurnId = turnId ?? 'codex-turn';
                agentResultsUnread = false;
                scheduleSettleCheck();
                return;
              }
              session.turnId ??= turnId;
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
                scheduleSettleCheck();
                return;
              }
              // In-flight rows are worth showing only for what a user waits on —
              // a shell command, an MCP call and a pause. Everything else arrives whole.
              if (method === 'item/started' && !['commandExecution', 'mcpToolCall', 'sleep'].includes(item.type)) {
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
                if (processPromptIds.has(prompt.requestId) && prompt.serverRequestId === params.requestId) {
                  prompt.settle('resolved');
                }
              }
              return;
            }
            case 'turn/completed': {
              const turn = readObjectRecord(params.turn);
              const turnId = readOptionalString(turn?.id);
              if (codexTurnId && (turnId ?? 'codex-turn') === codexTurnId) {
                // The end of a turn Codex started while held.
                codexTurnId = null;
                streamingReply = null;
                replyStream.finish();
                if (turn?.status === 'failed') {
                  const message = readOptionalString(readObjectRecord(turn.error)?.message) ?? 'Codex reported the turn as failed.';
                  forward({ type: 'turn_failed', error: { message } });
                }
                scheduleSettleCheck();
                return;
              }
              // Only the turn this process is running (it may be stopping) ends here.
              if (session.status === 'held' || session.status === 'idle' || session.turnEnded || !currentTurn || currentTurn.reported) {
                return;
              }
              if (session.turnId && turnId && turnId !== session.turnId) {
                return;
              }
              session.turnEnded = true;
              streamingReply = null;
              replyStream.finish();
              if (turn?.status === 'failed' && currentTurn) {
                const message = readOptionalString(readObjectRecord(turn.error)?.message) ?? 'Codex reported the turn as failed.';
                currentTurn.terminalFailure = { message };
                currentTurn.errorSurfaced = true;
                forward({ type: 'turn_failed', error: { message } });
                notifyRunFailed({
                  userId: ws?.userId || null,
                  provider: PROVIDER,
                  sessionId: sessionId || capturedSessionId || null,
                  sessionName: sessionSummary,
                  error: currentTurn.terminalFailure,
                });
              }
              currentTurn?.resolveFinished();
              return;
            }
            default:
              return;
          }
        });

        session.interrupt = async () => {
          const waitAtMost = (promise: Promise<unknown>) => withTimeout(promise, INTERRUPT_GRACE_MS).catch(() => {});
          const turn = currentTurn;
          const interruptTurn = session.threadId && session.turnId && !session.turnEnded && session.status !== 'held'
            ? waitAtMost(call('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }))
            : Promise.resolve();
          // The agents go with the stop, as they would with the process.
          await Promise.all([interruptTurn, interruptAgents(call)]);
          if (turn && !session.turnEnded) {
            await waitAtMost(turn.finished);
          }
        };

        // The developer instructions are read once per process: a turn the
        // held process takes runs on the thread as it was started.
        let threadCollaborationMode: string | null = null;
        let threadModel: string | undefined;

        const startTurnRequest = async (turn: NonNullable<typeof currentTurn>) => {
          const threadId = session.threadId!;
          if (turn.isCompaction) {
            await call('thread/compact/start', { threadId });
            return;
          }
          const turnResult = readObjectRecord(await call('turn/start', {
            threadId,
            input: buildTurnInput(turn.command, turn.images, turn.files, workingDirectory),
            cwd: workingDirectory,
            approvalPolicy: policy.approvalPolicy,
            approvalsReviewer: policy.approvalsReviewer,
            ...(turn.model ? { model: turn.model } : {}),
            ...(turn.effort ? { effort: turn.effort } : {}),
            // Sent for a plan turn, and for the first turn after one: the
            // mode a turn sets carries over to the thread's later turns, so
            // a thread still in plan mode is switched back.
            ...(policy.collaborationMode || threadCollaborationMode === 'plan'
              ? {
                collaborationMode: {
                  mode: policy.collaborationMode ?? 'default',
                  settings: {
                    model: turn.model ?? threadModel ?? '',
                    reasoning_effort: turn.effort ?? null,
                    // null keeps Codex's built-in instructions for the mode.
                    developer_instructions: null,
                  },
                },
              }
              : {}),
          }));
          if (policy.collaborationMode || threadCollaborationMode === 'plan') {
            threadCollaborationMode = policy.collaborationMode ?? 'default';
          }
          session.turnId ??= readOptionalString(readObjectRecord(turnResult?.turn)?.id) ?? null;
        };

        runTurnOnConnection = async (turn) => {
          currentTurn = turn;
          let failure: unknown = null;
          try {
            if (!isAborted()) {
              await startTurnRequest(turn);
              await turn.finished;
            }
          } catch (error) {
            failure = error;
          }
          session.turnEnded = true;
          await finishTurn(turn, failure);
          afterTurn();
        };

        try {
          try {
            const threadSettings = {
              cwd: workingDirectory,
              approvalPolicy: policy.approvalPolicy,
              approvalsReviewer: policy.approvalsReviewer,
              sandbox: policy.sandbox,
              ...(firstTurn.model ? { model: firstTurn.model } : {}),
              // Lets the model ask the user (request_user_input) outside plan
              // mode, and tells it when to. Sent on every start and resume: the
              // app-server of each process starts from the config files alone.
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
            threadCollaborationMode = readOptionalString(readObjectRecord(threadResult?.collaborationMode)?.mode) ?? null;
            threadModel = readOptionalString(threadResult?.model);

            if (!capturedSessionId) {
              capturedSessionId = threadId;
              registerSession();
              if (ws.setSessionId && typeof ws.setSessionId === 'function') {
                ws.setSessionId(capturedSessionId);
              }
              send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: PROVIDER }));
            }
          } catch (error) {
            firstTurnStarted = true;
            session.turnEnded = true;
            await finishTurn(firstTurn, error);
            endProcess();
            return;
          }

          firstTurnStarted = true;
          await runTurnOnConnection(firstTurn);
          await processEnd;
        } finally {
          processEnded = true;
          // Whatever still runs dies with the process and will never report.
          subagents.markStopped();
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
        // Tags the app-server, the agents it runs and the commands they run
        // with this chat's app session, for the memory watchdog. Null only for
        // a caller without an app session; the provider thread id is not
        // known until after spawn.
        appSessionId: sessionId || null,
        // A process let go for a new one on the same thread is waited for:
        // both would write the thread's rollout.
        waitForExit: true,
      });
    } catch (error) {
      if (!firstTurn.reported) {
        session.turnEnded = true;
        await finishTurn(firstTurn, error);
      } else {
        console.warn('[Codex] The app-server ended with an error after its turn:', error instanceof Error ? error.message : error);
      }
    } finally {
      processEnded = true;
      endProcess();
      if (!firstTurnStarted && !firstTurn.reported) {
        // Stopped before the turn started: the chat gateway has reported it.
        firstTurn.reported = true;
        firstTurn.settleDone(null);
      }
      // A turn the process had not reported (it exited mid-turn) ends with it.
      if (currentTurn && !currentTurn.reported) {
        await finishTurn(currentTurn, new Error('Codex exited before the turn finished.'));
      }
      // Whatever the process still had open in the chat is gone with it.
      session.cancelPrompts(isAborted() ? 'aborted' : 'turn_ended');
      session.status = session.status === 'aborted' ? 'aborted' : 'completed';
      session.heldSince = null;
      session.idleSince = null;
      session.abortFinished = null;
      for (const check of [...agentWaiters]) {
        check();
      }
      const key = sessionKey();
      if (key) {
        // A page cached while the process was up still says `running` for an
        // agent that never reported back.
        sessionHistoryCache.invalidate(key);
        if (wasHeld) {
          announceBackgroundWorkEnded(key);
        }
      }
      resolveProcessExited();
    }
  })();

  // The process can outlive this run (kept idle); what goes wrong in its
  // wind-down is logged, never an unhandled rejection.
  processDone.catch((error: unknown) => {
    console.error('[Codex] The app-server wind-down failed:', error instanceof Error ? error.message : error);
  });

  let firstFailure: unknown = null;
  try {
    await firstTurn.done;
  } catch (error) {
    firstFailure = error;
  }
  // Like the Claude runtime's run, this one lasts as long as its process: a
  // turn that left agents running settles once they have. A process kept
  // idle for their unread results runs nothing, so the run settles then.
  await Promise.race([processDone, processIdle]);
  if (firstFailure) {
    throw firstFailure;
  }
}

/** Rejects when `promise` has not settled within `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms.`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Stops a running Codex turn: asks Codex to interrupt it and the agents it
 * still runs (so the transcripts record them as interrupted), waits briefly
 * for it to say so, then stops the CLI. A process only held for agents is let
 * go, which stops them the same way; so is one kept idle for their unread
 * results.
 * @param sessionId - Session ID to abort
 * @returns Whether a running turn (or a held or idle process) was found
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
  if ((session.status === 'held' || session.status === 'idle') && session.release) {
    await session.release();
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
 * it (none running, it has already ended, or the process is only held for
 * agents); the caller then sends it as a new turn, which the held process
 * takes (see `continueTurn`).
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
 * The app-server each session's turn, or hold for its agents, runs on, by the
 * session id it runs under; an idle one kept for their unread results too, as
 * it is still the session's process.
 */
function listCodexProcesses(): Array<{ sessionId: string; processIds: number[] }> {
  const processes: Array<{ sessionId: string; processIds: number[] }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    if ((session.status === 'running' || session.status === 'held' || session.status === 'idle') && session.processId) {
      processes.push({ sessionId, processIds: [session.processId] });
    }
  }
  return processes;
}

/**
 * Sessions whose app-server still runs agents they spawned, with those agents
 * as background tasks (task id = spawn call id), whether or not the turn that
 * spawned them has ended. After the turn it is the one place anything learns
 * the session is still busy: the chat run registry marked the run completed.
 */
function listCodexBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
  const work: Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    const tasks = session.listTasks();
    if (tasks.length > 0) {
      work.push({ sessionId, tasks });
    }
  }
  return work;
}

/** Sessions whose app-server is held open past its turn for agents, and since when. */
function listCodexHeldProcesses(): Array<{ sessionId: string; heldSince: number }> {
  const held: Array<{ sessionId: string; heldSince: number }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    if (session.status === 'held' && session.heldSince !== null) {
      held.push({ sessionId, heldSince: session.heldSince });
    }
  }
  return held;
}

/**
 * Sessions whose app-server is kept open, idle, after all its agents settled,
 * because Codex holds a result of theirs for the parent's next turn; and
 * since when. Not work: never in `listCodexHeldProcesses` or
 * `listCodexBackgroundWork`.
 */
function listCodexIdleProcesses(): Array<{ sessionId: string; idleSince: number }> {
  const idle: Array<{ sessionId: string; idleSince: number }> = [];
  for (const [sessionId, session] of activeCodexSessions) {
    if (session.status === 'idle' && session.idleSince !== null) {
      idle.push({ sessionId, idleSince: session.idleSince });
    }
  }
  return idle;
}

// A repeated ✕ joins the stop under way instead of interrupting again.
const pendingTaskStops = new Map<string, Promise<boolean>>();

/**
 * Stops one running agent of a session (its `turn/interrupt`), as the
 * background-tasks strip's ✕ and the plugin host API's `stopBackgroundTask`
 * do. Resolves false when the session has no live app-server or no running
 * agent by that id; rejects when the stop does not take.
 * @param sessionId - App session id
 * @param taskId - The agent's spawn call id, as `listCodexBackgroundWork` reports it
 * @param confirmMs - How long to wait for Codex to report the agent stopped
 */
function stopCodexTask(sessionId: string, taskId: string, confirmMs = 5000): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingTaskStops.get(key);
  if (pending) {
    return pending;
  }
  const session = activeCodexSessions.get(sessionId);
  const stop = (session?.stopTask ? session.stopTask(taskId, confirmMs) : Promise.resolve(false))
    .finally(() => pendingTaskStops.delete(key));
  pendingTaskStops.set(key, stop);
  return stop;
}

/**
 * Previews whether a turn run with `options` would stop the session's agents:
 * it does when the process holding them cannot take the turn, so a new
 * process replaces it. Asks the held process the same question `continueTurn`
 * asks when the turn is really run. For a process kept idle for the agents'
 * unread results, the same answer says the turn would lose those results
 * (`losesUnreadResults`): nothing runs to stop.
 */
async function wouldCodexSendStopBackgroundWork(
  sessionId: string,
  options: AnyRecord,
  context: ProviderRuntimeContext,
): Promise<SendBackgroundWorkImpact> {
  const session = activeCodexSessions.get(sessionId);
  if (!session || (session.status !== 'held' && session.status !== 'idle')) {
    return { stops: false };
  }
  const loses = session.status === 'idle' ? { losesUnreadResults: true } : {};
  if (!session.canContinueWith) {
    return { stops: true, reason: 'unavailable', ...loses };
  }
  try {
    const verdict = await session.canContinueWith(options, context, context.resolveResumeModel);
    return verdict.ok ? { stops: false } : { stops: true, reason: verdict.reason, ...loses };
  } catch (error) {
    // The real send would fail at the same lookup before taking the turn.
    console.warn('[Codex] Could not check whether the held process can take a turn:', error instanceof Error ? error.message : error);
    return { stops: true, reason: 'unavailable', ...loses };
  }
}

/**
 * Lets go of the app-server a session holds for its agents, stopping them, or
 * keeps idle for their unread results; a no-op when there is neither.
 */
function releaseCodexHeldProcess(sessionId: string): void {
  const session = activeCodexSessions.get(sessionId);
  if ((session?.status === 'held' || session?.status === 'idle') && session.release) {
    void session.release();
  }
}

// Told the session id when a process held open for agents ends; see
// onCodexBackgroundWorkEnded.
const backgroundWorkEndedListeners = new Set<(sessionId: string) => void>();

/**
 * Subscribes to the end of app-servers held open for agents, the one moment
 * that work is known to be over (the run's `complete` went out when its turn
 * ended, long before): when one ends, when one goes idle with the agents'
 * results unread (nothing runs from then on), and when an idle one ends.
 */
function onCodexBackgroundWorkEnded(listener: (sessionId: string) => void): () => void {
  backgroundWorkEndedListeners.add(listener);
  return () => {
    backgroundWorkEndedListeners.delete(listener);
  };
}

function announceBackgroundWorkEnded(sessionId: string) {
  for (const listener of backgroundWorkEndedListeners) {
    try {
      listener(sessionId);
    } catch (error) {
      console.error('[Codex] Background work listener failed:', error instanceof Error ? error.message : error);
    }
  }
}

/**
 * The Codex runtime facet. Used by the Codex provider wrapper, through which
 * providerRuntimeService runs chat turns, queued and scheduled messages and
 * /api/agent runs, steers messages into a running turn, answers side
 * questions, routes the chat's permission answers, and reports, stops and
 * releases the agents a process is held open for and the processes kept idle
 * for their unread results.
 */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  listProcesses: listCodexProcesses,
  listBackgroundWork: listCodexBackgroundWork,
  listHeldProcesses: listCodexHeldProcesses,
  listIdleProcesses: listCodexIdleProcesses,
  stopBackgroundTask: stopCodexTask,
  wouldStopBackgroundWork: wouldCodexSendStopBackgroundWork,
  onBackgroundWorkEnded: onCodexBackgroundWorkEnded,
  releaseHeldProcess: releaseCodexHeldProcess,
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
    if (session.status !== 'running' && session.status !== 'held' && session.status !== 'idle') {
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

/**
 * Stops every app-server the runtime still has up — running a turn, held for
 * agents, or kept idle for their unread results — when CloudCLI exits. The
 * shutdown handlers end with `process.exit`, which runs this synchronously:
 * each process is signalled at once rather than left to notice its closed
 * stdin. A shutdown keeps the in-flight rows of what it cuts off
 * (markServerShuttingDown), so this changes nothing a restart resumes.
 *
 * Registered on `process` 'exit' below; exported for the providers module's
 * tests (codex-background-hold), which cannot exit the test process.
 */
export function stopCodexAppServersOnExit(): void {
  for (const session of activeCodexSessions.values()) {
    if (session.status === 'running' || session.status === 'held' || session.status === 'idle') {
      session.abortController.abort();
    }
  }
}

process.on('exit', stopCodexAppServersOnExit);
