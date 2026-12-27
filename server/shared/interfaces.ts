import type {
  AgentPermissionSettings,
  AgentPermissionSettingsUpdate,
  AnyRecord,
  BackgroundTaskSummary,
  CliVersionProbe,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  McpScope,
  NormalizedMessage,
  ProviderSkill,
  ProviderSkillListOptions,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderMcpServer,
  ProviderSkillCreateInput,
  ProviderSkillRemoveInput,
  ProviderRuntimeContext,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
  SendBackgroundWorkImpact,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
  UpsertProviderMcpServerInput,
  WorkflowAgentActivity,
} from '@/shared/types.js';

//----------------- PROVIDER CONTRACT INTERFACES ------------

/**
 * Live execution contract implemented by each provider SDK/CLI adapter.
 *
 * The provider registry owns this adapter as one facet of `IProvider`; runtime
 * execution context is supplied by the application service at call time.
 */
export interface IProviderRuntime {
  run(
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<unknown>;
  abort(sessionId: string): boolean | Promise<boolean>;
  permissions?: ProviderRuntimePermissionGateway;
  /**
   * Sessions with background tasks still outstanding, whether or not their
   * turn has ended. Only a runtime that keeps its process open past a turn for
   * such work has anything to report; the others leave this undefined and the
   * running-sessions list falls back to chat runs alone.
   */
  listBackgroundWork?(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }>;
  /**
   * Sessions whose process the runtime holds open past its turn for
   * background work, and since when (epoch ms). Wider than
   * `listBackgroundWork`: it includes holds on work that reports no task
   * (a scheduled wake-up, a cron job, a Monitor without task events), which
   * a send that needs a new process would end just the same. Only a runtime
   * that holds processes past a turn implements it.
   */
  listHeldProcesses?(): Array<{ sessionId: string; heldSince: number }>;
  /**
   * Sessions whose process the runtime keeps open, idle, after its
   * background work has all ended, because only that process can still hand
   * the agent something for its next turn (Codex: results of subagents that
   * finished after the parent's turn, which Codex keeps in the app-server's
   * memory); and since when (epoch ms). Not work: such a session is in
   * neither `listBackgroundWork` nor `listHeldProcesses`, nothing reports it
   * as running, and its run and in-flight row are already gone. Its next
   * turn runs on that process when it can (`wouldStopBackgroundWork` says
   * when it cannot), and `releaseHeldProcess` lets it go. Only a runtime that
   * keeps such processes implements it.
   */
  listIdleProcesses?(): Array<{ sessionId: string; idleSince: number }>;
  /**
   * The operating-system processes the runtime started for each session and
   * has running now (the agent CLI it talks to), by session id. Lets the
   * running-sessions list tie a process seen on the machine to its CloudCLI
   * session, so a tool such as the Agents plugin stops it through
   * CloudCLI instead of by signal. Only runtimes that own such a process
   * implement it.
   */
  listProcesses?(): Array<{ sessionId: string; processIds: number[] }>;
  /**
   * Stops one outstanding background task. Resolves false when the session has
   * no live process or that process is not tracking the task — it already
   * settled, or the id was never one of its own. Rejects when the stop does
   * not take, so the caller can report it (`TASK_STOP_FAILED`).
   */
  stopBackgroundTask?(sessionId: string, taskId: string): Promise<boolean>;
  /**
   * Previews whether running a turn with `options` (runtime options, as `run`
   * would receive them) would stop the session's outstanding background work
   * because the process holding it cannot take that turn. Uses the same check
   * the runtime applies when the turn is actually run, and changes nothing.
   * `context` is supplied like `run`'s, for the model lookup the check needs.
   */
  wouldStopBackgroundWork?(
    sessionId: string,
    options: AnyRecord,
    context: ProviderRuntimeContext,
  ): Promise<SendBackgroundWorkImpact>;
  /**
   * Calls `listener` with the session id when a process that was held open
   * for background work has ended, or has gone idle with that work over (see
   * `listIdleProcesses`), and when such an idle process ends, so a turn that
   * waited for that work (a queued message) can go. Returns the unsubscribe
   * function.
   */
  onBackgroundWorkEnded?(listener: (sessionId: string) => void): () => void;
  /**
   * Lets go of a process the runtime still holds open for the session after
   * its turn ended (for background work, or idle: see `listIdleProcesses`),
   * stopping what that process still has going, so nothing more runs in its
   * context and the session's next turn starts a fresh process. Used when the
   * session's context is cleared or the session deleted: a held process would
   * otherwise take the next message, or push a follow-up turn, in the
   * conversation the user just left. A no-op when no process is held; only a
   * runtime that holds processes past a turn implements it.
   */
  releaseHeldProcess?(sessionId: string): void;
  /**
   * Asks a side question on the provider runtime while a session is active.
   *
   * A provider with this method uses its native fork capability; one without it
   * falls back to the history path (the provider runtime service supplies the history
   * and drives the Claude adapter instead). This method never rejects: all outcomes
   * are returned as SideQuestionOutcome (done or error), never thrown.
   */
  askSideQuestion?(
    request: SideQuestionRequest,
    sink: SideQuestionSink,
    context: ProviderRuntimeContext,
  ): Promise<SideQuestionOutcome>;
  /**
   * Delivers a user message into the session's running turn instead of
   * starting a new one: the model reads it at its next tool-call boundary and
   * carries on, with nothing stopped. `options` carries the verified
   * `images`/`files` descriptors and the `messageId` (a UUID) the message is
   * tracked by. Resolves false when the session has no turn that
   * can still take it (a process only held open for background work after its
   * turn ended has none); the caller then sends it as an ordinary new turn. Only
   * a runtime that keeps its CLI's input open during a turn implements this.
   */
  steer?(sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /**
   * Takes back a message delivered by `steer` that the model has not read yet,
   * by its `messageId`. Resolves false once it has been read, or when no turn
   * is running. Only a runtime whose CLI can drop a pending message has it.
   */
  cancelSteer?(sessionId: string, messageId: string): Promise<boolean>;
}

/**
 * Main provider contract for CLI and SDK integrations.
 *
 * Each concrete provider owns its MCP/auth handlers plus the provider-specific
 * logic for converting native events/history into the app's normalized shape.
 */
export interface IProvider {
  readonly id: LLMProvider;
  readonly runtime: IProviderRuntime;
  readonly models: IProviderModels;
  readonly mcp: IProviderMcp;
  readonly auth: IProviderAuth;
  readonly skills: IProviderSkills;
  readonly sessions: IProviderSessions;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;
  /**
   * Transcript branching. Present only for providers that can materialise a
   * prefix of one conversation as an independent, resumable provider session;
   * its absence is what makes "fork session" unavailable.
   */
  readonly fork?: IProviderFork;
  /**
   * Transcript retitling. Present only for providers whose transcript carries
   * its own title, so a rename in CloudCLI reaches the provider's other tools.
   */
  readonly rename?: IProviderRename;
  /**
   * The permission settings the agent keeps in its own config files (rule
   * lists, approval defaults). Present for Claude Code, Codex and Antigravity;
   * the Permissions tab's file-backed controls read and write through it.
   */
  readonly permissions?: IProviderPermissions;
}

// ---------------------------
//----------------- PROVIDER PERMISSIONS INTERFACE ------------
/**
 * Reads and writes one agent's permission settings in that agent's own config
 * files, for Settings -> Agents -> Permissions.
 *
 * Implementations validate every value before writing, write atomically,
 * preserve whatever else the files hold, and never write outside the agent's
 * config folder.
 */
export interface IProviderPermissions {
  read(): Promise<AgentPermissionSettings>;
  write(update: AgentPermissionSettingsUpdate): Promise<AgentPermissionSettings>;
}

// ---------------------------
//----------------- PROVIDER RENAME INTERFACE ------------
/**
 * Transcript-retitling contract for one provider.
 */
export interface IProviderRename {
  /**
   * Records `title` as the session's name in its own transcript, the way the
   * provider's own rename command does, so every tool that lists the
   * provider's sessions shows it. Throws when the transcript cannot be found
   * or written.
   */
  renameSession(input: {
    providerSessionId: string;
    /** The session's working directory — how providers scope a session lookup. */
    projectPath: string;
    title: string;
  }): Promise<void>;
}

// ---------------------------
//----------------- PROVIDER FORK INTERFACE ------------
/**
 * Transcript-branching contract for one provider.
 */
export interface IProviderFork {
  /**
   * Copies a session's transcript, up to and including `upToAnchorId` (the
   * whole conversation when omitted), into a brand-new provider session.
   *
   * Returns the new provider-native id and the path of the artifact it wrote,
   * so the caller can insert the database row before the filesystem watcher
   * notices the file and indexes it as an unrelated session.
   */
  forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    /** The session's working directory — how providers scope a session lookup. */
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }>;
}

// ---------------------------
//----------------- PROVIDER MODEL INTERFACE ------------
/**
 * Model catalog contract for one provider.
 *
 * Implementations supply CloudCLI's curated predefined models and can inspect
 * provider-native session state. The Providers service merges these immutable
 * source-controlled definitions with user-created SQLite rows at read time.
 */
export interface IProviderModels {
  /**
   * Returns the curated predefined catalog owned by this provider adapter.
   */
  getSupportedModels(): Promise<ProviderModelsDefinition>;

