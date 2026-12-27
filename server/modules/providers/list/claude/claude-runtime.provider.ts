/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ElicitationRequest, ElicitationResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeAttachmentDescriptors,
  normalizeImageDescriptors,
  resolveImageAbsolutePath
} from '@/shared/image-attachments.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { listClaudeSessionInVsCode } from '@/modules/providers/list/claude/claude-vscode-listing.provider.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { isVsCodeSessionListingEnabled } from '@/modules/settings/index.js';
import { readClaudeConfiguredModel } from '@/modules/providers/list/claude/claude-configured-model.provider.js';
import { askClaudeSideQuestion } from '@/modules/providers/list/claude/claude-side-question.provider.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  describeBackgroundWaitNotice,
  describeWaitDuration,
} from '@/modules/providers/services/background-wait-notice.service.js';
import {
  getReportedClaudeContextWindow,
  rememberClaudeContextWindow,
  rememberClaudeContextWindows,
  resolveClaudeContextWindow,
} from '@/modules/providers/services/provider-token-usage.service.js';
import {
  buildAgentSessionEnv,
  createCompleteMessage,
  createNormalizedMessage,
  createStreamDeltaRelay,
  errorMessage,
  readWaitCeilingMs,
} from '@/shared/utils.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  BackgroundWorkStopReason,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SendBackgroundWorkImpact,
  SideQuestionRequest,
  SideQuestionSink,
  SideQuestionOutcome,
} from '@/shared/types.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`)
// infer as the only accepted types; this states the shape callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

type ClaudeQuery = ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;

/** The run's writer: the WebSocket writer adds a socket swap for reconnects. */
type ClaudeRuntimeWriter = ProviderRuntimeWriter & { updateWebSocket?(rawWs: unknown): void };

/**
 * Whether a held process can take a turn run with given options. On `ok`,
 * `nextSdkOptions` is that turn's mapped SDK options and `nextEffort` its effort choice; otherwise `reason` says
 * why a new process would have to replace it.
 */
type ContinueVerdict =
  | { ok: true; nextSdkOptions: AnyRecord; nextEffort: string | undefined }
  | { ok: false; reason: BackgroundWorkStopReason };

type CanContinueWith = (
  nextOptions: AnyRecord,
  resolveModel?: ProviderRuntimeContext['resolveResumeModel'],
) => Promise<ContinueVerdict>;

/** Hands a turn to a held process; null when it cannot take it. */
type ContinueTurn = (turn: {
  command: string;
  options: AnyRecord;
  ws: ClaudeRuntimeWriter;
}) => Promise<{ done: Promise<void> } | null>;

/** How a held process takes a new turn, and the check that decides whether it can. */
type TurnHandoff = {
  continueTurn: ContinueTurn;
  canContinueWith: CanContinueWith;
  /** When the process was last held open for background work (epoch ms); null while it is not held. */
  heldSince: () => number | null;
};

type ActiveSession = {
  instance: ClaudeQuery;
  startTime: number;
  status: 'active' | 'aborted';
  writer: ClaudeRuntimeWriter | null;
  releaseInput: (() => void) | null;
  continueTurn: ContinueTurn | null;
  canContinueWith: CanContinueWith | null;
  heldSince: (() => number | null) | null;
  // Set the moment `releaseInput` actually runs (idle ceiling, or the turn
  // ending with no background work left). A native side question writes
  // into that same stdin, and the SDK drops a write after it has been
  // released rather than erroring, so this flag is the only signal
  // `askSideQuestion` has to fall back to the read-only fork instead.
  inputReleased: boolean;
  // Count of `askSideQuestion` native calls currently in flight against
  // this entry's live query. Carried across the mid-run re-registration
  // below (same process, same question), reset only when superseded.
  pendingNativeSideQuestions: number;
  // Set when a release was requested (turn end, idle ceiling) while the
  // count above was still positive, so the last question to settle knows
  // to pick the deferred release back up.
  releaseDeferred: boolean;
  /**
   * Delivers a user message into the running turn (see steerClaudeSDKSession).
   * Resolves false once the turn has ended and the message can no longer join
   * it; the caller then falls back to an ordinary next turn.
   */
  steerInput: SteerInput | null;
  /** Takes back a steered message the CLI has not read yet (see cancelClaudeSDKSteer). */
  cancelSteer: CancelSteer | null;
  /** Takes back every unread message, so none runs as a turn after a Stop. */
  dropUnreadMessages: DropUnreadMessages | null;
  /** Stops the turn but not the background work beside it (see abortClaudeSDKSession). */
  interruptTurn: InterruptTurn | null;
};

/** What a steered message carries: its text, attachments, and the id it is tracked by. */
type SteerRequest = {
  command: string;
  images?: unknown;
  files?: unknown;
  messageId: string;
};

type SteerInput = (request: SteerRequest) => Promise<boolean>;

/** Takes back a steered message by its id; false once the CLI has read it. */
type CancelSteer = (messageId: string) => Promise<boolean>;

/** Takes back everything sent into the turn that the CLI has not read, before a Stop. */
type DropUnreadMessages = () => Promise<void>;

/** Ends the running turn and spares the process; false when that did not work out. */
type InterruptTurn = () => Promise<boolean>;

/** How a run's turn is written to and stopped while it goes, as one unit for addSession. */
type TurnInput = {
  steerInput: SteerInput;
  cancelSteer: CancelSteer;
  dropUnreadMessages: DropUnreadMessages;
  interruptTurn: InterruptTurn;
};

type ToolApprovalDecision = AnyRecord | null;

/** A pending approval's resolver, carrying the lookup fields getPendingApprovalsForSession reads. */
type ToolApprovalResolver = ((decision: ToolApprovalDecision) => void) & AnyRecord;

/**
 * A context-window reading. `used` is what the window holds; `total` is its size.
 */
type TokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
};

const activeSessions = new Map<string, ActiveSession>();
// Outstanding background tasks per live session, keyed like activeSessions. An
// entry lives exactly as long as the map entry it shadows: cleared when the
// session is removed, and reset when a newer run takes the key over.
const backgroundWork = createBackgroundWorkTracker();
const pendingToolApprovals = new Map<string, ToolApprovalResolver>();
// Sessions cancelled via abort-session. The abort handler already sent the
// terminal `complete` (aborted: true) to the client, so the run loop must not
// emit a second one when its generator winds down.
const abortedSessionIds = new Set<string>();
// Runs that have started but have no query yet, by session key: they are
// resolving the model, reading the MCP config and building the prompt, and
// nothing in activeSessions can be interrupted for them. A Stop pressed then
// (a brand-new chat's first turn, a queued turn the dispatcher just started)
// flags the run here, and it gives up before it spawns the CLI. Without this
// the stop was reported while the turn went on starting and then ran in full.
const startingRuns = new Map<string, { aborted: boolean }>();
// Query instances interrupted because a newer run took over their session id
// (see addSession). Their run loops must stay silent on wind-down: the map
// entry, the abort flag, and all client-facing events belong to the new run.
const supersededInstances = new WeakSet<ClaudeQuery>();
// Told the session id when a process held open for background work ends; see
// onClaudeSDKBackgroundWorkEnded.
const backgroundWorkEndedListeners = new Set<(sessionId: string) => void>();

// How long Stop waits for the CLI to end an interrupted turn before it ends
// the whole process instead.
const INTERRUPT_CONFIRM_MS = 5_000;

const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10) || 55000;

// How long background work is allowed to keep running after a turn ends. This drives
// two halves of the same behaviour:
//
//  1. Passed to the spawned CLI as CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, which is how
//     long it waits for still-running background *agents* before killing them.
//  2. A backstop on how long we hold the SDK's stdin open after a turn's `result`.
//     The SDK closes stdin as soon as a turn ends, and the CLI reads that EOF as
//     "print wind-down" — killing background *shells* after a short grace period,
//     which the ceiling above does not cover. Holding stdin open also lets the CLI
//     push follow-up turns (background-task completions, Monitor notifications,
//     scheduled wake-ups).
//
// The hold normally ends long before this: a turn with nothing outstanding closes
// stdin immediately, background work releases it as soon as it reports back, and a
// new turn supersedes the previous hold. This ceiling only catches background work
// that never reports at all, so an abandoned session cannot leak a CLI process
// forever. The timer resets on every message, so it measures silence, not total time.
//
// Background tasks the stream reports as still running (subagents, backgrounded
// shells) are never cut by it: while the tracker lists any, the countdown re-arms
// instead of releasing, because silence is normal for an agent waiting on a long
// job. The ceiling only ends holds for work nothing reports on (Monitor,
// ScheduleWakeup, CronCreate) once it has been quiet this long.
//
// Self-hosters set it with CLAUDE_BG_WAIT_CEILING_MS (milliseconds; 0 = no
// ceiling). The default of 6 hours outlasts ScheduleWakeup's one-hour maximum and
// hour-scale Monitors, which the old 30-minute value cut short.
export const BG_WAIT_CEILING_MS = readBgWaitCeilingMs(process.env.CLAUDE_BG_WAIT_CEILING_MS);

/**
 * Parses CLAUDE_BG_WAIT_CEILING_MS (see readWaitCeilingMs, shared with the
 * Codex runtime's CODEX_BG_WAIT_CEILING_MS). Unset, blank or invalid values
 * fall back to 6 hours; 0 turns the ceiling off; values past what setTimeout
 * can hold are clamped to it. Exported for the provider's tests.
 */
export function readBgWaitCeilingMs(raw: string | undefined): number {
  return readWaitCeilingMs(raw, 'CLAUDE_BG_WAIT_CEILING_MS');
}

// How long a turn that ended with steered messages still unread waits for the
// follow-up turn the CLI runs them in, before giving up and ending the run.
// That turn normally starts within milliseconds of the `result`; this only
// bounds a CLI that dropped them, so the session is not left processing.
const STEER_FOLLOW_UP_GRACE_MS = 30 * 1000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

// An MCP server's request for input travels as a permission request under this
// name. It is not a tool the model can call: the name routes the request to the
// client's McpElicitation panel and keys it in the pending-approval list, so a
// page refresh replays it like any other prompt.
const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/**
 * Turns the client's answer to an McpElicitation request into the MCP result.
 * The panel accepts with `updatedInput.content` and declines with a denial. No
 * answer at all (an abort, a closed run) is `cancel`, never an invented accept.
 */
function toElicitationResult(decision: ToolApprovalDecision, mode: ElicitationRequest['mode']): ElicitationResult {
  if (!decision || decision.cancelled) {
    return { action: 'cancel' };
  }
  if (!decision.allow) {
    return { action: 'decline' };
  }
  // A URL request is accepted without content: accepting is consent to open
  // the page, and the server learns the outcome from the page itself.
  if (mode === 'url') {
    return { action: 'accept' };
  }
  const content = (decision.updatedInput as AnyRecord | undefined)?.content;
  const fields: Record<string, string | number | boolean | string[]> = {};
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    for (const [key, value] of Object.entries(content as AnyRecord)) {
      // Form fields are flat primitives, or string lists for multi-select.
      const isPrimitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (isPrimitive || isStringList) {
        fields[key] = value as string | number | boolean | string[];
      }
    }
  }
  return { action: 'accept', content: fields };
}

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

function resolveClaudeEffort(
  model: string,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS,
): string | undefined {
  // A session can record the full id (`claude-opus-5-5`) its alias resolves to.
  const options = modelsDefinition?.OPTIONS || [];
  const selectedModel = options.find((option) => option.value === model)
    || options.find((option) => option.resolvesTo === model)
    || null;
  const allowedEfforts = selectedModel?.effort?.values
    ?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 * @param {Object} sdkOptions - SDK options being built
 * @param {string|undefined} resolvedEffort - Catalog-validated effort selection
 */
function applyClaudeEffort(sdkOptions: AnyRecord, resolvedEffort: string | undefined) {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings || {}),
    ultracode: true,
    enableWorkflows: true
  };
}

/**
 * The settings that move a live process from one effort choice to another, as
 * `applyClaudeEffort` sets them at the start; no choice is the model's default.
 */
function liveEffortSettings(
  resolvedEffort: string | undefined,
  previousEffort: string | undefined,
): AnyRecord {
  if (resolvedEffort === CLAUDE_ULTRACODE_EFFORT) {
    return { effortLevel: ULTRACODE_SDK_EFFORT, ultracode: true, enableWorkflows: true };
  }
  return {
    effortLevel: resolvedEffort ?? null,
    // Ultracode runs at an effort level that can also be chosen without it, so
    // leaving it has to be said.
    ...(previousEffort === CLAUDE_ULTRACODE_EFFORT ? { ultracode: false, enableWorkflows: null } : {}),
  };
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

type ToolApprovalWaitOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  onCancel?: (reason: string) => void;
  metadata?: AnyRecord;
};

