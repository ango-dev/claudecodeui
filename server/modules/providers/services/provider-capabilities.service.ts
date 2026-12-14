import type { LLMProvider } from '@/shared/types.js';
import { ENABLED_PROVIDERS } from '@/shared/utils.js';

/**
 * Static, backend-owned description of what one provider integration supports.
 *
 * The frontend renders its composer UI (permission mode picker, image upload,
 * abort button, ...) purely from this shape, which is what keeps the frontend
 * free of per-provider conditionals. New provider features should be exposed
 * here instead of branching on the provider id in React components.
 */
type ProviderCapabilities = {
  provider: LLMProvider;
  /** Permission modes the provider runtime understands, in cycle order. */
  permissionModes: string[];
  defaultPermissionMode: string;
  /** Whether image attachments can be included in a chat.send. */
  supportsImages: boolean;
  /** Whether general file attachments can be included in a chat.send. */
  supportsFiles: boolean;
  /** Whether an in-flight run can be cancelled via chat.abort. */
  supportsAbort: boolean;
  /** Whether interactive tool permission prompts can reach the UI. */
  supportsPermissionRequests: boolean;
  /** Whether the token-usage endpoint has data for this provider. */
  supportsTokenUsage: boolean;
  /** Whether the provider runtime can accept model-level reasoning effort. */
  supportsEffort: boolean;
  /**
   * Reasoning-effort levels the runtime can pass on, weakest first, and so the
   * levels a custom model-library entry may declare. Empty exactly when
   * `supportsEffort` is false. Covers every level a predefined model declares
   * (a providers test enforces this) and, unlike the model catalog, does not
   * depend on which upstream providers this machine has connected.
   */
  effortLevels: string[];
  /**
   * Whether an already-sent message can be replaced, which requires the
   * provider to re-run a conversation truncated at a chosen point.
   */
  supportsMessageEditing: boolean;
  /**
   * Whether a session's transcript can be branched into an independent one.
   */
  supportsSessionForking: boolean;
  /**
   * Whether the provider can answer a question on the side without touching
   * the session's main turn. False only for Cursor, which has no headless
   * way to do that.
   */
  supportsSideQuestions: boolean;
  /**
   * Whether a message can be sent into a running turn (`chat.steer`), which the
   * model reads at its next tool-call boundary without the turn stopping.
   * Requires a runtime that keeps its CLI's input open during a turn.
   */
  supportsSteering: boolean;
  /**
   * Whether a session's context can be cleared: the next message starts a new
   * provider session while the earlier conversation stays readable as history.
   * Requires a history reader that can read a transcript the session row no
   * longer points at, and an indexer that leaves such a transcript alone.
   */
  supportsContextClearing: boolean;
};

/**
 * The capability matrix mirrors what each runtime actually implements today:
 * - permission modes match the option sets accepted by each CLI/SDK.
 * - the Claude and OpenCode SDK integrations surface interactive permission
 *   requests (and the agent's questions), Antigravity its ACP
 *   `session/request_permission`, Codex its app-server approval requests;
 *   Cursor runs without them.
 * - Cursor has no token usage endpoint support (its store.db has no usage rows).
 */
const PROVIDER_CAPABILITIES: Record<LLMProvider, ProviderCapabilities> = {
  claude: {
    provider: 'claude',
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    // `resumeSessionAt` re-runs a conversation truncated at a message, and
    // `forkSession` copies a transcript prefix into a new session file.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    // Streaming input stays open for the whole run, and a user message written
    // to it with priority `next` joins the running turn.
    supportsSteering: true,
    supportsContextClearing: true,
  },
  cursor: {
    provider: 'cursor',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: false,
    supportsEffort: false,
    effortLevels: [],
    supportsMessageEditing: false,
    supportsSessionForking: false,
    supportsSideQuestions: false,
    supportsSteering: false,
    supportsContextClearing: false,
  },
  codex: {
    provider: 'codex',
    // Turns run on the CLI's `app-server`, and each mode maps onto Codex's
    // sandbox, approval policy, approvals reviewer and collaboration mode:
    // default asks for every command that is not known safe and every edit
    // (`untrusted`), acceptEdits asks only to leave the workspace sandbox
    // (`on-request`), auto lets Codex's auto-review agent answer those
    // requests, plan is Codex's plan mode in a read-only sandbox, and
    // bypassPermissions drops the sandbox. See mapPermissionModeToCodexPolicy
    // in the Codex runtime adapter.
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    // The app-server's command, file-change and permission approval requests
    // (and plan mode's questions) reach the chat's permission banner.
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    // Every level the CLI's `model/list` reports (0.177.4): `persistent`
    // (keep working on long-running tasks) is GPT-6.3 Astra's.
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    // `thread/fork` copies a thread up to a chosen turn. Editing is that fork
    // plus a new prompt, which is how Codex's own IDE clients do it.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    // `turn/steer` adds input to the running turn.
    supportsSteering: true,
    // The next message starts a new thread; the history reader reads each
    // earlier thread from its own rollout file.
    supportsContextClearing: true,
  },
  opencode: {
    provider: 'opencode',
    // Mapped by the runtime onto OpenCode's controls: the `plan` agent (plan),
    // and its answers to OpenCode's permission requests — every request
    // approved once (bypassPermissions), file edits approved once
    // (acceptEdits), or the chat asked (default). See
    // resolveAutomaticPermissionReply in the OpenCode runtime adapter.
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    // Passed on as OpenCode's model `variant`. `thinking` (MiniMax's on/off
    // variant, paired with `none`) is not a strength, so it sorts last.
    effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
    supportsMessageEditing: false,
    supportsSessionForking: false,
    supportsSideQuestions: true,
    supportsSteering: false,
    supportsContextClearing: false,
  },
  antigravity: {
    provider: 'antigravity',
    // Mapped by the runtime onto agy's session modes (`default`, `auto`,
    // `accept-edits`, `plan`); bypassPermissions starts agy with
    // --dangerously-skip-permissions. See resolveAntigravityMode.
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    // agy's session/request_permission reaches the chat's permission banner.
    supportsPermissionRequests: true,
    // From agy's usage_update stream, kept in memory per session.
    supportsTokenUsage: true,
    // agy's thought level (`low`..`xhigh` in 1.5.19, `max` reserved), passed
    // as its `thought_level` config option or the model id's suffix.
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    // ACP has no truncate-and-resume or fork of a session.
    supportsMessageEditing: false,
    supportsSessionForking: false,
    // agy's /btw is not exposed over ACP, and ACP cannot fork a session.
    supportsSideQuestions: false,
    // A second session/prompt during a turn is steered into it (verified
    // against agy 1.5.19).
    supportsSteering: true,
    supportsContextClearing: false,
  },
};

/**
 * Application service exposing the provider capability matrix. Used by the
 * Providers routes (the capabilities endpoints) and by the Providers model
 * service, which reads `effortLevels` to validate custom-model effort.
 */
export const providerCapabilitiesService = {
  getProviderCapabilities(provider: LLMProvider): ProviderCapabilities {
    return PROVIDER_CAPABILITIES[provider];
  },

  /** The enabled agents only: Cursor's and OpenCode's rows stay above for merging, unlisted. */
  listAllProviderCapabilities(): ProviderCapabilities[] {
    return ENABLED_PROVIDERS.map((provider) => PROVIDER_CAPABILITIES[provider]);
  },
};