  /**
   * Rebuilds a catalog that the adapter lists from outside the source tree,
   * and returns it. Only adapters with such a catalog implement it: Claude and
   * Codex while their CLI runs on Amazon Bedrock, and Antigravity, which asks
   * agy again past its cache. The Providers service falls back to
   * `getSupportedModels()` for the rest.
   */
  refreshSupportedModels?(): Promise<ProviderModelsDefinition>;

  /**
   * Reads the provider's own model restrictions and returns a filter that
   * leaves out the models they do not allow.
   *
   * `getSupportedModels()` already has them left out. The Providers service
   * applies the filter to the user's custom models, so one that names a
   * restricted model is not offered either. A model the adapter cannot place
   * must be kept. The filter itself is synchronous, so the service can read
   * rows, filter them and write in one step that no other request interrupts.
   * Only adapters whose CLI enforces such restrictions implement it: Claude.
   */
  readModelFilter?(): Promise<(options: ProviderModelOption[]) => ProviderModelOption[]>;

  /**
   * Reads the model the provider itself believes one session is running with.
   *
   * Only consulted for sessions the app has never recorded a model for — a
   * session started directly in the provider CLI, for example. Selecting a
   * model in the app is persisted on the session row instead, so adapters here
   * are read-only and must fall back to the catalog default when the
   * provider-specific lookup finds nothing.
   */
  getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel>;
}

// ---------------------------
//----------------- PROVIDER AUTH INTERFACE ------------
/**
 * Auth contract for one provider.
 *
 * Implementations should return a complete installation/authentication status
 * without throwing for normal "not installed" or "not authenticated" states.
 */
export interface IProviderAuth {
  /**
   * Checks whether the provider is installed and has usable credentials.
   */
  getStatus(): Promise<ProviderAuthStatus>;
  /**
   * Runs `--version` on the CLI this provider's chats use: the same check
   * `getStatus()` reports as `installed` and `installedVersion`, without the
   * credential lookup (which can take seconds). The providers module's CLI
   * update service reads versions through it.
   */
  checkInstalled(): CliVersionProbe;
}

// ---------------------------
//----------------- PROVIDER SKILLS INTERFACE ------------
/**
 * Skills contract for one provider.
 *
 * Implementations discover provider-native skill markdown locations and return
 * normalized skill records with the exact command syntax expected by that
 * provider. Each skill is read from a `SKILL.md` file under its skill directory.
 */
export interface IProviderSkills {
  /**
   * Lists all skills visible to this provider for the optional workspace.
   */
  listSkills(options?: ProviderSkillListOptions): Promise<ProviderSkill[]>;