function waitForToolApproval(requestId: string, options: ToolApprovalWaitOptions = {}): Promise<ToolApprovalDecision> {
  const { timeoutMs = TOOL_APPROVAL_TIMEOUT_MS, signal, onCancel, metadata } = options;

  return new Promise<ToolApprovalDecision>(resolve => {
    let settled = false;

    const finalize = (decision: ToolApprovalDecision) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver: ToolApprovalResolver = (decision) => {
      finalize(decision);
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

function resolveToolApproval(requestId: string, decision: ToolApprovalDecision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (resolver) {
    resolver(decision);
  }
}

/**
 * Shell syntax that runs, chains, substitutes or redirects to something other
 * than the command a `Bash(<prefix>:*)` rule names: `;`, `&`/`&&`, `|`/`||`,
 * backticks, `$(`/`<(`/`>(`, redirections and line breaks. An allow rule never
 * covers a command containing any of it; the user is asked instead.
 */
const SHELL_CONTROL_SYNTAX = /[;&|`<>\n\r]|\$\(/;

/** Splits a command at the shell syntax that starts another command, so a deny rule sees each one. */
const SHELL_COMMAND_BOUNDARY = /[;&|`\n\r(){}!]/;

/** Collapses runs of spaces/tabs the way the Claude CLI's matcher does, so `git\tstatus` reads `git status`. */
function normalizeShellWhitespace(command: string): string {
  return command.replace(/[ \t]+/g, ' ').trim();
}

/** True when `command` is `prefix` itself or `prefix` followed by arguments (the CLI's word-boundary rule). */
function commandHasPrefix(command: string, prefix: string): boolean {
  const normalizedCommand = normalizeShellWhitespace(command);
  const normalizedPrefix = normalizeShellWhitespace(prefix);
  if (!normalizedPrefix) {
    return false;
  }
  return normalizedCommand === normalizedPrefix || normalizedCommand.startsWith(`${normalizedPrefix} `);
}

function readBashCommand(input: unknown): string {
  if (typeof input === 'string') {
    return input.trim();
  }
  if (input && typeof input === 'object' && typeof (input as AnyRecord).command === 'string') {
    return (input as AnyRecord).command.trim();
  }
  return '';
}

/**
 * Match stored permission entries against a tool + input combo.
 * Supports exact tool names and the `Bash(<prefix>:*)` shorthand the UI
 * writes, with the Claude CLI's semantics: the prefix must end at a word
 * boundary (`Bash(git status:*)` covers `git status -s`, not `git status-x`).
 *
 * `purpose` decides how a compound command is read, erring toward asking:
 * - 'allow': a command with shell control syntax (chaining, substitution,
 *   redirection, newlines) never matches, so it falls through to a prompt.
 * - 'deny': the command matches when any command in the chain does, so
 *   `git status; rm -rf x` is still caught by `Bash(rm:*)`.
 */
function matchesToolPermission(entry: string, toolName: string, input: unknown, purpose: 'allow' | 'deny') {
  if (!entry || !toolName) {
    return false;
  }

  if (entry === toolName) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const rulePrefix = bashMatch[1];
    const command = readBashCommand(input);
    if (!command) {
      return false;
    }

    if (purpose === 'deny') {
      return command
        .split(SHELL_COMMAND_BOUNDARY)
        .some((subcommand) => commandHasPrefix(subcommand, rulePrefix));
    }

    if (SHELL_CONTROL_SYNTAX.test(command)) {
      return false;
    }
    return commandHasPrefix(command, rulePrefix);
  }

  return false;
}

/**
 * Environment for the spawned CLI. Forwards all host env vars (e.g. ANTHROPIC_BASE_URL);
 * since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
 *
 * Claude Code turns the Artifact tools off for SDK-driven sessions unless
 * CLAUDE_CODE_ARTIFACT is set, so a session continued from this UI would lose them.
 * Default it on; a host value (e.g. CLAUDE_CODE_ARTIFACT=0) still wins.
 *
 * The entrypoint is written into the transcript, and the VS Code Claude Code
 * panel hides only the SDK ones (sdk-ts, sdk-py, sdk-cli). So it follows
 * "Show these sessions in VS Code": `claudecodeui` lists the session there,
 * and the SDK's own `sdk-ts` keeps it out. A host value still wins.
 *
 * The CLI, and every tool it starts, is tagged with the app session it works
 * for (`CLOUDCLI_SESSION_ID`, see buildAgentSessionEnv), so the memory
 * watchdog can tell which session a runaway process belongs to. The tag wins
 * over a host value: a CloudCLI started from inside an agent session inherits
 * the outer session's tag, and its own sessions must not be reported as that one.
 *
 * @param {NodeJS.ProcessEnv} [hostEnv] - Environment to forward, `process.env` by default
 * @param {{ listedInVsCode?: boolean, appSessionId?: string | null }} [options] - Whether the session should appear in VS Code, and the app session the CLI works for
 * @returns {NodeJS.ProcessEnv} Environment for the spawned CLI
 */
export function buildClaudeSdkEnv(
  hostEnv: NodeJS.ProcessEnv = process.env,
  { listedInVsCode = false, appSessionId = null }: { listedInVsCode?: boolean; appSessionId?: string | null } = {},
): NodeJS.ProcessEnv {
  return {
    CLAUDE_CODE_ARTIFACT: '1',
    CLAUDE_CODE_ENTRYPOINT: listedInVsCode ? 'claudecodeui' : 'sdk-ts',
    ...hostEnv,
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BG_WAIT_CEILING_MS),
    ...buildAgentSessionEnv(appSessionId, 'claude'),
  };
}

/**
 * Why Claude Code would refuse this run's Bypass Permissions, or null.
 *
 * The CLI exits ("--dangerously-skip-permissions cannot be used with
 * root/sudo privileges") when it runs as root, unless IS_SANDBOX=1 or its own
 * bubblewrap sandbox says the machine is isolated. The run is refused here
 * first, with the way out, instead of surfacing "exited with code 1".
 * IS_SANDBOX is never set by CloudCLI: it asserts that the host is a
 * throwaway sandbox, which only the operator can know. A value the operator
 * set reaches the CLI through `buildClaudeSdkEnv`.
 *
 * Exported for the runtime tests.
 */
export function readClaudeBypassRootRefusal(sdkOptions: AnyRecord): string | null {
  if (sdkOptions.permissionMode !== 'bypassPermissions') {
    return null;
  }
  if (process.platform === 'win32' || typeof process.getuid !== 'function' || process.getuid() !== 0) {
    return null;
  }
  const env: NodeJS.ProcessEnv = sdkOptions.env ?? process.env;
  const bubblewrap = env.CLAUDE_CODE_BUBBLEWRAP?.trim().toLowerCase();
  if (env.IS_SANDBOX === '1' || (bubblewrap && !['0', 'false', 'no', 'off'].includes(bubblewrap))) {
    return null;
  }
  return 'Bypass Permissions is not available because CloudCLI is running as root, and Claude Code '
    + 'refuses to skip permission checks with root privileges. Choose another permission mode, or: '
    + 'run CloudCLI as a normal user; or, only if CloudCLI runs in an isolated container or sandbox, '
    + 'set IS_SANDBOX=1 in CloudCLI\'s environment and restart it.';
}

export function mapCliOptionsToSDK(options: AnyRecord = {}) {
  const {
    providerSessionId, cwd, toolsSettings, permissionMode, effort, resumeAnchorId, resumeFromScratch, enforcePermissionMode,
  } = options;

  const sdkOptions: AnyRecord = {};

  // `sessionId` is the app session id every caller (chat, queue, /api/agent) passes.
  sdkOptions.env = buildClaudeSdkEnv(process.env, {
    listedInVsCode: Boolean(options.listInVsCode),
    appSessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
  });

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  // A chat turn's 'default' means "whatever the user's settings say", so it is left unset and the SDK applies
  // permissions.defaultMode. A caller that explicitly asked for a mode (the Agent API) gets exactly that mode,
  // including 'default', so a user-level bypass setting cannot silently skip the approvals it asked for.
  if (permissionMode && (permissionMode !== 'default' || enforcePermissionMode === true)) {
    sdkOptions.permissionMode = permissionMode;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  if (settings.skipPermissions && permissionMode !== 'plan') {
    sdkOptions.permissionMode = 'bypassPermissions';
  }

  let allowedTools = [...(settings.allowedTools || [])];

  if (permissionMode === 'plan') {
    const planModeTools = ['Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch'];
    for (const tool of planModeTools) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  // "Default" in the picker means the CLI's own default, and that is the model
  // the user configured for it when there is one. Passing the alias itself
  // would override that model with the account's default.
  const selectedModel = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;
  sdkOptions.model = selectedModel === CLAUDE_PREDEFINED_MODELS.DEFAULT && options.configuredModel
    ? options.configuredModel
    : selectedModel;

  // The effort levels are the picked option's: a configured model is not in the catalog.
  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    selectedModel,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code'
  };

  sdkOptions.settingSources = ['project', 'user', 'local'];

  // Token deltas (`stream_event` messages) next to the whole messages, so a
  // reply is shown while it is written rather than when its block is done.
  sdkOptions.includePartialMessages = true;

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  return sdkOptions;
}

/**
 * Adds a session to the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {Object} queryInstance - SDK query instance
 * @param {Object} writer - WebSocket writer for reconnect support
 * @param {Function} releaseInput - Closes the held stdin stream so the CLI can exit
 * @param {{ continueTurn: Function, canContinueWith: Function }|null} turnHandoff - How this
 *   process takes a new turn while it is held (`continueTurn`), and the check
 *   that decides whether it can (`canContinueWith`); see queryClaudeSDK
 * @param {Object} turnInput - How the running turn is written to and stopped
 *   (`steerInput`, `cancelSteer`, `dropUnreadMessages`, `interruptTurn`)
 */
function addSession(
  sessionId: string,
  queryInstance: ClaudeQuery,
  writer: ClaudeRuntimeWriter | null = null,
  releaseInput: (() => void) | null = null,
  turnHandoff: TurnHandoff | null = null,
  turnInput: TurnInput | null = null,
) {
  const existing = activeSessions.get(sessionId);
  // A different live instance under the same key means an earlier run was
  // superseded without being stopped (e.g. an abort that raced run setup and
  // found nothing to interrupt). Overwriting it here would strand its
  // generator forever — this map entry is the only handle for interrupting
  // it. Stop it directly rather than via abortClaudeSDKSession, whose
  // session-keyed abortedSessionIds flag would be consumed by the new run
  // and suppress its terminal `complete`.
  const superseding = Boolean(
    existing && existing.status === 'active' && existing.instance && existing.instance !== queryInstance
  );
  if (superseding && existing) {
    supersededInstances.add(existing.instance);
    Promise.resolve()
      .then(() => existing.instance.interrupt())
      .catch((error) => {
        console.error(`Error interrupting superseded run for session ${sessionId}:`, error?.message || error);
      });
    existing.releaseInput?.();
    // Whatever the superseded process had outstanding dies with it and will
    // never report, so the new run starts from an empty task set.
    backgroundWork.clear(sessionId);
  }
  const carried = superseding ? null : existing;
  const sessionEntry: ActiveSession = {
    instance: queryInstance,
    startTime: carried?.startTime || Date.now(),
    status: 'active',
    writer,
    // Set the moment `releaseInput` actually runs (idle ceiling, or the turn
    // ending with no background work left). A native side question writes
    // into that same stdin, and the SDK drops a write after it has been
    // released rather than erroring, so this flag is the only signal
    // `askSideQuestion` has to fall back to the read-only fork instead.
    inputReleased: false,
    releaseInput: null,
    // Count of `askSideQuestion` native calls currently in flight against
    // this entry's live query. Carried across the mid-run re-registration
    // below (same process, same question), reset only when superseded.
    pendingNativeSideQuestions: carried?.pendingNativeSideQuestions || 0,
    // Set when a release was requested (turn end, idle ceiling) while the
    // count above was still positive, so the last question to settle knows
    // to pick the deferred release back up.
    releaseDeferred: carried?.releaseDeferred || false,
    // Re-registered mid-run once the provider session id lands; keep the
    // turn handoff, the steer entry point and the closer below.
    continueTurn: turnHandoff?.continueTurn || carried?.continueTurn || null,
    canContinueWith: turnHandoff?.canContinueWith || carried?.canContinueWith || null,
    heldSince: turnHandoff?.heldSince || carried?.heldSince || null,
    steerInput: turnInput?.steerInput || carried?.steerInput || null,
    cancelSteer: turnInput?.cancelSteer || carried?.cancelSteer || null,
    dropUnreadMessages: turnInput?.dropUnreadMessages || carried?.dropUnreadMessages || null,
    interruptTurn: turnInput?.interruptTurn || carried?.interruptTurn || null,
  };
  // Re-registered mid-run once the provider session id lands; keep the closer.
  const effectiveReleaseInput = releaseInput || carried?.releaseInput || null;
  sessionEntry.releaseInput = effectiveReleaseInput
    ? () => {
      sessionEntry.inputReleased = true;
      effectiveReleaseInput();
    }
    : null;
  activeSessions.set(sessionId, sessionEntry);
  // The history reader reports a background agent as running or stopped by
  // whether this entry exists, and the cached history does not see this map.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Lets go of the process an earlier run left holding a session open, so the
 * next turn can take the session over.
 *
 * Closing stdin is not enough on its own: the CLI's wind-down waits for the
 * background agents the process still has going — for up to the ceiling it
 * was started with (BG_WAIT_CEILING_MS) — so an abandoned process with an
 * agent outstanding would run next to the process that replaced it for as
 * long as the agent does, both appending to the same session file. Stop the
 * tasks first, while stdin is still open: the SDK drops control requests
 * written after stdin has ended, which is also why the interrupt a later
 * supersede sends to this process cannot do the job.
 *
 * The stops are not awaited — each request is written to the CLI before this
 * returns, and a reply is only missing when the process has already gone.
 * @param {string} sessionId - Session identifier
 */
function releaseHeldSession(sessionId: string) {
  const held = getSession(sessionId);
  if (!held) {
    return;
  }
  for (const task of backgroundWork.outstanding(sessionId)) {
    // A stop that cannot be delivered changes nothing about what happens
    // next: the process is on its way out either way. Guard the synchronous
    // call too, so a failing stop can never skip the release below.
    try {
      Promise.resolve(held.instance?.stopTask?.(task.taskId)).catch(() => {});
    } catch {
      // Same as a rejected stop.
    }
  }
  held.releaseInput?.();
}

/**
 * Removes a session from the active sessions map
 * @param {string} sessionId - Session identifier
 */
function removeSession(sessionId: string) {
  activeSessions.delete(sessionId);
  // No process, no background work: anything still tracked was killed with it.
  backgroundWork.clear(sessionId);
  // See addSession: a page cached while the process was up still says
  // `running` for any agent that never reported back.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Gets a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @returns {Object|undefined} Session data or undefined
 */
function getSession(sessionId: string) {
  return activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getAllSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage: AnyRecord): AnyRecord {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPromptEcho(message: AnyRecord | null | undefined) {
  return Boolean(message?.parentToolUseId) && message?.role === 'user' && message?.kind === 'text';
}

function readNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The window a budget is measured against: the one the SDK reported for this
 * session's model when known, else `resolveClaudeContextWindow` for the model
 * that served the request (a window reported for that model id by any session,
 * then the CONTEXT_WINDOW setting, then a per-model guess).
 * @param {number|null|undefined} reportedContextWindow - SDK-reported window for the session's model
 * @param {string|null} model - Model that served the request
 * @param {number} promptTokens - The request's whole prompt, for the guess
 * @returns {number} Context window in tokens
 */
function resolveContextWindow(
  reportedContextWindow: number | null | undefined,
  model: string | null,
  promptTokens: number,
): number {
  if (typeof reportedContextWindow === 'number' && Number.isFinite(reportedContextWindow) && reportedContextWindow > 0) {
    return reportedContextWindow;
  }
  return resolveClaudeContextWindow(model, promptTokens);
}

/**
 * Reads the context window the SDK measured for the model that served a turn.
 *
 * `result.modelUsage` has one entry per model the turn billed, subagents'
 * included, so the entry has to be the main thread's model. Its key is the id
 * the CLI requested, which for a 1M variant carries a `[1m]` suffix that the
 * assistant rows' `message.model` lacks (`claude-sonnet-5-5[1m]` vs
 * `claude-sonnet-5-5`); newer CLIs also state the bare id as `canonicalModel`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {string|null} mainModel - `message.model` of the turn's main-thread assistant rows
 * @returns {number|null} The reported window, or null when there is none
 */
function readReportedContextWindow(sdkMessage: AnyRecord, mainModel: string | null): number | null {
  const modelUsage = sdkMessage?.type === 'result' ? sdkMessage.modelUsage : null;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const reported = Object.entries(modelUsage as Record<string, AnyRecord>).filter(
    ([, modelData]) => modelData && typeof modelData === 'object' && readNumber(modelData.contextWindow) > 0
  );
  const exactMatch = reported.find(([modelKey]) => modelKey === mainModel);
  const variantMatch = reported.find(([modelKey, modelData]) => (
    Boolean(mainModel)
    && (modelData.canonicalModel === mainModel || modelKey.replace(/\[[^\]]*\]$/, '') === mainModel)
  ));
  // A turn that billed a single model was served by it, whatever it is called.
  const entry = exactMatch ?? variantMatch ?? (reported.length === 1 ? reported[0] : null);
  return entry ? readNumber(entry[1].contextWindow) : null;
}

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment.
 * @param {Object} messageUsage - Anthropic usage payload
 * @param {string|null} [model] - Model that served the request, for its context window
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget} Token budget object
 */
function buildTokenBudget(
  messageUsage: AnyRecord,
  model: string | null = null,
  reportedContextWindow: number | null = null,
): TokenBudget {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  const contextWindow = resolveContextWindow(reportedContextWindow, model, inputTokens);

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Only assistant messages describe the context window: each one reports the
 * prompt its own request carried. The turn-ending `result` is deliberately not
 * a source here — see `extractCumulativeTokenBudget`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  const message = sdkMessage as AnyRecord;
  if (message.parent_tool_use_id) {
    return null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (message.type !== 'assistant') {
    return null;
  }

  const messageUsage = message.message?.usage;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage, message.message?.model ?? null, reportedContextWindow);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractCumulativeTokenBudget(rawMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  const sdkMessage = rawMessage as AnyRecord | null;
  if (!sdkMessage || typeof sdkMessage !== 'object' || sdkMessage.type !== 'result') {
    return null;
  }

  if (sdkMessage.usage && typeof sdkMessage.usage === 'object') {
    const models = sdkMessage.modelUsage && typeof sdkMessage.modelUsage === 'object'
      ? Object.keys(sdkMessage.modelUsage)
      : [];
    return buildTokenBudget(sdkMessage.usage, models[0] ?? null, reportedContextWindow);
  }

  if (!sdkMessage.modelUsage || typeof sdkMessage.modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(sdkMessage.modelUsage)[0];
  const modelData = sdkMessage.modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  const contextWindow = readNumber(reportedContextWindow)
    || readNumber(modelData.contextWindow)
    || resolveClaudeContextWindow(modelKey, inputTokens);

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

// Tool calls that leave work running past the end of a turn. Bash and Agent only
// count when they are backgrounded; the rest defer or watch work by nature.
// Workflow belongs here rather than in a branch of its own: its input schema has
// no foreground option at all, so every call returns a task id immediately and
// reports back in a later turn.
const DEFERRED_WORK_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'TaskCreate', 'Workflow']);

/**
 * Detects tool calls that keep working after the turn's `result` arrives.
 *
 * Only turns that start background work need their CLI process held open; every
 * other turn can let it exit immediately, as it did before the hold existed.
 *
 * Used by the providers module's tests, which pin the tool matching directly:
 * the alternative is driving a whole SDK run to observe whether stdin was held,
 * and the cost of getting this wrong is silently killed background work.
 *
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean} True when the message launches work that outlives the turn
 */
export function startsBackgroundWork(sdkMessage: AnyRecord | null | undefined) {
  const content = sdkMessage?.message?.content;
  if (!Array.isArray(content)) {
    return false;
  }

  return content.some((block: AnyRecord | null) => {
    if (block?.type !== 'tool_use') {
      return false;
    }
    if (block.name === 'Bash') {
      return block.input?.run_in_background === true;
    }
    // A backgrounded subagent outlives the turn exactly like a backgrounded
    // Bash does, so the process has to be held open for it to report back.
    // Agents background by default — `run_in_background` is optional and only
    // an explicit `false` opts out — hence `!== false` rather than `=== true`.
    // A foreground agent must stay out of DEFERRED_WORK_TOOLS: it never pushes
    // a follow-up turn, so it would pin the process for the full ceiling.
    if (block.name === 'Agent') {
      return block.input?.run_in_background !== false;
    }
    return DEFERRED_WORK_TOOLS.has(block.name);
  });
}

// `task_updated` patch statuses after which a task is gone for good. `pending`,
// `running` and `paused` are still outstanding; `killed` is what the CLI
// writes when it stops a task itself (the task notification spells it
// `stopped`).
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed']);

/**
 * Tracks the background tasks each live session still has outstanding, folded
 * from the `system` task events the SDK stream already carries.
 *
 * `startsBackgroundWork` above only knows that a turn *launched* something
 * lasting; this knows what is still running and which task ids it answers to,
 * which is what the running-sessions list and a stop request need once the
 * turn's `result` has gone out and nothing else remembers the session is busy.
 *
 * Verified against a real query (SDK 0.3.165): `task_started` carries
 * `task_id`, `tool_use_id`, `task_type` and `description` for every agent,
 * workflow and backgrounded command (a foreground Bash emits nothing);
 * `task_notification` settles a task with any status; `task_updated` carries
 * only `task_id` and a patch, and is terminal when the patch's `status` is.
 * Housekeeping tasks the CLI starts on its own have no `tool_use_id` and are
 * not tracked — nothing in the transcript could show them.
 *
 * Exported so the folding can be driven with the four event shapes directly;
 * the runtime keeps one instance keyed like `activeSessions`.
 *
 */
export function createBackgroundWorkTracker() {
  const sessions = new Map<string, Map<string, BackgroundTaskSummary>>();
  /**
   * Tool-use ids the session's own turns issued. A task started for a call an
   * agent made inside its own transcript — a workflow agent's backgrounded
   * command, say — reaches this stream too, and nothing in the parent
   * transcript could show it; it is kept for stopping but flagged `nested`.
   */
  const ownToolUseIds = new Map<string, Set<string>>();

  const remove = (sessionKey: string, taskId: string) => {
    const tasks = sessions.get(sessionKey);
    if (!tasks) {
      return;
    }
    tasks.delete(taskId);
    if (tasks.size === 0) {
      sessions.delete(sessionKey);
    }
  };

  return {
    apply(sessionKey: string, message: AnyRecord | null | undefined) {
      if (message?.type === 'assistant' && !message.parent_tool_use_id) {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_use' && typeof block.id === 'string') {
              let ids = ownToolUseIds.get(sessionKey);
              if (!ids) {
                ids = new Set<string>();
                ownToolUseIds.set(sessionKey, ids);
              }
              ids.add(block.id);
            }
          }
        }
        return;
      }
      if (message?.type !== 'system' || typeof message.task_id !== 'string') {
        return;
      }
      switch (message.subtype) {
        case 'task_started': {
          if (typeof message.tool_use_id !== 'string') {
            return;
          }
          const task: BackgroundTaskSummary = {
            taskId: message.task_id,
            toolUseId: message.tool_use_id,
            taskType: message.task_type,
            description: message.description,
            startedAt: Date.now()
          };
          if (typeof message.workflow_name === 'string') {
            task.workflowName = message.workflow_name;
          }
          if (!ownToolUseIds.get(sessionKey)?.has(message.tool_use_id)) {
            task.nested = true;
          }
          let tasks = sessions.get(sessionKey);
          if (!tasks) {
            tasks = new Map<string, BackgroundTaskSummary>();
            sessions.set(sessionKey, tasks);
          }
          tasks.set(task.taskId, task);
          return;
        }
        case 'task_notification':
          remove(sessionKey, message.task_id);
          return;
        case 'task_updated':
          if (TERMINAL_TASK_STATUSES.has(message.patch?.status)) {
            remove(sessionKey, message.task_id);
          }
          return;
        default:
      }
    },

    hasOutstanding(sessionKey: string) {
      return sessions.has(sessionKey);
    },

    has(sessionKey: string, taskId: string) {
      return Boolean(sessions.get(sessionKey)?.has(taskId));
    },

    outstanding(sessionKey: string): BackgroundTaskSummary[] {
      return Array.from(sessions.get(sessionKey)?.values() ?? []);
    },

    clear(sessionKey: string) {
      sessions.delete(sessionKey);
      ownToolUseIds.delete(sessionKey);
    },

    list() {
      return Array.from(sessions, ([sessionId, tasks]) => ({
        sessionId,
        tasks: Array.from(tasks.values())
      }));
    }
  };
}

/**
 * Records the files a turn's prompt lists in its `<files_input>` block as
 * absolute paths, so that reading them needs no permission prompt. The user
 * attached them to the message (a long paste goes as `Pasted text.txt`), and
 * the gateway has already narrowed them to the upload store, but the store is
 * outside the project, where Claude Code asks before every Read.
 */
function rememberAttachedFiles(attachedFilePaths: Set<string>, files: unknown, cwd: string | undefined): void {
  for (const descriptor of normalizeAttachmentDescriptors(files)) {
    attachedFilePaths.add(path.resolve(resolveImageAbsolutePath(cwd, descriptor.path)));
  }
}

/**
 * Whether a tool call is the Read tool reading one of the files the user
 * attached to this run (see rememberAttachedFiles). Nothing else is matched:
 * any other tool, or a Read of any other path, asks as before.
 */
function isReadOfAttachedFile(toolName: string, input: unknown, attachedFilePaths: Set<string>): boolean {
  if (toolName !== 'Read' || !input || typeof input !== 'object') {
    return false;
  }
  const filePath = (input as AnyRecord).file_path;
  return typeof filePath === 'string' && path.isAbsolute(filePath) && attachedFilePaths.has(path.resolve(filePath));
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 *
 * @param {string} command - User prompt
 * @param {Array} images - Image descriptors ({ path, name?, mimeType? })
 * @param {Array} files - Non-image attachment descriptors
 * @param {string} cwd - Project working directory attachment paths resolve against
 * @returns {Promise<Array<Object>>} SDKUserMessage records for the turn
 */
async function buildPromptMessages(command: string, images: unknown, files: unknown, cwd: string) {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      content
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * Wraps prompt messages in an async iterable that yields them and then parks.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone.
 *
 * While it is parked, `push` writes more messages to the same stdin. Two
 * callers share it, and both rely on the CLI reading stdin in order:
 * - steering (steerIntoTurn): a message sent during a turn reaches the running
 *   CLI, which reads it at its next tool-call boundary;
 * - the held-process handoff (continueTurn): the user's next turn goes to the
 *   process already running, as the VS Code extension does, so the background
 *   work it holds keeps going instead of being stopped for a new one.
 * A push after `release` is refused, because the CLI is already on its way out
 * and would never read it; `isOpen` says whether a push can still land.
 *
 * @param {Array<Object>} messages - SDKUserMessage records to send
 * @returns {{ stream: AsyncIterable, release: () => void, push: (next: Array<Object>) => boolean, isOpen: () => boolean }}
 *   Stream, its closer, a way to send more, and whether more can still be sent
 */
function createHeldPromptStream(messages: unknown[]): {
  stream: AsyncIterable<unknown>;
  release: () => void;
  push: (next: unknown[]) => boolean;
  isOpen: () => boolean;
} {
  // Messages pushed while parked, waiting for the CLI to read them.
  const pending: unknown[] = [];
  let released = false;
  // Wakes the parked generator for a push or the release.
  let wake: (() => void) | null = null;

  const stream = (async function* () {
    // The turn's own prompt always goes out, as it did before pushes existed.
    for (const message of messages) {
      yield message;
    }
    for (;;) {
      while (pending.length > 0 && !released) {
        yield pending.shift();
      }
      // Keeps stdin open — the CLI stays alive until release() is called.
      if (released) {
        return;
      }
      await new Promise<void>((resolve) => { wake = resolve; });
      wake = null;
    }
  })();

  return {
    stream,
    release: () => {
      released = true;
      wake?.();
    },
    push: (next: unknown[]) => {
      if (released) {
        return false;
      }
      pending.push(...next);
      wake?.();
      return true;
    },
    isOpen: () => !released,
  };
}

/**
 * Loads MCP server configurations from ~/.claude.json
 * @param {string} cwd - Current working directory for project-specific configs
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd: string | undefined): Promise<AnyRecord | null> {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', (error as Error).message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers: AnyRecord = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', (error as Error).message);
    return null;
  }
}

/**
 * Executes a Claude query using the SDK
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @param {Object} context - Provider-scoped model, session, and auth lookups
 * @returns {Promise<void>}
 */
async function queryClaudeSDK(
  command: string,
  options: AnyRecord = {},
  ws: ClaudeRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const { sessionId } = options;
  // Reassigned, with `ws`, when the held process takes a later turn (continueTurn).
  let { sessionSummary } = options;
  // Callers pass the stable app session id; the SDK only understands the
  // provider-native id recorded on the session row.
  // An edit of the very first prompt has nothing to resume, so this run starts
  // a new provider session and has to report its id like a brand-new chat,
  // even though the session row still names the conversation being replaced.
  const providerSessionId = options.resumeFromScratch
    ? null
    : context.resolveProviderSessionId(sessionId);
  // Provider-native id as the SDK reports it (starts as the resume id, or is
  // captured from the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  // Process-map key: the app session id when the caller supplied one, else
  // the provider-native id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;

  const emitNotification = (event: unknown) => {
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      event
    });
  };

  // Closes the held stdin stream so the CLI can wind down. Replaced once the
  // stream exists; the finally block calls it no matter how the run ends.
  let releasePromptStream: () => void = () => {};
  // Writes more messages to the held stdin stream (steering; continueTurn
  // pushes through the stream itself). Replaced once the stream exists;
  // refuses until then and after the release.
  let pushPromptMessages: (next: unknown[]) => boolean = () => false;
  // Whether that stream has been closed (or does not exist yet).
  let inputClosed: () => boolean = () => true;
  // Every message steered into this run, by the uuid it was sent with. The CLI
  // echoes a message written to its stdin when it reads it, and only these
  // echoes are shown — the turn's own prompt is already on screen.
  const steeredMessageIds = new Set<string>();
  // The steered messages the CLI has not read yet. While any remain, the
  // turn's `result` does not end the run: the CLI reads them in a follow-up
  // turn of its own.
  const pendingSteerIds = new Set<string>();
  // Absolute paths of the files attached to this run's turns (its prompt,
  // steered messages, and turns a held process takes): canUseTool lets the
  // Read tool open these without asking.
  const attachedFilePaths = new Set<string>();
  let steerFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  let idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  // The client is told the turn is over as soon as `result` lands, even though
  // the process lingers, so the UI never waits out the idle hold.
  let turnCompleteSent = false;

  // The main thread's reply text, relayed while it is written. Each text block
  // ends with the SDK's whole `assistant` message for it, which is sent as the
  // stream's final row.
  const replyStream = createStreamDeltaRelay({
    send: (streamMessage) => ws.send(streamMessage),
    provider: 'claude',
    getSessionId: () => capturedSessionId || sessionId || null,
    isStopped: () => Boolean(sessionKey() && abortedSessionIds.has(sessionKey()!)),
  });
  // Set when a turn starts background work, cleared when the next `result`
  // arrives — only turns with work still outstanding hold their process open.
  let backgroundWorkPending = false;
  // Set when the stream reports a task starting during this turn. Task events
  // are the exact word on what is still running, so when the turn produced
  // any, the tracker decides the hold; `startsBackgroundWork` is the fallback
  // for tools that emit none (Monitor, ScheduleWakeup, CronCreate, TaskCreate)
  // and for an SDK that does not report tasks at all.
  let sawTaskEventThisTurn = false;
  // True while the process is being held open for background work, so a later
  // `result` can be recognised as that work reporting back.
  let heldForBackgroundWork = false;
  // When the current hold began; read through `heldSince` below.
  let heldForBackgroundWorkSince = 0;
  // True from the start of a turn the CLI begins on its own while the process
  // is idling in its hold (it relays a finished background task: `init`, the
  // model's reply, then a `result`) until that turn's `result`.
  let cliTurnInFlight = false;
  // True while such a turn is a run of its own (openAgentTurn): Stop, messages
  // sent into it and its `complete` then work as in a turn the user started.
  let agentTurn = false;
  // `result`s still due from such CLI-initiated turns that a turn handed over
  // by continueTurn was queued behind. When the relay ends before it reads
  // that message, the relay's `result` is not its answer and must not settle it.
  let cliTurnResultsOwed = 0;
  // The id of the message handed over that way until the CLI echoes it. The
  // CLI also reads it at the relay's next tool call, and then the two are one
  // turn with one `result`, which does settle it.
  let unreadHandoverId: string | null = null;
  // Set when Stop interrupts the turn and spares the background work, until
  // that turn's `result`: work that ended with it did not finish.
  let turnInterrupted = false;
  // Set the first time this process is held, so its end can be announced to
  // whatever waited for that work (see onClaudeSDKBackgroundWorkEnded).
  let wasHeldForBackgroundWork = false;
  // Set once a turn publishes a budget read from an assistant message, so the
  // turn-ending `result` is only mined for usage when nothing better arrived.
  let assistantBudgetSent = false;
  // The window the SDK reported for this session's model (a resumed session
  // starts from the one its last run reported), the model the main thread's
  // assistant rows name, and the budget last published — re-sent with the
  // right total when the turn's `result` is the first to state the window.
  // They live with the process, not the turn: a turn the held process takes
  // (continueTurn) keeps measuring against them, and only a model switch there
  // drops the reported window until that model's own `result` states it.
  let reportedContextWindow: number | null = getReportedClaudeContextWindow(providerSessionId) ?? null;
  let mainThreadModel: string | null = null;
  let lastSentTokenBudget: TokenBudget | null = null;
  // Whether the turn now running has nobody to answer an MCP form; replaced
  // by each turn the held process takes (continueTurn). See onElicitation.
  let turnUnattended = Boolean(options.unattended);
  // Callers waiting on a turn this process took while held (continueTurn);
  // settled at the turn's `result`, or when the process ends first.
  const turnWaiters: Array<() => void> = [];
  const settleTurnWaiters = () => {
    for (const resolve of turnWaiters.splice(0)) {
      resolve();
    }
  };

  // "Show these sessions in VS Code", read once as the run starts. When on,
  // every turn ends by patching the transcript so the VS Code panel lists it;
  // a patch that fails says so in the chat instead of leaving it hidden quietly.
  let listInVsCode = false;
  try {
    listInVsCode = isVsCodeSessionListingEnabled(ws?.userId);
  } catch (error) {
    console.warn('[Claude SDK] Unable to read the VS Code listing setting:', error);
  }
  const listTranscriptInVsCode = async () => {
    if (!listInVsCode || !capturedSessionId) {
      return;
    }
    try {
      await listClaudeSessionInVsCode(capturedSessionId);
    } catch (error) {
      console.error('[Claude SDK] Could not list the session in VS Code:', error);
      ws.send(createNormalizedMessage({
        kind: 'error',
        content: `Couldn't list this session in VS Code: ${(error as Error).message} Claude Code may have changed how it saves sessions. Turn off "Show these sessions in VS Code" in Settings → Agents, or ask to have it fixed.`,
        sessionId: capturedSessionId || sessionId || null,
        provider: 'claude',
      }));
    }
  };

  // Registered before the first await, so a Stop at any point before this
  // run's query exists reaches it (see startingRuns). Removed once the query
  // is registered in activeSessions, where a Stop finds it from then on.
  const startup = { aborted: false };
  const startupKey = sessionKey();
  if (startupKey) {
    startingRuns.set(startupKey, startup);
  }
  const endStartup = () => {
    if (startupKey && startingRuns.get(startupKey) === startup) {
      startingRuns.delete(startupKey);
    }
  };
  // The chat gateway has already sent the aborted `complete` for this run.
  const reportStoppedWhileStarting = () => {
    endStartup();
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
  };

  // A process held open for background work takes the session's next turn
  // itself when it can, so that work carries on and can still report back
  // (see continueTurn). Otherwise the new turn supersedes it, so held runs
  // cannot stack up across a conversation.
  if (sessionKey()) {
    const held = getSession(sessionKey()!);
    const continued = held?.continueTurn
      ? await held.continueTurn({ command, options, ws })
      : null;
    if (continued) {
      // The held process has the turn; a Stop interrupts that process.
      endStartup();
      await continued.done;
      return;
    }
    releaseHeldSession(sessionKey()!);
  }
  if (startup.aborted) {
    reportStoppedWhileStarting();
    return;
  }

  // Closes the held stdin, going through the activeSessions entry so
  // `inputReleased` is set accurately for `askSideQuestion`'s own check —
  // unless a native side question (`askSideQuestion` below) is still
  // waiting on this same query. The SDK drops a write made after release
  // instead of erroring, so releasing under a pending question would have
  // the CLI cancel it ("Side question cancelled") instead of answering it.
  // `askSideQuestion`'s `finally` calls this again once the count drops back
  // to zero, picking the deferred release back up.
  //
  // The map entry under this session's key may belong to a newer run that
  // superseded this one (a turn started while this one was still held) — in
  // that case `addSession` already released this run's stdin directly via
  // its own closure when it superseded it, and the entry's pending count and
  // `releaseInput` belong to the new run, not this one. Only read or write
  // the entry when it is still this run's own (`entry.instance ===
  // queryInstance`); otherwise fall back to this run's own closer so a late
  // call here cannot touch the run that replaced it.
  //
  // `isIdleCeiling` is true only when this call is the idle timer itself
  // firing. A normal call (turn end, background work settling) still defers
  // under a pending native side question and arms the ceiling as a backstop;
  // the ceiling's own call must not defer again on top of itself — a side
  // question the CLI never answers would otherwise hold the process (and its
  // MCP servers) forever, so the ceiling forces the release through instead.
  const maybeReleasePromptStream = (isIdleCeiling = false) => {
    const found = sessionKey() ? getSession(sessionKey()!) : undefined;
    const entry = found && found.instance === queryInstance ? found : null;
    if (entry && entry.pendingNativeSideQuestions > 0 && !isIdleCeiling) {
      entry.releaseDeferred = true;
      // Re-arm (rather than drop) the same idle ceiling that governs every
      // other hold, so an unanswered question is rechecked instead of being
      // left to wait on `askSideQuestion`'s own resolution alone.
      scheduleRelease();
      return;
    }
    if (entry) {
      entry.releaseDeferred = false;
      if (entry.releaseInput) {
        entry.releaseInput();
      } else {
        releasePromptStream();
      }
    } else {
      releasePromptStream();
    }
  };

  // Tells the chat that the idle ceiling ended a hold for background work.
  // The ceiling is hours long, so the user is rarely watching when it fires:
  // the notice is stored in the session's history first, at the moment it
  // happened, and the live row is that stored row (same id), so a client that
  // has it live and later reads the history keeps one copy. Without an app
  // session id or the store, it is sent live only, as an error row.
  const announceBackgroundWaitEnded = () => {
    const stored = typeof sessionId === 'string' && sessionId && context.postBackgroundWaitNotice
      ? context.postBackgroundWaitNotice({
        sessionId,
        provider: 'claude',
        silentForMs: BG_WAIT_CEILING_MS,
        at: new Date(),
      })
      : null;
    ws.send(stored ?? createNormalizedMessage({
      kind: 'error',
      content: describeBackgroundWaitNotice({ silentForMs: BG_WAIT_CEILING_MS }),
      sessionId: capturedSessionId || sessionId || null,
      provider: 'claude',
    }));
  };

  // Arms (or re-arms) the idle countdown that eventually closes stdin.
  const scheduleRelease = () => {
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    if (BG_WAIT_CEILING_MS === 0) {
      // CLAUDE_BG_WAIT_CEILING_MS=0: hold until the work reports back.
      return;
    }
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = null;
      const key = sessionKey();
      const running = key ? backgroundWork.outstanding(key).length : 0;
      if (running > 0) {
        // Reported tasks are still running; silence is not abandonment.
        console.log(`[Claude SDK] Session ${key} has been quiet for ${describeWaitDuration(BG_WAIT_CEILING_MS)} with ${running} background task(s) still running; still holding it open.`);
        scheduleRelease();
        return;
      }
      console.warn(`[Claude SDK] Session ${key} sent nothing for ${describeWaitDuration(BG_WAIT_CEILING_MS)} while held for background work; releasing it.`);
      if (heldForBackgroundWork) {
        announceBackgroundWaitEnded();
      }
      maybeReleasePromptStream(true);
    }, BG_WAIT_CEILING_MS);
    // Never let the hold keep the server process alive on its own.
    idleReleaseTimer?.unref?.();
  };

  // Hoisted above the try so the catch's cleanup can tell whether this run
  // still owns the activeSessions entry (or was superseded by a newer run).
  let queryInstance: ClaudeQuery | null = null;

  // Delivers a message into this run while its turn is going. Priority `next`
  // makes the CLI read it at the next tool-call boundary, without stopping the
  // turn; a turn that ends before one runs it as a follow-up turn instead.
  // Refused once the turn has been reported complete: the client then sends
  // it as an ordinary new turn.
  //
  // That includes a process held open for background work after its turn
  // (turnCompleteSent stays true through the hold). A steer there is refused
  // (STEER_UNAVAILABLE) rather than written in: there is no turn to join, and
  // a bare push would start one the run never reports, bypassing continueTurn,
  // which re-points the writer, switches model and permission mode, and
  // re-arms the hold for that turn. The client queues the message on that
  // refusal and sends it as a normal turn, which continueTurn then hands to
  // this same held process, so the background work keeps running either way.
  // Both paths write through the one held stdin stream (pushPromptMessages /
  // heldPrompt.push), so their messages reach the CLI in order.
  const steerIntoTurn: SteerInput = async ({ command: steerCommand, images, files, messageId }) => {
    if (turnCompleteSent) {
      return false;
    }
    rememberAttachedFiles(attachedFilePaths, files, options.cwd);
    const [steerMessage] = await buildPromptMessages(steerCommand, images, files, options.cwd);
    // Reading attachments takes a moment; the turn may have ended meanwhile.
    if (turnCompleteSent || !steerMessage) {
      return false;
    }
    pendingSteerIds.add(messageId);
    steeredMessageIds.add(messageId);
    const pushed = pushPromptMessages([{ ...steerMessage, priority: 'next', uuid: messageId }]);
    if (!pushed) {
      pendingSteerIds.delete(messageId);
      steeredMessageIds.delete(messageId);
      return false;
    }
    // The user is waiting on this turn now, so its end is announced like one
    // they started.
    agentTurn = false;
    return true;
  };

  // Takes back a steered message the CLI has not read. False once it has, or
  // when the CLI cannot say it let go of it: the message then stands.
  const cancelSteer: CancelSteer = async (messageId) => {
    if (!pendingSteerIds.has(messageId)) {
      return false;
    }
    try {
      if (!await queryInstance?.cancelAsyncMessage?.(messageId)) {
        return false;
      }
    } catch (error) {
      console.warn('[Claude SDK] Could not take back a message:', (error as Error)?.message || error);
      return false;
    }
    pendingSteerIds.delete(messageId);
    steeredMessageIds.delete(messageId);
    return true;
  };

  // The CLI would run an unread message as a turn of its own after an
  // interrupt. A steered one is the client's again: it queues it as the next
  // turn. One handed over by continueTurn is what the Stop was for.
  const dropUnreadMessages: DropUnreadMessages = async () => {
    const unread = [...pendingSteerIds];
    await Promise.all(unread.map(cancelSteer));
    pendingSteerIds.clear();
    if (unreadHandoverId) {
      await queryInstance?.cancelAsyncMessage?.(unreadHandoverId).catch(() => false);
      unreadHandoverId = null;
      cliTurnResultsOwed = 0;
    }
  };

  // Stop for a turn that has background work beside it: ends the turn and
  // leaves the process, and with it the work that outlives an interrupt
  // (commands and monitors; Claude Code ends its background agents with the
  // turn). False when the turn is already over or the CLI does not confirm in
  // time, and the caller then ends the process as before.
  const interruptTurn: InterruptTurn = async () => {
    if (turnCompleteSent || !queryInstance || inputClosed()) {
      return false;
    }
    await dropUnreadMessages();
    // The turn may have ended while those were taken back.
    if (turnCompleteSent) {
      return false;
    }
    // The caller reports the run's end, so its `result` must not again.
    turnCompleteSent = true;
    turnInterrupted = true;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const settled = new Promise<boolean>((resolve) => {
      turnWaiters.push(() => resolve(true));
      deadline = setTimeout(() => resolve(false), INTERRUPT_CONFIRM_MS);
    });
    try {
      await queryInstance.interrupt();
      if (!await settled) {
        return false;
      }
    } catch (error) {
      console.warn('[Claude SDK] Could not interrupt only the turn; ending the process:', (error as Error)?.message || error);
      return false;
    } finally {
      clearTimeout(deadline ?? undefined);
    }
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
    return true;
  };

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
    let effortModels: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
    }

    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      providerSessionId,
      model: resolvedModel || options.model,
      configuredModel: await readClaudeConfiguredModel(options.cwd),
      effortModels,
      listInVsCode,
    });
    const bypassRefusal = readClaudeBypassRootRefusal(sdkOptions);
    if (bypassRefusal) {
      throw new Error(bypassRefusal);
    }

    const mcpServers = await loadMcpConfig(options.cwd);
    if (mcpServers) {
      sdkOptions.mcpServers = mcpServers;
      // The SDK's own default sends these over stdin, which needs Claude Code
      // 2.1.326: an older install, and it is the user's install that runs
      // here, would fail to start. The flag works with every version.
      sdkOptions.mcpServersDelivery = 'argv';
    }

    // Makes the CLI echo each message it reads from stdin, at the moment it
    // reads it. For a steered message that echo is the only word on when — and
    // whether — Claude actually took it in; the run loop below drops every
    // other echo, so nothing else changes on screen.
    sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'replay-user-messages': null };

    // Every turn uses streaming input so stdin stays open past the turn's
    // `result`. The message list is reusable, but each query attempt needs its
    // own stream because an async generator cannot be replayed once consumed.
    const promptMessages = await buildPromptMessages(command, options.images, options.files, options.cwd);
    rememberAttachedFiles(attachedFilePaths, options.files, options.cwd);

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input: AnyRecord) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          // Which prompt this is (permission_prompt, idle_prompt, ...), so a
          // channel can skip ones another event already announced.
          const notificationType = typeof input?.notification_type === 'string' ? input.notification_type : null;
          // Notifications are app-facing, so they carry the app session id.
          emitNotification(notificationEvent({
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, notificationType, sessionName: sessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sessionId || capturedSessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    // An MCP server asking the person for input mid-call ("elicitation"). The
    // CLI declares form and URL elicitation support to every server, and without
    // this callback the SDK answers each request with `decline` itself — the
    // server is told a person refused when nobody was shown anything. The
    // request takes the permission round trip so it reaches every attached tab,
    // survives a refresh and raises a notification. There is no timeout here:
    // the server keeps its own, and an abort arrives through the signal.
    // An unattended run (commit-message generation, and an agent-API run unless
    // its caller passed `unattended: false`) has nobody to show the form to, so
    // it leaves the callback unset: the SDK then declines at once, rather than
    // the run waiting on an answer that cannot come.
    //
    // The callback is fixed when the process starts, but a held process can
    // take a later turn (continueTurn) from a caller attended differently, so
    // it consults that turn's flag: an unattended turn declines at once, as
    // the SDK would. A process started unattended has no callback, so a later
    // attended turn on it still has its forms declined; replacing the process
    // for that would stop the background work it is held for.
    if (!options.unattended) {
      sdkOptions.onElicitation = async (request: ElicitationRequest, elicitationOptions: { signal: AbortSignal }) => {
        if (turnUnattended) {
          return { action: 'decline' } satisfies ElicitationResult;
        }
        const requestId = createRequestId();
        const input = {
          serverName: request.serverName,
          message: request.message,
          mode: request.mode ?? 'form',
          requestedSchema: request.requestedSchema,
          url: request.url,
          elicitationId: request.elicitationId,
          title: request.title,
          displayName: request.displayName,
          description: request.description,
        };
        const serverLabel = request.displayName || request.serverName;
        ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName: MCP_ELICITATION_TOOL_NAME, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        emitNotification(notificationEvent({
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: `${serverLabel} asks: ${request.message}`, decision: 'question', sessionName: sessionSummary },
          severity: 'warning',
          requiresUserAction: true,
          dedupeKey: `claude:elicitation:${sessionId || capturedSessionId || 'none'}:${requestId}`
        }));

        const decision = await waitForToolApproval(requestId, {
          timeoutMs: 0,
          signal: elicitationOptions?.signal,
          metadata: {
            _sessionId: sessionId || capturedSessionId || null,
            _toolName: MCP_ELICITATION_TOOL_NAME,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason: string) => {
            ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
        });
        if (decision && !decision.cancelled) {
          // Same as canUseTool: retract the answered prompt on every attached tab.
          ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
        return toElicitationResult(decision, request.mode);
      };
    }

    // Caveat: in 'auto' and 'bypassPermissions' modes the SDK resolves approval
    // at the permission-mode step and skips this callback, so interactive tools
    // (AskUserQuestion, ExitPlanMode) won't reach the UI — the classifier/bypass
    // auto-approves them and the model acts on a generated answer. Move these
    // tools to a PreToolUse hook (runs before the mode check) if we need them
    // to work in those modes.
    sdkOptions.canUseTool = async (toolName: string, input: unknown, context?: { signal?: AbortSignal }) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input, 'deny')
        );
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        // Reading a file the user attached to the message is what they asked for.
        if (isReadOfAttachedFile(toolName, input, attachedFilePaths)) {
          return { behavior: 'allow', updatedInput: input };
        }

        const isAllowed = (sdkOptions.allowedTools || []).some((entry: string) =>
          matchesToolPermission(entry, toolName, input, 'allow')
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const requestId = createRequestId();
      ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      emitNotification(notificationEvent({
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${sessionId || capturedSessionId || 'none'}:${requestId}`
      }));

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: requiresInteraction ? 0 : undefined,
        signal: context?.signal,
        metadata: {
          // Keyed by the app session id so `chat.subscribe` can look pending
          // approvals up directly; provider id only for legacy callers.
          _sessionId: sessionId || capturedSessionId || null,
          _toolName: toolName,
          _input: input,
          _receivedAt: new Date(),
        },
        onCancel: (reason: string) => {
          ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      });
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      // A client answered. Announce it on the run stream so the replay buffer
      // and every other attached tab drop the prompt — resolving happens over
      // the inbound socket only, so without this a mid-run page refresh
      // replays the `permission_request` with nothing to retract it and the
      // already-answered prompt resurrects.
      ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter((entry: string) => entry !== decision.rememberEntry);
          }
        }
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    // Stopped while the model, MCP config and prompt were being read: no CLI
    // is started for a turn the user has already ended.
    if (startup.aborted) {
      reportStoppedWhileStarting();
      return;
    }
    // From here to addSession below nothing awaits, so a Stop finds the run
    // in activeSessions as soon as it can no longer find it here.
    endStartup();

    // The SDK's own `query`, unless the caller supplies one (tests script the
    // stream to drive the hold logic below without a CLI process).
    const createQuery = context.createQuery ?? query;
    let heldPrompt = createHeldPromptStream(promptMessages);
    releasePromptStream = heldPrompt.release;
    pushPromptMessages = heldPrompt.push;
    // Reads the variable: the retry below replaces the stream.
    inputClosed = () => !heldPrompt.isOpen();
    try {
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    } catch (hookError) {
      // Older/newer SDK versions may not accept hook shapes yet.
      // Keep notification behavior operational via runtime events even if hook registration fails.
      console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', (hookError as Error)?.message || hookError);
      delete sdkOptions.hooks;
      // Discard the abandoned stream and build a fresh one for the retry.
      heldPrompt.release();
      heldPrompt = createHeldPromptStream(promptMessages);
      releasePromptStream = heldPrompt.release;
      pushPromptMessages = heldPrompt.push;
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    }

    // The closures below outlive this flow, so they hold the instance by a
    // non-null name rather than through the reassignable `queryInstance`.
    const liveQuery: ClaudeQuery = queryInstance;

    // A process starts with its working directory for good; only a fresh one
    // can change it.
    const spawnCwd = options.cwd;
    // The effort the process runs with now; a turn it takes can change it.
    // Its levels are the picked option's, as in mapCliOptionsToSDK.
    let currentEffort = resolveClaudeEffort(
      resolvedModel || options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT, options.effort, effortModels,
    );

    // Idling in its hold for background work, and not replaced: the only
    // state in which this process takes another turn.
    const canTakeTurn = () => heldForBackgroundWork
      && turnCompleteSent
      && heldPrompt.isOpen()
      && !supersededInstances.has(liveQuery);

    // Whether this process can take a turn run with `nextOptions`, without
    // taking it. continueTurn decides with this very check, and
    // wouldClaudeSDKSendStopBackgroundWork previews a send with it, so the
    // preview cannot drift from what the send then does. A live switch that
    // fails (setModel, applyFlagSettings, setPermissionMode) cannot be known
    // ahead and is not part of it.
    //
    // `resolveModel` defaults to this run's lookup; a preview passes its own,
    // because the send it previews records its model before resolving it.
    // On `ok`, `nextSdkOptions` is the turn's mapped SDK options.
    const canContinueWith: CanContinueWith = async (nextOptions, resolveModel = context.resolveResumeModel) => {
      if (!canTakeTurn()) {
        return { ok: false, reason: 'unavailable' };
      }
      if (nextOptions.resumeAnchorId || nextOptions.resumeFromScratch) {
        return { ok: false, reason: 'edit' };
      }
      if (nextOptions.cwd !== spawnCwd) {
        return { ok: false, reason: 'cwd' };
      }

      const nextModel = (await resolveModel(sessionId, nextOptions.model)) || nextOptions.model;
      const nextSdkOptions = mapCliOptionsToSDK({
        ...nextOptions,
        providerSessionId,
        model: nextModel,
        // Read again for each turn, as a new process would.
        configuredModel: await readClaudeConfiguredModel(nextOptions.cwd),
        effortModels,
      });
      // Changed on the live process like the model, where the SDK can.
      const nextEffort = resolveClaudeEffort(nextModel || CLAUDE_PREDEFINED_MODELS.DEFAULT, nextOptions.effort, effortModels);
      if (nextEffort !== currentEffort && typeof liveQuery.applyFlagSettings !== 'function') {
        return { ok: false, reason: 'effort' };
      }
      // A fresh run refuses it with the explanation.
      if (readClaudeBypassRootRefusal(nextSdkOptions)) {
        return { ok: false, reason: 'unavailable' };
      }
      return { ok: true, nextSdkOptions, nextEffort };
    };

    // Takes the user's next turn into this process while it is held open for
    // background work, rather than a new process replacing it: the work keeps
    // running and can still report back, as in the VS Code extension.
    //
    // Resolves to null when this process cannot take the turn (canContinueWith
    // says why), and the caller starts a fresh one as before: it is not idling
    // in its hold, the turn edits an earlier message (which resumes the
    // transcript partway), or it needs a working directory the process was not
    // started with. Model, effort, permission mode and tool rules are switched
    // on the live process.
    const continueTurn: ContinueTurn = async ({ command: nextCommand, options: nextOptions, ws: nextWs }) => {
      const verdict = await canContinueWith(nextOptions);
      if (!verdict.ok) {
        return null;
      }
      const { nextSdkOptions, nextEffort } = verdict;

      let nextPrompt: unknown[];
      let modelSwitched = false;
      try {
        // A query without the live switches throws here, which, like a
        // failed switch, falls back to a new process.
        if (nextSdkOptions.model !== sdkOptions.model) {
          await liveQuery.setModel!(nextSdkOptions.model);
          modelSwitched = true;
        }
        // Said again after a model switch: another model has a default of its own.
        if (nextEffort !== currentEffort || (modelSwitched && nextEffort)) {
          await liveQuery.applyFlagSettings!(liveEffortSettings(nextEffort, currentEffort));
          currentEffort = nextEffort;
        }
        const nextPermissionMode = nextSdkOptions.permissionMode ?? 'default';
        if (nextPermissionMode !== (sdkOptions.permissionMode ?? 'default')) {
          await liveQuery.setPermissionMode!(nextPermissionMode);
        }
        nextPrompt = await buildPromptMessages(nextCommand, nextOptions.images, nextOptions.files, nextOptions.cwd);
        rememberAttachedFiles(attachedFilePaths, nextOptions.files, nextOptions.cwd);
      } catch (error) {
        console.warn('[Claude SDK] The held process could not take the next turn; starting a new one:', (error as Error)?.message || error);
        return null;
      }
      // The awaits above gave the hold time to end.
      if (!canTakeTurn()) {
        return null;
      }

      sdkOptions.model = nextSdkOptions.model;
      sdkOptions.permissionMode = nextSdkOptions.permissionMode;
      sdkOptions.allowedTools = nextSdkOptions.allowedTools;
      sdkOptions.disallowedTools = nextSdkOptions.disallowedTools;

      // From here this run streams to the new turn's writer, and every
      // closure above (approvals, notifications) follows it.
      ws = nextWs;
      sessionSummary = nextOptions.sessionSummary;
      turnUnattended = Boolean(nextOptions.unattended);
      try {
        listInVsCode = isVsCodeSessionListingEnabled(ws?.userId);
      } catch (error) {
        console.warn('[Claude SDK] Unable to read the VS Code listing setting:', error);
      }
      const entry = getSession(sessionKey()!);
      if (entry) {
        entry.writer = nextWs;
      }
      if (capturedSessionId && typeof ws.setSessionId === 'function') {
        ws.setSessionId(capturedSessionId);
      }

      // A turn of its own again: the hold, and what the last turn started, are
      // decided afresh at this turn's `result`.
      if (idleReleaseTimer) {
        clearTimeout(idleReleaseTimer);
        idleReleaseTimer = null;
      }
      heldForBackgroundWork = false;
      turnCompleteSent = false;
      backgroundWorkPending = false;
      sawTaskEventThisTurn = false;
      assistantBudgetSent = false;
      if (modelSwitched) {
        // The window the session reported was the previous model's; until the
        // new one's `result` states its own, its readings are measured by id.
        reportedContextWindow = null;
        mainThreadModel = null;
      }

      // The CLI is still relaying a finished task; this message is read in
      // that turn or, when it ends first, after its `result`.
      if (cliTurnInFlight) {
        cliTurnResultsOwed += 1;
        cliTurnInFlight = false;
        unreadHandoverId = crypto.randomUUID();
        nextPrompt = nextPrompt.map((message, index, all) => (
          index === all.length - 1 ? { ...(message as AnyRecord), uuid: unreadHandoverId } : message
        ));
      }

      const done = new Promise<void>((resolve) => { turnWaiters.push(resolve); });
      heldPrompt.push(nextPrompt);
      return { done };
    };

    // Held open for background work, still able to report back: the static
    // rule holds for tools that report no task (ScheduleWakeup, CronCreate,
    // Monitor), so the task tracker alone would call this process idle.
    const heldSince = () => (
      heldForBackgroundWork && heldPrompt.isOpen() && !supersededInstances.has(liveQuery)
        ? heldForBackgroundWorkSince
        : null
    );

    const turnHandoff: TurnHandoff = { continueTurn, canContinueWith, heldSince };
    const turnInput: TurnInput = { steerInput: steerIntoTurn, cancelSteer, dropUnreadMessages, interruptTurn };

    // Track the query instance for abort capability
    if (sessionKey()) {
      addSession(sessionKey()!, queryInstance, ws, releasePromptStream, turnHandoff, turnInput);
    }

    // Settles a turn whose `result` has arrived: tells the client the turn is
    // over, then holds the process for background work or lets it go.
    // How long the CLI says the latest turn took (its `result.duration_ms`),
    // shown by notification channels that report a duration.
    let lastTurnDurationMs: number | undefined;
    const settleTurnResult = () => {
      // The turn is done as far as the client is concerned.
      const abortPending = sessionKey() ? abortedSessionIds.has(sessionKey()) : false;
      const stillOutstanding = backgroundWork.hasOutstanding(sessionKey()!);
      const wasAgentTurn = agentTurn;
      const wasInterrupted = turnInterrupted;
      agentTurn = false;
      turnInterrupted = false;
      const completesTurn = !turnCompleteSent && !abortPending;
      if (completesTurn) {
        turnCompleteSent = true;
        ws.send({
          ...createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }),
          // A watcher can wake Claude every few minutes; the page does not
          // ding for those, and only the last of the work is announced (below).
          ...(wasAgentTurn ? { startedByAgent: true } : {}),
        });
      }
      if (completesTurn && !wasAgentTurn) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed',
          durationMs: lastTurnDurationMs
        });
      } else if (heldForBackgroundWork && !abortPending && !wasInterrupted && !stillOutstanding) {
        // A result after the turn already reported complete means the work we
        // held the process open for has finished and pushed a follow-up turn
        // — the last of it, when nothing else is still running.
        notifyBackgroundWorkCompleted({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary
        });
      }
      // A caller that handed this process its turn (continueTurn) is done.
      settleTurnWaiters();

      // Work started during this turn, or work from an earlier turn that
      // has not settled yet (a follow-up turn reports one task in while
      // another is still going), is still running. Hold the process open
      // so it can finish and report back in a follow-up turn; the ceiling
      // is only a backstop for work that never reports.
      //
      // The release when the last task settles is this same branch on the
      // follow-up turn the CLI pushes for it, not the settling event
      // itself: closing stdin at that moment would cut the turn that
      // relays the task's result.
      //
      // When the turn reported its tasks, the tracker is the whole truth: an
      // Agent call without `run_in_background` is scored as background by
      // `startsBackgroundWork`, but the CLI runs it in the foreground and
      // it has settled before this `result` — holding for it kept a process
      // alive for the full ceiling with nothing outstanding.
      const holdForTurn = sawTaskEventThisTurn ? stillOutstanding : backgroundWorkPending || stillOutstanding;
      backgroundWorkPending = false;
      sawTaskEventThisTurn = false;
      if (holdForTurn) {
        if (!heldForBackgroundWork) {
          heldForBackgroundWorkSince = Date.now();
        }
        heldForBackgroundWork = true;
        wasHeldForBackgroundWork = true;
        scheduleRelease();
      } else {
        // Either nothing was backgrounded, or the background work just
        // reported in — let the CLI exit now, as it always has (unless a
        // native side question is still in flight; see
        // `maybeReleasePromptStream`).
        heldForBackgroundWork = false;
        maybeReleasePromptStream();
      }
    };

    // A turn that ended with steered messages still unread waits for the
    // follow-up turn the CLI starts for them. It starts at once (its `init`
    // arrives within milliseconds); the grace timer only covers a CLI that
    // drops them instead, so the run cannot sit "processing" until the idle
    // ceiling with nothing coming.
    const awaitSteerFollowUp = () => {
      if (steerFollowUpTimer) {
        clearTimeout(steerFollowUpTimer);
      }
      steerFollowUpTimer = setTimeout(() => {
        steerFollowUpTimer = null;
        console.warn(`[Claude SDK] Steered message(s) never started a follow-up turn for session ${sessionKey()}; ending the run.`);
        pendingSteerIds.clear();
        settleTurnResult();
      }, STEER_FOLLOW_UP_GRACE_MS);
      steerFollowUpTimer.unref?.();
    };

    // Process streaming messages
    console.log('Starting async generator loop for session:', capturedSessionId || 'NEW');
    for await (const rawMessage of queryInstance) {
      const message = rawMessage as AnyRecord;
      // Capture session ID from first message
      if (message.session_id && !capturedSessionId) {

        capturedSessionId = message.session_id;
        addSession(sessionKey()!, queryInstance, ws, releasePromptStream, turnHandoff, turnInput);

        // Set session ID on writer
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId!);
        }

        // Send session-created event only once for sessions with nothing to resume
        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'claude' }));
        }
      } else {
        // session_id already captured
      }

      // A partial-message event: only the main thread's text deltas are
      // shown (a subagent's reply belongs to its card, and thinking and tool
      // input arrive whole). Everything else about a message — usage, model,
      // turn bookkeeping — is read from the whole message that follows.
      if (message.type === 'stream_event') {
        const delta = message.event?.type === 'content_block_delta' ? message.event.delta : null;
        if (!message.parent_tool_use_id && delta?.type === 'text_delta' && typeof delta.text === 'string') {
          replyStream.push(delta.text);
          if (idleReleaseTimer) {
            // Text being written after the turn is activity like any other.
            scheduleRelease();
          }
        }
        continue;
      }

      // The CLI started a turn of its own while the process idles in its hold
      // (a finished background task reporting back). See cliTurnInFlight.
      if (
        heldForBackgroundWork
        && turnCompleteSent
        && !cliTurnInFlight
        && (
          (message.type === 'system' && message.subtype === 'init')
          // Background subagents stream with a parent tool id; only the
          // main thread's reply means the CLI is in a turn.
          || (message.type === 'assistant' && !message.parent_tool_use_id)
        )
      ) {
        const agentWriter = typeof sessionId === 'string' && sessionId
          ? context.openAgentTurn?.({ sessionId, providerSessionId: capturedSessionId ?? null, userId: ws?.userId ?? null }) ?? null
          : null;
        if (agentWriter) {
          // From here this process streams to that run. The hold itself goes
          // on: what else it waits for is decided at the turn's `result`.
          ws = agentWriter;
          const entry = getSession(sessionKey()!);
          if (entry && entry.instance === queryInstance) {
            entry.writer = agentWriter;
          }
          agentTurn = true;
          turnCompleteSent = false;
          assistantBudgetSent = false;
          ws.send(createNormalizedMessage({
            kind: 'status',
            text: 'Following up on background work',
            canInterrupt: true,
            sessionId: capturedSessionId || sessionId,
            provider: 'claude',
          }));
        } else {
          // A run of the user's is starting, or nobody tracks runs here.
          cliTurnInFlight = true;
        }
      }

      // The follow-up turn for unread steered messages has started; its own
      // `result` ends the run.
      if (steerFollowUpTimer && message.type === 'system' && message.subtype === 'init') {
        clearTimeout(steerFollowUpTimer);
        steerFollowUpTimer = null;
      }

      // The CLI's echo of a message it read from stdin (see `extraArgs`).
      if (message.type === 'user' && message.isReplay === true) {
        const echoedId = typeof message.uuid === 'string' ? message.uuid : '';
        pendingSteerIds.delete(echoedId);
        if (echoedId && echoedId === unreadHandoverId) {
          unreadHandoverId = null;
          // Read inside the relay's turn: no `result` of its own to wait past.
          cliTurnResultsOwed = 0;
        }
        if (steeredMessageIds.has(echoedId)) {
          if (steerFollowUpTimer && pendingSteerIds.size === 0) {
            clearTimeout(steerFollowUpTimer);
            steerFollowUpTimer = null;
          }
          // Shown now, where Claude read it, on every tab watching the run.
          for (const steered of context.normalizeMessage(transformMessage(message), capturedSessionId || sessionId || null)) {
            // A message read mid-turn is stored as an attachment of the turn,
            // not a user row of its own, so it is no anchor for editing.
            delete steered.transcriptAnchorId;
            ws.send(steered);
          }
        }
        continue;
      }

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = context.normalizeMessage(transformedMessage, sid);
      for (const msg of normalized) {
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        if (isSubagentPromptEcho(msg)) {
          continue;
        }
        // The whole text of the block that has been streaming: sent as the
        // stream's final row, which the client swaps the stream for.
        if (msg.kind === 'text' && msg.role === 'assistant' && !msg.parentToolUseId && replyStream.finish(msg)) {
          continue;
        }
        ws.send(msg);
      }
      // A main-thread message or a turn's end with a stream still open means
      // its block never arrived whole (a retried request, say): what streamed
      // stands as the reply, and must not run on into the next block's text.
      if ((message.type === 'assistant' && !message.parent_tool_use_id) || message.type === 'result') {
        replyStream.finish();
      }

      if (
        message.type === 'assistant'
        && !message.parent_tool_use_id
        && typeof message.message?.model === 'string'
        && message.message.model !== '<synthetic>'
      ) {
        mainThreadModel = message.message.model;
      }

      // Only a turn's `result` states the window of the model that served it:
      // the main thread's for this session, and every billed model's by id
      // for readings whose model this session has not reported on.
      if (message.type === 'result') {
        rememberClaudeContextWindows(message.modelUsage);
      }
      const turnContextWindow = readReportedContextWindow(message, mainThreadModel);
      const contextWindowChanged = Boolean(turnContextWindow) && turnContextWindow !== reportedContextWindow;
      if (turnContextWindow) {
        reportedContextWindow = turnContextWindow;
        rememberClaudeContextWindow(message.session_id || capturedSessionId, turnContextWindow);
        if (contextWindowChanged && sessionKey()) {
          // A history page cached before this turn ended carries the old total.
          sessionHistoryCache.invalidate(sessionKey());
        }
      }

      // Extract and send token budget updates from assistant usage payloads,
      // falling back to the turn's cumulative bill only for SDK builds that
      // report no per-assistant usage at all.
      const sendTokenBudget = (budget: TokenBudget) => {
        lastSentTokenBudget = budget;
        ws.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: budget, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      };
      const tokenBudgetData = extractTokenBudget(message, reportedContextWindow)
        || (assistantBudgetSent ? null : extractCumulativeTokenBudget(message, reportedContextWindow));
      // Only sendTokenBudget assigns it, and TS does not follow assignments
      // made inside a closure, so it would narrow the variable to `null` here.
      const lastBudget = lastSentTokenBudget as TokenBudget | null;
      if (tokenBudgetData) {
        if (message.type === 'assistant') {
          assistantBudgetSent = true;
        }
        sendTokenBudget(tokenBudgetData);
      } else if (message.type === 'result' && lastBudget) {
        // A turn's result is the first to state the real window, for this
        // session (above) and for every model it billed. The last reading
        // stands; re-send it only if it was measured against another window.
        const total = resolveContextWindow(reportedContextWindow, mainThreadModel, lastBudget.inputTokens);
        if (total !== lastBudget.total) {
          sendTokenBudget({ ...lastBudget, total });
        }
      }

      // After a compaction the context holds only the compacted size; without
      // this the counter kept the pre-compaction number until the next reply.
      if (message.type === 'system' && message.subtype === 'compact_boundary' && !message.parent_tool_use_id) {
        const postTokens = readNumber(message.compact_metadata?.post_tokens);
        if (postTokens > 0) {
          sendTokenBudget({
            used: postTokens,
            total: resolveContextWindow(reportedContextWindow, mainThreadModel, postTokens),
            inputTokens: postTokens,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            cacheTokens: 0,
            breakdown: { input: postTokens, output: 0 },
          });
        }
      }

      if (startsBackgroundWork(message)) {
        backgroundWorkPending = true;
      }
      if (message.type === 'system' && message.subtype === 'task_started') {
        sawTaskEventThisTurn = true;
      }
      backgroundWork.apply(sessionKey()!, message);

      // A task the user stopped gets no follow-up turn from the CLI — only its
      // `stopped` notification — so when that was the last outstanding task
      // nothing will ever push the `result` the release below waits for, and
      // the process would sit until the idle ceiling. Release it here. A
      // completed task is different: the CLI relays its result in a turn of
      // its own, which closing stdin now would cut short. So would it during a
      // turn: Claude often stops a watcher to start a new one, and the process
      // it was started in must still be open for it. That turn's `result`
      // decides then.
      if (
        heldForBackgroundWork
        && turnCompleteSent
        && !cliTurnInFlight
        && message.type === 'system'
        && message.subtype === 'task_notification'
        && message.status === 'stopped'
        && !backgroundWork.hasOutstanding(sessionKey()!)
      ) {
        heldForBackgroundWork = false;
        maybeReleasePromptStream();
      }

      if (message.type === 'result') {
        const abortPending = sessionKey() ? abortedSessionIds.has(sessionKey()) : false;
        cliTurnInFlight = false;
        lastTurnDurationMs = typeof message.duration_ms === 'number' ? message.duration_ms : undefined;
        const relayTurnResult = cliTurnResultsOwed > 0;
        if (relayTurnResult) {
          cliTurnResultsOwed -= 1;
        }
        if (relayTurnResult && !abortPending) {
          // The end of a CLI-initiated relay turn that a handed-over message
          // was queued behind: that message's turn (and its caller, and the
          // open stdin it needs) carries on to its own `result`.
          if (!backgroundWork.hasOutstanding(sessionKey()!)) {
            notifyBackgroundWorkCompleted({
              userId: ws?.userId || null,
              provider: 'claude',
              sessionId: sessionId || capturedSessionId || null,
              sessionName: sessionSummary
            });
          }
        } else if (pendingSteerIds.size > 0 && !abortPending) {
          // The turn ended before Claude reached a tool-call boundary, so the
          // steered messages it never read are still queued in the CLI, which
          // runs them as a follow-up turn on this same process. The run is not
          // over for the client yet, and stdin must stay open for that turn.
          // A caller that handed this process the turn (continueTurn) keeps
          // waiting too: settleTurnResult settles it with the follow-up.
          awaitSteerFollowUp();
        } else {
          settleTurnResult();
        }
        // Every turn, follow-ups included: when the panel reads the file's
        // tail, the newest line is the one it sees.
        await listTranscriptInVsCode();
      } else if (idleReleaseTimer) {
        // Background activity after the turn — push the countdown back out.
        scheduleRelease();
      }
    }

    replyStream.finish();

    // Clean up session on completion — only while this run still owns the map
    // entry. A superseding run may have replaced it, and deleting here would
    // strand that run.
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    // A superseded run winds down silently: the map entry, the abort flag,
    // and all client-facing events belong to the run that replaced it.
    const superseded = supersededInstances.has(queryInstance);

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session, and
    // for runs that already reported completion when their `result` arrived.
    const wasAborted = !superseded && sessionKey() ? abortedSessionIds.delete(sessionKey()!) : false;
    if (!turnCompleteSent && !superseded) {
      turnCompleteSent = true;
      if (!wasAborted) {
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }));
      }
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        stopReason: wasAborted ? 'aborted' : 'completed'
      });
    }
    // Complete

  } catch (error) {
    console.error('SDK query error:', error);

    // Text still gathered goes out before anything that ends the run.
    replyStream.finish();

    // Clean up session on error — only while this run still owns the map entry
    // (a superseding run may have replaced it).
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    if (queryInstance && supersededInstances.has(queryInstance)) {
      // Interrupted because a newer run took over this session id; that run
      // owns the abort flag and all further client-facing events.
      return;
    }

    const wasAborted = sessionKey() ? abortedSessionIds.delete(sessionKey()!) : false;
    if (wasAborted) {
      // The abort already produced the terminal complete; a generator throw
      // caused by interrupt() is expected noise, not a user-facing error. It
      // is still a cancelled run, reported the same way as when the stream
      // ends after the interrupt.
      if (!turnCompleteSent) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'aborted'
        });
      }
      return;
    }

    // Check if Claude CLI is installed for a clearer error message
    const installed = await context.isProviderInstalled();
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : (error as Error).message;

    // Send error to WebSocket, then the terminal complete. A run that already
    // reported completion and then failed during its post-turn hold still
    // surfaces the error, but must not emit a second terminal complete.
    ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
    if (!turnCompleteSent) {
      ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
    }
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      error
    });
  } finally {
    // A setup step that threw ends the run before its query exists.
    endStartup();
    // Always close stdin — otherwise an aborted or failed run leaves the CLI
    // process (and its MCP servers) alive until the server exits.
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    if (steerFollowUpTimer) {
      clearTimeout(steerFollowUpTimer);
      steerFollowUpTimer = null;
    }
    releasePromptStream();
    // A turn handed over by continueTurn ends with the process at the latest.
    settleTurnWaiters();
    // Nothing reports the end of a hold otherwise: the run's `complete` went
    // out at the turn's `result`, long before.
    if (wasHeldForBackgroundWork && sessionKey()) {
      announceBackgroundWorkEnded(sessionKey()!);
    }
  }
}

/**
 * Aborts an active SDK session
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if the session was aborted, or its run was still
 *   starting and will not start the CLI; false if nothing was found
 */
async function abortClaudeSDKSession(sessionId: string) {
  const session = getSession(sessionId);
  // A run still starting has no query to interrupt: flagged, it stops before
  // it spawns the CLI. A process an earlier run left held for background work
  // can be under the same key meanwhile; it is stopped below as before.
  const starting = startingRuns.get(sessionId);
  if (starting) {
    starting.aborted = true;
  }

  if (!session) {
    if (starting) {
      return true;
    }
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  // With background work beside the turn, only the turn is stopped, as Esc
  // does in Claude Code; ending the process would take the work down too.
  const hasWorkToSpare = backgroundWork.hasOutstanding(sessionId) || (session.heldSince?.() ?? null) !== null;
  if (!starting && hasWorkToSpare && await session.interruptTurn?.()) {
    return true;
  }
  if (getSession(sessionId) !== session) {
    // The process went away while it was asked.
    return true;
  }

  try {
    console.log(`Aborting SDK session: ${sessionId}`);

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedSessionIds.add(sessionId);
    await session.dropUnreadMessages?.();

    // Call interrupt() on the query instance
    await session.instance.interrupt();

    // Release the held stdin stream; without this the CLI stays up for the rest
    // of the post-turn hold even though the user cancelled.
    session.releaseInput?.();

    // Update session status
    session.status = 'aborted';

    // Clean up session
    removeSession(sessionId);

    return true;
  } catch (error) {
    console.error(`Error aborting session ${sessionId}:`, error);
    // The run keeps going; let it emit its own terminal complete.
    abortedSessionIds.delete(sessionId);
    return false;
  }
}

/**
 * Delivers a user message into a session's running turn ("steering"): Claude
 * reads it at its next tool-call boundary and carries on with it in mind, with
 * nothing stopped. A turn that ends before another tool call reads it in a
 * follow-up turn on the same process, and the run is not reported complete
 * until it has.
 *
 * Resolves false when the session has no live run or its turn has already been
 * reported complete — the message could only start a new turn then, which is
 * the caller's to send.
 * @param {string} sessionId - App session identifier
 * @param {string} command - The message text
 * @param {Object} options - `images`, `files` (verified descriptors) and `messageId`
 * @returns {Promise<boolean>} True once the message is on its way to the CLI
 */
async function steerClaudeSDKSession(sessionId: string, command: string, options: AnyRecord = {}) {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active' || !session.steerInput) {
    return false;
  }
  const messageId = typeof options.messageId === 'string' && options.messageId
    ? options.messageId
    : crypto.randomUUID();
  return session.steerInput({ command, images: options.images, files: options.files, messageId });
}

/**
 * Takes back a message sent into the running turn that Claude has not read
 * yet, so the chat can offer to edit or delete it like a queued one.
 * @param {string} sessionId - App session identifier
 * @param {string} messageId - The id it was steered with
 * @returns {Promise<boolean>} False once Claude has read it (or no turn runs)
 */
async function cancelClaudeSDKSteer(sessionId: string, messageId: string): Promise<boolean> {
  return Boolean(await getSession(sessionId)?.cancelSteer?.(messageId));
}

/**
 * Sessions whose background tasks are still outstanding, with the tasks.
 *
 * A session stays here after its turn's `result` for as long as the process
 * is held open for the work — which is exactly the window in which nothing
 * else (the chat run registry marks the run completed at `result`) knows the
 * session is still busy.
 */
function listClaudeSDKBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
  return backgroundWork.list();
}

/**
 * Sessions whose process is held open for background work, tracked tasks or
 * not (see `heldSince` in queryClaudeSDK), and since when.
 * @returns {Array<{ sessionId: string, heldSince: number }>}
 */
function listClaudeSDKHeldProcesses(): Array<{ sessionId: string; heldSince: number }> {
  const held: Array<{ sessionId: string; heldSince: number }> = [];
  for (const [sessionId, entry] of activeSessions) {
    const since = entry.heldSince?.() ?? null;
    if (since !== null) {
      held.push({ sessionId, heldSince: since });
    }
  }
  return held;
}

/**
 * Stops one outstanding background task through the SDK, which then emits a
 * `task_notification` with status `stopped` — the same event that drops the
 * task from the tracker and settles its card.
 *
 * The CLI acknowledges `stop_task` even when it stops nothing (seen with a
 * Monitor task, CLI 2.1.318), so the stop only counts once the task has left
 * the tracker; otherwise this throws and the user hears the stop failed.
 * @param {string} sessionId - Session identifier
 * @param {string} taskId - The task's `task_id` as reported on `task_started`
 * @param {number} confirmMs - How long to wait for the task to settle
 * @returns {Promise<boolean>} False when no live process is tracking the task
 */
// A repeated ✕ joins the stop under way instead of sending stop_task again.
const pendingTaskStops = new Map<string, Promise<boolean>>();

function stopClaudeSDKTask(sessionId: string, taskId: string, confirmMs = 5000): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingTaskStops.get(key);
  if (pending) return pending;
  const stop = runClaudeSDKTaskStop(sessionId, taskId, confirmMs)
    .finally(() => pendingTaskStops.delete(key));
  pendingTaskStops.set(key, stop);
  return stop;
}

async function runClaudeSDKTaskStop(sessionId: string, taskId: string, confirmMs: number): Promise<boolean> {
  const session = getSession(sessionId);
  const stopTask = session?.instance?.stopTask;
  if (!session || !stopTask || !backgroundWork.has(sessionId, taskId)) {
    return false;
  }
  // Not awaited: the CLI may answer late or never, and the task leaving the
  // tracker is what counts, so one deadline covers both waits.
  let answered = false;
  let failed = false;
  let failure: unknown;
  stopTask.call(session.instance, taskId).then(
    () => { answered = true; },
    (error: unknown) => { answered = true; failed = true; failure = error; },
  );
  const deadline = Date.now() + confirmMs;
  while (backgroundWork.has(sessionId, taskId)) {
    if (failed) {
      throw failure;
    }
    if (Date.now() >= deadline) {
      throw new Error(answered
        ? `Claude Code acknowledged the stop, but background task "${taskId}" is still running.`
        : `Claude Code did not answer the stop of background task "${taskId}".`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/**
 * Previews whether a turn run with `options` would stop the session's
 * outstanding background work: it does when the process holding that work
 * cannot take the turn, so a new process replaces it. Asks the held process
 * the same question continueTurn asks when the turn is really run.
 * @param {string} sessionId - App session id
 * @param {Object} options - Runtime options, as queryClaudeSDK would receive them
 * @param {Object} [context] - Runtime context; its resolveResumeModel resolves the turn's model
 * @returns {Promise<import('@/shared/types.js').SendBackgroundWorkImpact>}
 */
async function wouldClaudeSDKSendStopBackgroundWork(
  sessionId: string,
  options: AnyRecord = {},
  context?: ProviderRuntimeContext,
): Promise<SendBackgroundWorkImpact> {
  const held = getSession(sessionId);
  // A hold with no tracked task (a scheduled wake-up) is work a new process
  // would end just the same.
  if (!backgroundWork.hasOutstanding(sessionId) && (held?.heldSince?.() ?? null) === null) {
    return { stops: false };
  }
  if (!held?.canContinueWith) {
    return { stops: true, reason: 'unavailable' };
  }
  try {
    const verdict = await held.canContinueWith(options, context?.resolveResumeModel);
    return verdict.ok ? { stops: false } : { stops: true, reason: verdict.reason };
  } catch (error) {
    // The real send would fail at the same lookup before taking the turn.
    console.warn('[Claude SDK] Could not check whether the held process can take a turn:', (error as Error)?.message || error);
    return { stops: true, reason: 'unavailable' };
  }
}

/**
 * Subscribes to the end of processes held open for background work, the one
 * moment such work is known to be over (the run's `complete` went out at its
 * turn's `result`, long before).
 * @param {(sessionId: string) => void} listener - Called with the app session id
 * @returns {() => void} Unsubscribe
 */
function onClaudeSDKBackgroundWorkEnded(listener: (sessionId: string) => void): () => void {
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
      console.error('[Claude SDK] Background work listener failed:', (error as Error)?.message || error);
    }
  }
}

/**
 * Checks if an SDK session is currently active
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId: string) {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * When the run behind a session started, or null when no run is up.
 *
 * The history reader uses this to tell a background agent launched by the
 * live process (still able to report back) from one launched by an earlier
 * process that has since exited (never will): a launch row older than the
 * live run cannot belong to it.
 * @param {string} sessionId - Session identifier
 * @returns {number|null} Epoch milliseconds the live run started, or null
 */
function getClaudeSDKSessionStartTime(sessionId: string) {
  const session = getSession(sessionId);
  return session && session.status === 'active' ? session.startTime : null;
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return getAllSessions();
}

/**
 * Get pending tool approvals for a specific session.
 * @param {string} sessionId - The session ID
 * @returns {Array} Array of pending permission request objects
 */
function getPendingApprovalsForSession(sessionId: string) {
  const pending: AnyRecord[] = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      pending.push({
        requestId,
        toolName: resolver._toolName || 'UnknownTool',
        input: resolver._input,
        context: resolver._context,
        sessionId,
        receivedAt: resolver._receivedAt || new Date(),
      });
    }
  }
  return pending;
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId: string, newRawWs: unknown) {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

/**
 * SDK 0.3.311 ships `Query.prototype.askSideQuestion` without it in the SDK's
 * own typings (checked in node_modules/@anthropic-ai/claude-agent-sdk) — hence
 * the local types below rather than an imported one.
 */
type NativeSideQuestionResult = {
  response: string;
  synthetic: boolean;
  refusalFallback?: AnyRecord;
};

type NativeSideQuestionCapableInstance = {
  askSideQuestion: (
    question: string,
    options?: { signal?: AbortSignal },
  ) => Promise<NativeSideQuestionResult | null>;
};

/**
 * Asks a side question on the live query of `request.appSessionId`, when one
 * is up and ships the method, or on a read-only fork otherwise.
 *
 * Measured 2026-10-27 (`claude-measurement`, SDK 0.3.311, five calls each,
 * alternating): median response time, native vs the fork —
 *   mid-turn (process mid-generation):        native 1504 ms, fork 7476 ms
 *   background (held only for background work): native 2141 ms, fork 5016 ms
 * Native wins in both busy states, so the path taken here does not depend on
 * which one the process is in: any live query with the method answers
 * natively. Caveat: the CLI refused a foreground `sleep 240` during
 * measurement, so most "mid-turn" calls likely ran after the turn ended too
 * — the gap there may be narrower than measured, not wider.
 *
 * `liveTasks` for the fork path comes from this runtime's own background
 * work tracker, keyed by the app session id, so the fork's prompt can say
 * which of the session's own tasks are still running.
 */
async function askSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  const session = getSession(request.appSessionId);
  // The SDK does not type this method (see above), so the instance is read
  // through the local type rather than `ClaudeQuery`. Kept alongside the
  // original (`session.instance`, typed `ClaudeQuery`) so the `finally`
  // below can compare identity without comparing through this cast — the
  // cast's structural type and `ClaudeQuery` share no members TS can see,
  // so a `===` between two values of those two types reads as a mistake.
  const instance = session?.instance as NativeSideQuestionCapableInstance | undefined;

  // A session whose stdin was already released (turn ended with no
  // background work, or the idle ceiling) still has `instance` around, but
  // a write into its input stream is silently dropped rather than answered.
  // The fork path below spawns its own process instead, so it is the only
  // one that can still reach this session's transcript.
  // `session &&` (not just `instance &&`) narrows `session` itself for the
  // rest of this block, since `instance` was read off it through a cast TS
  // cannot trace back.
  if (session && instance && typeof instance.askSideQuestion === 'function' && !session.inputReleased) {
    // Counted on the session entry so `queryClaudeSDK`'s
    // `maybeReleasePromptStream` defers a release requested while this is
    // still above zero, instead of closing stdin under the question.
    session.pendingNativeSideQuestions = (session.pendingNativeSideQuestions || 0) + 1;
    try {
      const result = await instance.askSideQuestion(request.question, { signal: request.signal });
      const response = result?.response;
      if (typeof response === 'string' && response.length > 0) {
        sink.delta(response);
        return { status: 'done', answer: response };
      }
      return { status: 'error', error: 'Claude returned no answer.', answer: '' };
    } catch (error) {
      // `request.signal` is what `dismiss` aborts to end this ask at once —
      // a deliberate drop, never retried. A session whose stdin was
      // released while this ask was still outstanding (a new turn
      // superseding this one via `releaseHeldSession`, which lets the old
      // process go directly and does not consult the pending count above)
      // is the CLI cancelling the question for a reason that was not that
      // signal — most of all "Side question cancelled" — so it gets one
      // more try on the read-only fork instead of surfacing the CLI's own
      // error. A plain failure with the session still live is not retried.
      // `session` (not a fresh lookup) so a map entry replaced meanwhile by
      // a new turn's own registration does not hide this very query's
      // release, which `releaseHeldSession` sets on this same object.
      // Cast through `unknown`: the `if` above narrowed `session.inputReleased`
      // to the literal `false`, but that narrowing does not survive the
      // `await` above in reality — `releaseHeldSession` can flip it from
      // other code while this call is in flight — so TS's belief that this
      // comparison can never be true is the stale part, not the check.
      if (!request.signal?.aborted && (session.inputReleased as unknown) === true) {
        return askClaudeSideQuestion(request, sink, {
          createQuery: context.createQuery,
          liveTasks: backgroundWork.outstanding(request.appSessionId),
        });
      }
      return { status: 'error', error: errorMessage(error), answer: '' };
    } finally {
      // Re-fetched: a mid-run re-registration (`addSession`, once the
      // provider session id lands) carries this count onto a new entry
      // object for the same instance, so the one to decrement is whichever
      // is current now — but only when it is still the entry for the
      // instance this question was asked on. A turn that superseded this
      // run while the question was in flight replaced the map entry with
      // the new run's own (a different `instance`, a `pendingNativeSideQuestions`
      // count that was never incremented for this question), and must not
      // be decremented or released on this question's account.
      const entry = getSession(request.appSessionId);
      // Compared through `unknown`, not through the `NativeSideQuestionCapableInstance`
      // cast above: `entry.instance` is `ClaudeQuery` and `instance` is that
      // cast's type, and the two share no member TS can see, so a direct
      // `===` between them reads as unintentional even though both sides
      // are (or were) the very same object.
      if (entry && (entry.instance as unknown) === (instance as unknown)) {
        entry.pendingNativeSideQuestions = Math.max(0, (entry.pendingNativeSideQuestions || 0) - 1);
        if (entry.pendingNativeSideQuestions === 0 && entry.releaseDeferred) {
          entry.releaseDeferred = false;
          entry.releaseInput?.();
        }
      }
    }
  }

  return askClaudeSideQuestion(request, sink, {
    createQuery: context.createQuery,
    liveTasks: backgroundWork.outstanding(request.appSessionId),
  });
}

export const claudeRuntime = {
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
  listBackgroundWork: listClaudeSDKBackgroundWork,
  listHeldProcesses: listClaudeSDKHeldProcesses,
  stopBackgroundTask: stopClaudeSDKTask,
  wouldStopBackgroundWork: wouldClaudeSDKSendStopBackgroundWork,
  onBackgroundWorkEnded: onClaudeSDKBackgroundWorkEnded,
  releaseHeldProcess: releaseHeldSession,
  askSideQuestion,
  steer: steerClaudeSDKSession,
  cancelSteer: cancelClaudeSDKSteer,
};

// Export public API
export {
  queryClaudeSDK,
  abortClaudeSDKSession,
  steerClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  stopClaudeSDKTask,
  wouldClaudeSDKSendStopBackgroundWork,
  onClaudeSDKBackgroundWorkEnded,
  isClaudeSDKSessionActive,
  getClaudeSDKSessionStartTime,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  reconnectSessionWriter,
  extractTokenBudget,
  extractCumulativeTokenBudget
};