  /**
   * Writes one or more global user-scoped skills for this provider.
   *
   * Implementations should install the supplied markdown entries into the
   * provider's writable user skill folder and return the normalized skill
   * records that were written.
   */
  addSkills(input: ProviderSkillCreateInput): Promise<ProviderSkill[]>;

  removeSkill(
    input: ProviderSkillRemoveInput,
  ): Promise<{ removed: boolean; provider: LLMProvider; directoryName: string }>;
}

// ---------------------------
//----------------- PROVIDER MCP INTERFACE ------------
/**
 * MCP contract for one provider.
 *
 * Implementations must map provider-native MCP config formats to shared
 * `ProviderMcpServer` records used by routes and frontend state.
 */
export interface IProviderMcp {
  listServers(options?: { workspacePath?: string }): Promise<Record<McpScope, ProviderMcpServer[]>>;
  listServersForScope(scope: McpScope, options?: { workspacePath?: string }): Promise<ProviderMcpServer[]>;
  upsertServer(input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer>;
  removeServer(
    input: { name: string; scope?: McpScope; workspacePath?: string },
  ): Promise<{ removed: boolean; provider: LLMProvider; name: string; scope: McpScope }>;
}

// ---------------------------
//----------------- PROVIDER SESSION INTERFACE ------------
/**
 * Session/history contract for one provider.
 *
 * Implementations normalize provider-specific events and message history into
 * shared transport shapes consumed by API routes and realtime streams.
 */
export interface IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  fetchHistory(sessionId: string, options?: FetchHistoryOptions): Promise<FetchHistoryResult>;

  /**
   * Resolves where a conversation must resume from so that the turn identified
   * by `anchorId`, and everything after it, is replaced.
   *
   * `resumeThroughId` is the last transcript row to KEEP — resuming is
   * inclusive of it — or `null` when the edited turn is the first prompt and
   * the conversation should start over. `found` is false when `anchorId` is not
   * in the transcript, which the caller must report rather than guess at.
   *
   * Implemented only by providers whose transcripts have stable per-row
   * identity; its absence is what makes "edit this message" unavailable.
   */
  resolveEditAnchor?(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }>;

  /**
   * Rewinds the session so `keepThroughId` is the last row of its
   * conversation, and points the session at whatever provider session now
   * holds it. `null` keeps nothing: the conversation starts over.
   *
   * Implemented only by providers whose runtime cannot resume a transcript
   * partway and have to branch instead. Codex is one — it has no
   * resume-at-a-row, so the rewind is a `thread/fork` that leaves the pre-edit
   * thread on disk and moves the session onto the copy. Providers that can
   * resume partway leave this undefined, and the anchor is handed to their
   * runtime as a resume option instead; that is the difference the edit
   * gateway branches on.
   */
  rewindSession?(sessionId: string, keepThroughId: string | null): Promise<void>;

  /**
   * Reads what one agent of a workflow run did, from the transcript the run
   * wrote for it, with the status its journal gives it. Returns `null` when the
   * run left no transcript for that agent.
   *
   * Implemented only by providers whose runtime spawns workflow agents; its
   * absence is what makes an agent's timeline unavailable in the card.
   */
  readWorkflowAgentActivity?(
    sessionId: string,
    runId: string,
    agentId: string,
  ): Promise<WorkflowAgentActivity | null>;
}

// ---------------------------
//----------------- PROVIDER SESSION SYNCHRONIZER INTERFACE ------------
/**
 * Session indexing contract for one provider.
 *
 * Implementations scan provider-specific session artifacts on disk and upsert
 * normalized session metadata into the database. The service layer uses this
 * interface for both full rescans and single-file incremental sync triggered
 * by filesystem watcher events.
 */
export interface IProviderSessionSynchronizer {
  /**
   * Scans provider session artifacts and upserts discovered sessions into DB.
   */
  synchronize(since?: Date): Promise<number>;

  /**
   * Parses and upserts one provider artifact file without running a full scan.
   */
  synchronizeFile(filePath: string): Promise<string | null>;
}
