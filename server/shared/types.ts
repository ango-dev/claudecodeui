import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/**
 * Providers supported by the unified server runtime.
 *
 * Use this as the source of truth whenever a function or payload needs to identify
 * a specific LLM integration.
 */
export type LLMProvider = 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity';

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  /** `more` puts an earlier model under the picker's "More models" submenu. */
  group?: 'more';
  /** The full model id this option runs, when it is an alias (`opus` runs `claude-opus-5-5`). */
  resolvesTo?: string;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Where a provider CLI that runs on Amazon Bedrock sends its requests, as far
 * as the CLI's own configuration says. A provider's auth adapter reads it, its
 * models adapter hands it to the Bedrock models service, and the service fills
 * a missing field the way the AWS SDK does: `AWS_PROFILE`, `AWS_REGION`, then
 * the Region of the profile.
 */
export type BedrockTarget = {
  /**
   * `runtime` lists inference profiles, the ids Bedrock Runtime takes. `mantle`
   * lists the models of the Mantle endpoint, which Codex's `amazon-bedrock`
   * provider calls.
   */
  endpoint: 'runtime' | 'mantle';
  /** AWS profile the CLI configuration names, when it names one. */
  profile?: string;
  /** AWS Region the CLI configuration names, when it names one. */
  region?: string;
  /**
   * AWS variables the CLI takes from its own configuration over the server
   * environment, such as the `env` block of Claude's `settings.json`: access
   * keys, `AWS_PROFILE`, `AWS_REGION`, or `AWS_BEARER_TOKEN_BEDROCK`. The
   * Bedrock models service applies them over its environment for one listing.
   * They may hold secrets: nothing stores them, and no API response carries them.
   */
  environment?: Record<string, string>;
  /**
   * `bearer` when the CLI authenticates with the Bedrock API key in
   * `AWS_BEARER_TOKEN_BEDROCK`, by its own precedence over the AWS profile.
   * The list calls then send the key as a bearer token.
   */
  authentication?: 'bearer';
};

/**
 * One active inference profile of a Region, as the Bedrock models service
 * lists it for the Claude and Codex model adapters.
 */
export type BedrockInferenceProfile = {
  /** The id a Bedrock Runtime request names as its model, such as `us.anthropic.claude-fable-5-2`. */
  id: string;
  /** AWS's own sentence on the Regions the profile routes to. */
  description: string;
  /** The foundation model the profile routes to, such as `anthropic.claude-fable-5-2`. */
  modelId: string;
  /** ISO 8601 time AWS created the profile. */
  createdAt: string;
};

/**
 * One foundation model of a vendor in a Region, as the Bedrock models service
 * lists it for the Claude model adapter.
 */
export type BedrockFoundationModel = {
  id: string;
  /** AWS's display name, such as `Claude Fable 5.2`. */
  name: string;
  /** True once AWS has announced the model's end of life. It still answers until then. */
  legacy: boolean;
};

/**
 * State of a model catalog that an adapter builds from Amazon Bedrock. Present
 * on a catalog only while the provider's CLI runs on Bedrock. The model library
 * shows it next to its Refresh button.
 */
export type ProviderModelsBedrockSource = {
  /** AWS Region whose models were listed. */
  region: string;
  /** ISO 8601 time of the last listing that succeeded; null before the first. */
  refreshedAt: string | null;
  /**
   * Why the last attempt failed: Bedrock could not be asked, or the catalog
   * could not be stored. It describes the listing attempt alone. Which options
   * a merged catalog shows depends on the adapter's fallback and on "use only
   * my models" as well.
   */
  error?: string;
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /**
   * Set by the Claude and Codex adapters while their CLI runs on Amazon
   * Bedrock. It describes the last Bedrock listing: its Region, its time, and
   * why it failed. It says nothing about which options `OPTIONS` holds: a
   * failed listing leaves the adapter's fallback there, and "use only my
   * models" leaves the custom rows alone. The Providers service passes it
   * through to merged catalogs. Absent everywhere else.
   */
  BEDROCK?: ProviderModelsBedrockSource;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 * `isFallback` marks that case, so a session really running on the catalog
 * default can be told apart from a lookup that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};

/**
 * Message/event variants emitted by provider adapters and normalized transports.
 *
 * Keep this union in sync with event kinds produced by provider session adapters.
 */
export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_resolved'
  | 'permission_cancelled'
  | 'session_created'
  | 'history_truncated'
  | 'task_notification'
  | 'task_status';

/**
 * Event kinds added by the chat gateway layer on top of provider message kinds.
 *
 * These are app-level realtime events (subscription acks, sidebar deltas,
 * project loading progress, protocol failures, scheduled-message changes) that
 * are not produced by any provider adapter. Together with `MessageKind` they
 * form the complete set of `kind` values a websocket client can receive, so
 * the frontend only ever needs one kind-based switch.
 */
export type GatewayEventKind =
  | 'chat_subscribed'
  | 'session_upserted'
  | 'loading_progress'
  | 'protocol_error'
  | 'side_question'
  | 'scheduled_messages_changed'
  | 'chat_schedules_changed';

/**
 * Complete set of `kind` values emitted to websocket clients.
 *
 * Every server-to-client websocket frame carries a `kind` from this union.
 * Provider runtimes emit `MessageKind` values; gateway services emit
 * `GatewayEventKind` values.
 */
export type ServerEventKind = MessageKind | GatewayEventKind;

// ---------------------------
//----------------- SIDE QUESTION TYPES ------------
/**
 * Status of a side question being answered on the side in parallel.
 */
export type SideQuestionStatus = 'running' | 'done' | 'error';

/**
 * A question asked while a session runs, with its answer accumulated as it streams.
 *
 * Side questions run independently on the provider's runtime and are never
 * part of the main conversation history. The client can inspect their state
 * in real time and dismiss them if needed.
 */
export type SideQuestion = {
  id: string;
  sessionId: string;        // app session id
  question: string;
  answer: string;           // '' until text arrives; partial while running
  status: SideQuestionStatus;
  error: string | null;
  model: string | null;
  createdAt: string;        // ISO
  finishedAt: string | null;
};

/**
 * Real-time event for side question state changes, broadcast to all chat clients.
 *
 * `started` and `done` include the whole row; `delta` carries incremental text;
 * `error` marks failure and may carry the existing row on a duplicate id or null
 * on other refusals. `dismissed` is sent when a side question is dismissed,
 * running or not, so every tab drops the id instead of leaving it pending
 * until a full reload. Every event is broadcast to every connected chat client
 * so side-by-side tabs stay in sync.
 */
export type SideQuestionEvent = {
  kind: 'side_question';
  sessionId: string;            // app session id
  sideQuestionId: string;
  phase: 'started' | 'delta' | 'done' | 'error' | 'dismissed';
  text?: string;                // delta only: the next piece of the answer
  error?: string;               // error only
  sideQuestion?: SideQuestion;  // started, done, and error when a row exists: the whole row
  timestamp: string;            // ISO, when the server sent it
};

/**
 * Request payload for asking a side question on the provider runtime.
 *
 * `appSessionId` is the user-facing session being asked about; `providerSessionId`
 * is the provider's own native session id needed for context (or null). `projectPath`
 * is the working directory for read-only tools. `model` is what the client asked for.
 */
export type SideQuestionRequest = {
  appSessionId: string;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  model: string | null;     // what the client asked for
  signal: AbortSignal;
};

/**
 * Output callback for receiving streamed text of a side question answer.
 *
 * Implementations call `delta(text)` each time a piece of the answer arrives.
 */
export type SideQuestionSink = { delta(text: string): void };

/**
 * Result of asking a side question on the provider runtime.
 *
 * `status: 'done'` carries the complete final answer; `status: 'error'` carries
 * what text was delivered before failure plus the error message.
 */
export type SideQuestionOutcome =
  | { status: 'done'; answer: string }
  | { status: 'error'; error: string; answer: string };

/**
 * Side-question capability of a provider runtime.
 *
 * The service layer calls this method on the runtime to ask a question on the
 * side while a session is active, using whatever path the provider's own
 * runtime implements. It never rejects: all failures are returned as error
 * outcomes.
 */
export type SideQuestionRuntime = {
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
};

/**
 * The one place a side question's mutable state lives.
 *
 * It holds `SideQuestion` objects directly, so the service, the history
 * route and the websocket handler all read and write the same object and no
 * row-to-wire mapping is needed. Side questions are deliberately in memory
 * only: a CloudCLI restart is a clean slate, and `createdAt`/`finishedAt` are
 * ISO strings, not database timestamps. Used by
 * `server/modules/providers/services/side-questions.store.ts` (the only
 * implementation) and `side-questions.service.ts` (the only consumer).
 */
export type InMemorySideQuestionsStore = {
  /** Inserts a fresh question as `running` and returns it. */
  create(input: {
    id: string;
    sessionId: string;
    question: string;
    model: string | null;
  }): SideQuestion;
  /** The whole question, whatever its status, or null once deleted. */
  getById(id: string): SideQuestion | null;
  /** Appends streamed text to the answer; a no-op once deleted. */
  appendAnswer(id: string, text: string): void;
  /** Settles a running question; a no-op once deleted. */
  finish(id: string, outcome: SideQuestionOutcome): void;
  /** The session's questions, oldest first. */
  listForSession(sessionId: string): SideQuestion[];
  /** Deletes one question of one session. Reports whether anything went. */
  delete(sessionId: string, id: string): boolean;
};

/** The owning project as it appears inside a `session_upserted` delta. */
export type SessionUpsertedProject = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
};

/**
 * The `session_upserted` sidebar delta, built only by
 * `modules/websocket/services/session-upsert-broadcast.service.ts`.
 *
 * Typed rather than assembled as an untyped object literal because the payload
 * used to be built in two places and silently drifted apart: one copy set
 * `providerSessionId` and the other did not, and nothing could detect it.
 *
 * `providerSessionId` is how a client recognises that a row it is currently
 * showing has been merged into its canonical app-session row, so it is always
 * present — `null` only while the provider has not reported an id yet.
 */
export type SessionUpsertedEvent = {
  kind: 'session_upserted';
  sessionId: string;
  providerSessionId: string | null;
  provider: LLMProvider;
  session: {
    id: string;
    summary: string;
    messageCount: number;
    lastActivity: string;
    /** App-facing parent id; null for a session without a recorded fork source. */
    forkedFromSessionId?: string | null;
    /** Active ancestors outside the current page, for the Projects tree only. */
    forkAncestors?: SessionForkAncestor[];
  };
  project: SessionUpsertedProject | null;
  timestamp: string;
};

/**
 * Minimal ancestor context for the Projects sidebar, shared by the database,
 * projects and WebSocket modules. IDs are canonical app IDs. Only active
 * ancestors in the same project and provider are included. These rows do not
 * belong to the paginated session slice and must not advance its offset.
 */
export type SessionForkAncestor = {
  id: string;
  provider: LLMProvider;
  summary: string;
  lastActivity: string;
  forkedFromSessionId: string | null;
};

//----------------- SESSION PINS ------------

/**
 * A visible pinned session joined to its owning project by the Database module.
 * Providers converts it to a sidebar summary without reading transcripts or
 * depending on project pagination. IDs are stable app IDs. The database returns
 * these records in newest-pin-first order, independently of session activity.
 * Nullable project fields support sessions whose project was removed.
 */
export type SessionPinRecord = {
  session_id: string;
  /** Canonical app parent id, used with bounded active ancestry in pin summaries. */
  forked_from_session_id: string | null;
  provider: LLMProvider;
  project_id: string | null;
  project_path: string | null;
  custom_project_name: string | null;
  custom_name: string | null;
  last_activity: string | null;
};

// ---------------------------

/**
 * One earlier part of a conversation whose context was cleared, shared by the
 * database module (which records it) and the providers module (which reads it
 * back as history). `providerSessionId` and `jsonlPath` address the provider
 * transcript the session ran on before the clear; `jsonlPath` is null when the
 * provider keeps no per-session file. `clearedAt` is an ISO timestamp and is
 * where the "context cleared" marker sits in the stitched history. Segments
 * are read-only: nothing resumes, edits or forks from them.
 */
export type ClearedContextSegment = {
  providerSessionId: string;
  jsonlPath: string | null;
  clearedAt: string;
};

/**
 * Provider-neutral message envelope used in REST responses and realtime channels.
 *
 * Every provider-specific message must be converted into this shape before being
 * emitted outside provider-specific modules.
 */
/**
 * A compaction, as the transcript records it.
 *
 * `running` is the status the CLI sends when it starts compacting, `done` the
 * boundary it sends when it has, `failed` a compaction that did not finish.
 * The token counts and duration only come with a boundary.
 */
export type CompactionInfo = {
  phase: 'running' | 'done' | 'failed';
  /** Whether the user asked for it or the context window did. */
  trigger?: 'manual' | 'auto';
  /** Tokens the conversation held before and after, when the boundary reports them. */
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string | null;
};

export type NormalizedMessage = {
  id: string;
  /**
   * The provider's own identifier for the transcript row this message came
   * from, when the provider has stable per-row identity (today: Claude's
   * `uuid`). It is what "edit this message" and "fork from here" address, so it
   * has to survive a reload — never a value this app synthesized.
   */
  transcriptAnchorId?: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Monotonic sequence number assigned by the chat run registry when a live
   * event is forwarded to the websocket. It carries on across a session's
   * runs rather than restarting with each. History messages loaded over
   * REST do not carry it. Clients use it with `chat.subscribe` to replay only
   * the live events they missed across websocket reconnects.
   */
  seq?: number;
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * The model that produced this assistant message, as the provider reported
   * it on the transcript row (today: Claude's `message.model`, e.g.
   * `claude-opus-5`). Absent on user turns — no provider records which model a
   * request went out with — and absent when the provider named a placeholder
   * such as `<synthetic>`, so a locally-fabricated notice is never labelled
   * with a model it did not run on.
   */
  model?: string;
  /**
   * Optional display-oriented metadata used by providers that need to expose
   * richer transcript artifacts without introducing a brand-new message kind.
   *
   * Current Claude usage:
   * - local slash commands expose parsed command fields
   * - compact summaries are flagged so the UI can treat them differently later
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Set on the row that stands in for a compaction, so the UI can draw it as one. */
  compact?: CompactionInfo;
  /**
   * Set on the row marking where the session's context was cleared: the model
   * remembers nothing above it. Synthesized by the sessions service between
   * two parts of a conversation, never read from a provider transcript.
   */
  contextCleared?: boolean;
  /**
   * Set on the row saying CloudCLI restarted while the session was working,
   * and whether the session was resumed. Synthesized by the sessions service
   * from the session's stored notices, never read from a provider transcript.
   */
  restartNotice?: SessionRestartNotice;
  /**
   * Set on the row saying CloudCLI stopped waiting for the session's
   * background work. Built by the providers module from the session's stored
   * notice, both live and in history, under the same id so a client keeps one.
   */
  backgroundWaitNotice?: SessionBackgroundWaitNotice;
  images?: unknown;
  /** Non-image files attached to a user turn after provider history normalization. */
  files?: unknown;
  /**
   * Set only on the user row the chat gateway puts at the start of every run:
   * the turn's own prompt, which no provider echoes. Live-only — history
   * never carries it — so clients treat the row like their optimistic echo
   * and retire it once the persisted transcript holds the same message.
   */
  isTurnPrompt?: boolean;
  /**
   * Set on the live row that completes text the run has been streaming as
   * `stream_delta` frames: the row is the final form of that stream, so a
   * client replaces the stream in progress with it instead of showing both.
   * Live-only. The `stream_end` that follows closes the stream for a client
   * that does not know the flag.
   */
  streamed?: boolean;
  /**
   * On a turn-prompt row, the ids of the queued messages the turn was made of
   * (a queued turn can combine several), so clients drop their queue cards
   * as soon as the turn starts.
   */
  queuedMessageIds?: string[];
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content?: string;
    isError?: boolean;
    toolUseResult?: unknown;
  };
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  /**
   * Timeline of everything a subagent did, attached to the `tool_use` that
   * spawned it. Present for Claude `Agent`/`Task` calls and Codex
   * `spawn_agent` calls; absent for every other tool.
   */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of the subagent this `tool_use` spawned. */
  subagent?: SubagentInfo;
  /** The workflow run this `tool_use` launched, read from its journal on disk. */
  workflow?: WorkflowInfo;
  /** Stored memory the reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  toolUseResult?: unknown;
  sequence?: number;
  rowid?: number;
  /**
   * `task_status` fields: one lifecycle event of a background task the live
   * run is tracking. `taskId` is the provider's task handle; `toolUseId` names
   * the call that launched it and is absent on `updated`, which the SDK keys by
   * task id alone. `status` and `summary` above carry the event's own.
   */
  event?: 'started' | 'progress' | 'updated' | 'notification';
  taskId?: string;
  toolUseId?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  usage?: TaskUsage;
  outputFile?: string;
  /** A workflow's `progress` only: where each agent the run spawned stands. */
  agents?: WorkflowAgentProgress[];
  [key: string]: unknown;
};

/**
 * What a background task has spent so far, as the CLI reports it on
 * `task_progress` and `task_notification`.
 */
export type TaskUsage = {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
};

/**
 * One background task a live session still has outstanding — a spawned
 * agent, a workflow run or a backgrounded command — as the runtime tracks it
 * from the stream's `task_started` until the event that settles it.
 *
 * `taskId` is the handle a stop request names; `toolUseId` is the call that
 * launched it, which is how the client pairs the task with its card.
 * `startedAt` is the server clock at `task_started`, so a session whose turn
 * has ended can still report how long its work has been going.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  taskType: string;
  description: string;
  workflowName?: string;
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/**
 * Why sending the next turn of a session would stop the background work its
 * held process is running, because a new process has to take the turn:
 * - `edit`: the turn replaces an earlier message, which resumes the transcript
 *   partway and so needs a process of its own;
 * - `cwd`: the turn runs in another working directory than the process;
 * - `effort`: the turn's reasoning effort, resolved for its model, differs
 *   from the one the process runs at, and that cannot be changed while it runs
 *   (a Claude SDK without `applyFlagSettings`);
 * - `permissionMode`: the turn's permission mode needs another sandbox than
 *   the one the held process's thread runs in (Codex: plan mode is read-only,
 *   Bypass has none; approval policy and reviewer switch per turn);
 * - `unavailable`: no held process can take a turn right now (it is mid-turn,
 *   winding down, or was replaced).
 */
export type BackgroundWorkStopReason = 'edit' | 'cwd' | 'effort' | 'permissionMode' | 'unavailable';

/**
 * What sending a turn with given options would do to the session's
 * outstanding background work. `stops` is false when the session has no such
 * work or its held process would take the turn; `reason` is set only when
 * `stops` is true. Previews only — nothing is sent or recorded to answer it.
 *
 * `losesUnreadResults` is set (with `stops`) when the held process is one
 * kept idle after its work ended (`IProviderRuntime.listIdleProcesses`):
 * nothing runs to stop, but a new process loses what only that process could
 * still give the agent — Codex subagents' results the parent has not read.
 * Nothing waits on it, since nothing runs: the composer only warns before the
 * send, and the send (or a queued turn, which the dispatcher sends at once)
 * lets that process go.
 */
export type SendBackgroundWorkImpact = {
  stops: boolean;
  reason?: BackgroundWorkStopReason;
  losesUnreadResults?: boolean;
};

/**
 * How a stop requested outside the chat socket went — the session stop and
 * per-task stop routes plugins reach through their host API. The stop itself
 * is the chat's own (`chat.abort`, `chat.stop-task`), so a `stopped` turn ends
 * exactly as if the user had pressed Stop:
 * - `stopped`: the turn (or task) was stopped;
 * - `not_running`: the session has no running turn (or no such running
 *   background task) — nothing was done;
 * - `not_found`: no session with that id (app id, or the provider's own id);
 * - `forbidden`: the session's run was started by another signed-in user;
 * - `failed`: the provider could not carry out a task stop (`error` says why).
 * `sessionId` is the app session id the request resolved to, when it did.
 */
export type SessionStopResult = {
  status: 'stopped' | 'not_running' | 'not_found' | 'forbidden' | 'failed';
  sessionId: string | null;
  error?: string;
};

/**
 * Where one agent of a running workflow stands, as the SDK reports it on the
 * run's `task_progress` events.
 *
 * An entry the script has queued but not yet started has no `agentId` and is
 * identified by `index` alone; once the agent runs, `agentId` names the
 * transcript it writes. `lastToolName` and `lastToolSummary` are the agent's
 * own latest tool call — unlike the event's task-level `last_tool_name`, which
 * for a workflow is the current agent's label.
 */
export type WorkflowAgentProgress = {
  index: number;
  label?: string;
  /** The title of the script phase the agent runs under, when it has one. */
  phase?: string;
  agentId?: string;
  model?: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  resultPreview?: string;
};

/**
 * One workflow agent's recorded timeline, read from its transcript on demand
 * when the card is opened — the SDK never streams an agent's own rows to the
 * parent session, so this is the only way to see what it did.
 *
 * `activityCount` is the full length of the timeline; `activity` is capped
 * for transport like a subagent's `subagentTools`.
 */
export type WorkflowAgentActivity = {
  agent: {
    id: string;
    label?: string;
    model?: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
  };
  activity: SubagentActivity[];
  activityCount: number;
};

/**
 * One agent a workflow run spawned, as its journal records it.
 *
 * `label` and `phase` are whatever the script passed when it spawned the
 * agent; older scripts passed neither. An agent with a `started` record and no
 * `result` or `failed` one is still running as far as the journal knows.
 */
export type WorkflowAgentInfo = {
  id: string;
  label?: string;
  phase?: string;
  /** `stopped` is an agent the journal never settled although the run itself has — abandoned by a stop or a resume that re-ran the step. */
  status: 'running' | 'completed' | 'failed' | 'stopped';
};

/**
 * A `Workflow` tool call's run, attached to the `tool_use` that launched it.
 *
 * `status` follows the same rule as a background agent's: the task
 * notification's word when one exists, else `running` only while the process
 * that launched it is still up, else `stopped`. The agent list and counts come
 * from `<transcriptDir>/journal.jsonl`; both are empty when the run left no
 * journal behind (a fork copies only the parent's transcript).
 */
export type WorkflowInfo = {
  runId: string;
  name: string;
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  agents: WorkflowAgentInfo[];
  agentCounts: { total: number; completed: number; failed: number; running: number; stopped: number };
  scriptPath?: string;
};

/**
 * One stored memory an assistant reply drew on.
 *
 * Codex appends these to a reply that used its memory files, naming the file
 * and line range it read plus a short note on what it took from there. The
 * transcript shows them as a footnote so a memory-derived claim is traceable
 * rather than arriving as an unattributed assertion.
 */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/**
 * One entry in a subagent's recorded timeline.
 *
 * Providers store a subagent's work in a separate transcript (Claude:
 * `<session>/subagents/agent-<id>.jsonl`; Codex: a sibling rollout keyed by
 * `agent_thread_id`). Both are flattened into this shape so the transcript can
 * replay a subagent's run with the same renderers the main thread uses.
 *
 * `kind` decides which fields matter: `tool` uses the tool fields, `text` and
 * `thinking` use `content`. Consumers must not assume tool fields exist on the
 * text kinds.
 */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking';
  timestamp?: string;
  /** Tool-call identity; only set when `kind` is `tool`. */
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: { content?: string; isError?: boolean } | null;
  /** Message body; only set when `kind` is `text` or `thinking`. */
  content?: string;
};

/**
 * Identity and lifecycle of one spawned subagent, normalized across providers.
 *
 * `status` is `running` until the call that spawned the agent resolves. After
 * that it is whatever the provider reported — Claude's task notification
 * carries one — and `completed` when the provider reported nothing. A failed
 * tool call *inside* the agent is not a failed agent, so it is never inferred
 * from the transcript. A background agent whose session process ended before
 * it reported is `stopped`: no outcome exists and none is coming.
 */
export type SubagentInfo = {
  /** Provider-native agent id — Claude `agentId`, Codex `agent_thread_id`. */
  id: string;
  /** Human-facing label: Claude's agent type, or Codex's assigned nickname. */
  name?: string;
  /** Agent type/preset when the provider records one (Claude `agentType`). */
  type?: string;
  /** One-line task summary shown in the collapsed header. */
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** Model the subagent ran on, when the provider records it. */
  model?: string;
  /**
   * How many activities the agent actually recorded. It exceeds
   * `subagentTools.length` when a long run was truncated for transport, which
   * lets the UI say so instead of silently showing a partial timeline.
   */
  activityCount?: number;
  /**
   * The provider gave no account of the agent's own steps — only its task and
   * its result — so the card says so instead of opening onto an empty
   * timeline. Set by Antigravity when agy reported nothing from the agent's
   * own session, and by Codex when the agent's rollout could not be found.
   * Never set while the steps may still arrive.
   */
  activityUnavailable?: boolean;
};

/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  setSessionId?(sessionId: string): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
};

export type ProviderPermissionDecision = {
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
};

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  listPending(sessionId: string): unknown[];
};

/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  isProviderInstalled(): Promise<boolean>;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  // `interrupt()`'s return type is `unknown` rather than the SDK's own
  // `SDKControlInterruptResponse | undefined` (@anthropic-ai/claude-agent-sdk
  // 0.3.311): no caller here reads the resolved value, and widening it keeps
  // this structural type assignable from both the real `query()` (whose
  // return type is the SDK's own `Query`) and a test's scripted stand-in.
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    interrupt(): Promise<unknown>;
    stopTask?(taskId: string): Promise<void>;
    /** Takes a message written to stdin back out of the CLI's queue; true when it had not been read. */
    cancelAsyncMessage?(messageId: string): Promise<boolean>;
    /** Live switches a held process takes when the next turn changes model, permission mode or effort. */
    setModel?(model?: string): Promise<void>;
    setPermissionMode?(mode: string): Promise<unknown>;
    /** Merges settings into the running session, such as `effortLevel`; null puts a key back to its default. */
    applyFlagSettings?(settings: Record<string, unknown>): Promise<void>;
  };
  /**
   * Stores the notice that a session stopped waiting for its background work
   * in the session's history, and returns the row to send live (the same row
   * the history reads back, so a client keeps one copy), or null when it could
   * not be stored. Production wires it to the providers module's notice
   * service; leaving it unset (tests without a database) keeps the notice
   * live-only.
   */
  postBackgroundWaitNotice?: (input: {
    sessionId: string;
    provider: LLMProvider;
    silentForMs: number;
    /** Set by the Codex runtime, whose holds wait for spawned agents (see SessionBackgroundWaitNotice). */
    waitedFor?: SessionBackgroundWaitNotice['waitedFor'];
    at: Date;
  }) => NormalizedMessage | null;
  /**
   * Opens a run for a turn the agent starts by itself while its process is
   * held for background work (a finished command or a watcher wakes it), and
   * returns the writer to stream it to. As a run it can be stopped, written
   * into and rejoined like any other. Null when the session already has a run
   * going. Production wires it to the chat run registry; unset (tests, no app
   * session), the turn streams on after its predecessor's `complete`.
   */
  openAgentTurn?: (input: {
    sessionId: string;
    providerSessionId: string | null;
    userId: string | number | null;
  }) => ProviderRuntimeWriter | null;
};

export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 *
 * `transcriptPath` reads that transcript file instead of the one the session
 * row points at. It is how an earlier part of a conversation — one its context
 * was cleared off — is read back, and must be paired with that part's own
 * `providerSessionId`. Only readers that parse a per-session file honour it.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
  transcriptPath?: string;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- ANTIGRAVITY ACP SESSION STATE ------------
/**
 * One selectable value of an Agent Client Protocol session config option.
 *
 * `value` is what `session/set_config_option` takes; `name` is the label the
 * agent shows for it. Grouped option lists are flattened into this shape by the
 * Antigravity ACP client before any consumer sees them.
 */
export type AntigravityConfigOptionValue = {
  value: string;
  name: string;
  description?: string;
};

/**
 * One ACP session config option as `agy acp` reports it in `session/new`,
 * `session/load`, `session/resume` and `config_option_update`.
 *
 * Verified against agy 1.5.19: it reports `model` (category `model`, the model
 * family such as `gemini-3.8-flash`), `thought_level` (category
 * `thought_level`, the reasoning effort, whose values change with the model)
 * and `mode` (category `mode`). Only `select` options are kept; a boolean
 * option keeps its stringified value and no values.
 */
export type AntigravityConfigOption = {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AntigravityConfigOptionValue[];
};

/**
 * The session state `agy acp` returns from `session/new`, `session/load` and
 * `session/resume`, normalized by the Antigravity ACP client.
 *
 * `models` is ACP's unstable model list: in agy 1.5.19 every model id has its
 * reasoning effort baked in (`gemini-4-neon-high`), while `configOptions`
 * carries the same choice split into family and thought level. `tierName` is
 * the account's plan as agy names it (`_meta.antigravity.tier.name`, for
 * example "Google AI Pro"). Used by the Antigravity models provider (catalog)
 * and runtime (model, effort and mode switching).
 */
export type AntigravitySessionState = {
  sessionId: string | null;
  currentModelId: string | null;
  availableModels: Array<{ modelId: string; name: string; description?: string }>;
  currentModeId: string | null;
  availableModes: Array<{ id: string; name: string; description?: string }>;
  configOptions: AntigravityConfigOption[];
  tierName: string | null;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

// ---------------------------
//----------------- AGENT SETTINGS CAPABILITY TYPES ------------
/**
 * Whether one agent supports one control on its Settings -> Agents page.
 *
 * An unsupported control is still drawn, disabled, with the reason next to it,
 * so every agent shows the same page. `reason` is a translation key under the
 * client's `settings:agents.unsupported` namespace (for example `codexNoSse`),
 * never prose, so the wording stays in the locale files.
 */
export type AgentSettingSupport = { supported: true } | { supported: false; reason: string };

/** The tabs every agent's Settings -> Agents page has, in display order. */
export type AgentSettingsTab = 'account' | 'model' | 'permissions' | 'mcp' | 'skills' | 'sessions';

/**
 * The three permission rule lists the Permissions tab edits. They map onto each
 * agent's own words: Claude's allow/deny tool lists, Codex's `allow`/`prompt`/
 * `forbidden` prefix-rule decisions, agy's `permissions.allow/ask/deny`.
 */
export type AgentPermissionRuleList = 'allow' | 'ask' | 'deny';

/**
 * One editable default an agent keeps in its own config file (Claude's
 * `permissions.defaultMode`, Codex's `approval_policy`/`sandbox_mode`, agy's
 * `toolPermission`). `options` are the values the agent accepts; the client
 * also offers "not set", which removes the key so the agent's default applies.
 */
export type AgentPermissionDefaultField = {
  key: string;
  file: string;
  options: string[];
};

/**
 * Static description of what one agent's Settings -> Agents page can offer,
 * served inside the provider capability matrix. Used by the client to draw the
 * same tabs and controls for every agent, enabling or disabling each one from
 * here instead of branching on the agent id.
 */
export type AgentSettingsCapabilities = {
  tabs: AgentSettingsTab[];
  permissions: {
    /** The "Skip permission prompts" switch, sent with each run as `toolsSettings.skipPermissions`. */
    skipPrompts: AgentSettingSupport;
    /**
     * Where the rule lists live: CloudCLI's own preferences (passed with every
     * run) or a file of the agent's that CloudCLI writes.
     */
    ruleStorage: { kind: 'preferences' } | { kind: 'file'; path: string };
    ruleLists: Record<AgentPermissionRuleList, AgentSettingSupport>;
    /** Which rule grammar the lists take; picks the client's placeholder and examples. */
    ruleSyntax: 'claude-tool' | 'codex-prefix' | 'antigravity-grant';
    /** Rules offered as one-click additions to the allow list. */
    quickAddRules: string[];
    defaults: AgentPermissionDefaultField[];
    /** Read-only rules the agent also applies from files CloudCLI does not edit. */
    externalRules: AgentSettingSupport;
  };
  mcp: {
    scopes: Record<McpScope, AgentSettingSupport>;
    transports: Record<McpTransport, AgentSettingSupport>;
    fields: Record<'cwd' | 'env' | 'headers' | 'envVarNames' | 'bearerTokenEnvVar', AgentSettingSupport>;
    /** Display paths of the files each supported scope is stored in. */
    configPaths: Partial<Record<McpScope, string>>;
  };
  skills: {
    support: AgentSettingSupport;
    /** Display path of the folder "Add Skill" installs into. */
    installPath: string;
    /** How a skill is invoked in the composer (`/name` or `$name`). */
    commandPrefix: string;
  };
  sessions: {
    /**
     * Listing CloudCLI's sessions in the agent's own IDE: `configurable` (the
     * user's switch decides), `always` (the agent always lists them and offers
     * no way out) or `unsupported` (the agent's IDE cannot list them).
     */
    ideListing: {
      mode: 'configurable' | 'always' | 'unsupported';
      ide: string;
      reason?: string;
    };
  };
};

/**
 * One file of rules an agent applies that CloudCLI shows but does not edit
 * (Claude's user and managed settings files, Codex's other `.rules` files).
 * `missing` and `invalid` files carry empty lists so one bad file never hides
 * the rest.
 */
export type AgentExternalRuleSource = {
  id: string;
  path: string;
  status: 'ok' | 'missing' | 'invalid';
  allow: string[];
  ask: string[];
  deny: string[];
};

/**
 * The permission settings an agent keeps in its own files, as the Permissions
 * tab reads and writes them. `rules` is null for an agent whose rule lists live
 * in CloudCLI's preferences instead (Claude). `defaults` holds each
 * `AgentPermissionDefaultField.key`'s current value, null when unset, or
 * `custom` when the file holds a value the select cannot show.
 */
export type AgentPermissionSettings = {
  rules: Record<AgentPermissionRuleList, string[]> | null;
  defaults: Record<string, string | null>;
  externalSources: AgentExternalRuleSource[];
};

/**
 * A change to `AgentPermissionSettings`: lists replace the stored lists whole,
 * a default of null removes the key. Omitted parts stay as they are.
 */
export type AgentPermissionSettingsUpdate = {
  rules?: Partial<Record<AgentPermissionRuleList, string[]>>;
  defaults?: Record<string, string | null>;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * What running a CLI's `--version` revealed, as returned by `probeCliVersion`.
 *
 * `installed` says only that the command could be started (or started and was
 * too slow to answer); it ignores the exit code, which is reported separately
 * for callers that also require a clean exit. `version` is null whenever the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * One chat message queued to be sent when its session is next idle, read into
 * the shape the dispatcher sends it in.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued.
 * `separate` is set (only ever to `true`) when the user chose "Queue
 * separately": with "Combine queued messages" on, such a message is still sent
 * as a turn of its own, never merged with the messages queued before or after
 * it (see planQueuedTurn). `session_drafts.queued_message` stores a list of
 * these, oldest first, each also carrying the client id it is removed by; the
 * dispatcher sends one per turn. Produced by `readQueuedChatMessage`, which the
 * User module uses to validate a message before queueing it and the Scheduled
 * Messages dispatcher uses to read the one it sends.
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
  separate?: true;
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- PROMPT PRESET PERSISTENCE TYPES ------------
/**
 * One `prompt_presets` row as the database repository returns it.
 *
 * Produced by `promptPresetsDb` and mapped to the client-facing preset shape by
 * the Prompt Presets service. `project_id` is NULL for a global preset (offered
 * in every project). Timestamps are ISO-8601 UTC strings; `last_used_at` is
 * NULL until the preset is first used.
 */
export type PromptPresetRow = {
  id: string;
  user_id: number;
  project_id: string | null;
  title: string;
  content: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

/**
 * Fields a prompt preset update may change, already validated by the Prompt
 * Presets service. An omitted field is left as stored; `projectId: null` makes
 * the preset global and a string moves it to that project.
 */
export type PromptPresetChanges = {
  title?: string;
  content?: string;
  projectId?: string | null;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks and recursively
 * attaches `children` only while the requested depth permits traversal. The
 * frontend uses the absolute `path` as the stable identifier for editor and
 * file-operation requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
  /** Only when everything is listed: `.gitignore`, or the built-in list, leaves this out of the usual tree. */
  isIgnored?: boolean;
  /** A directory whose contents were not read, because it is ignored or too deep; list it by its path to get them. */
  isUnread?: boolean;
  children?: FileTreeNode[];
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  // Streamed rather than returned as an array so a directory with millions of
  // children is abandoned at the entry limit instead of being materialized.
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly.
 */
export type FileTreeProjectGateway = {
  getProjectPathById(projectId: string): string | null | Promise<string | null>;
};

/**
 * Workspace validation boundary used by filesystem browsing and folder creation.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, workspace policy, MIME detection, concurrency,
 * and logging are all explicit so service construction has no hidden process,
 * repository, or machine-wide defaults.
 */
export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  logger: FileTreeLogger;
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  readTextFile(projectId: string, filePath: string): Promise<{ content: string; path: string }>;
  openFile(projectId: string, filePath: string): Promise<{ contentType: string; stream: Readable }>;
  saveTextFile(projectId: string, filePath: string, content: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  listProjectFiles(
    projectId: string,
    options?: { respectGitignore: boolean; showAll?: boolean },
  ): Promise<FileTreeNode[]>;
  /** What one directory holds, ignored entries included, with nothing below it read. */
  listProjectDirectory(projectId: string, directoryPath: string): Promise<FileTreeNode[]>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Uploaded audio accepted by the Voice transcription service.
 *
 * Routes translate Multer's transport-specific file object into this minimal
 * shape so the service does not depend on Express or Multer types.
 */
export type VoiceAudioUpload = {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  transcribe(input: {
    audio: VoiceAudioUpload;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<{ text: string }>>;
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

// ---------------------------
//----------------- OUTBOUND NOTIFICATION DELIVERY TYPES ------------
/**
 * Why one outbound HTTP attempt of a notification channel failed.
 *
 * Produced by the notifications module's shared poster (outbound-delivery
 * service) and stored, unchanged, in a channel's last delivery outcome, where
 * the Settings client maps each value to a localized reason:
 * - `blockedAddress`: the hostname resolved to a link-local, metadata,
 *   multicast, unspecified or reserved address, so no socket was opened.
 * - `timeout`: no full answer within the attempt's time budget.
 * - `redirect`: a 3xx answer; redirects are never followed.
 * - `httpStatus`: any other non-2xx answer (`status` holds it).
 * - `network` / `tls`: the connection or its certificate failed.
 */
export type OutboundDeliveryAttemptError = 'blockedAddress' | 'timeout' | 'redirect' | 'httpStatus' | 'network' | 'tls';

/**
 * Result of one outbound HTTP attempt, as the webhook and Discord channels see it.
 *
 * `retryable` says whether the same request may be sent again (timeouts,
 * network errors, 408, 429 and 5xx). `headers` is set whenever the receiver
 * answered. `body` is set only when the caller asked to read the body for
 * that status, holds at most a few kilobytes, and must never be logged or
 * stored: it exists so a channel can read rate-limit hints such as Discord's
 * `retry_after`.
 */
export type OutboundDeliveryAttempt = {
  status: number | null;
  error: OutboundDeliveryAttemptError | null;
  retryable: boolean;
  headers: Record<string, string | string[] | undefined> | null;
  body: string | null;
};

/**
 * What a chat run last said, as the chat showed it, for notification channels
 * that preview a finished run's reply (Discord).
 *
 * Produced by the websocket module's chat run registry from the run's own
 * outbound frames, and read by the notifications orchestrator through the
 * resolver the server composition root installs. Only the main thread's
 * assistant text counts: tool output, thinking, subagent traffic and the
 * user's prompt never do.
 * - `finalReply`: the run's last assistant text, whole (a streamed reply is
 *   the text of its deltas, or its final row when the provider sends one).
 *   Long replies keep their head and tail around an elision, so the text is
 *   bounded (a few kilobytes) whatever the reply's length.
 * - `finalReplyAfterComplete`: whether that text arrived after the run's
 *   terminal `complete`, i.e. it was written by background work reporting
 *   back after the turn.
 * - `lastError`: the content of the last error row the chat showed.
 * - `running`: whether the run is still in progress.
 */
export type ChatRunReplySnapshot = {
  finalReply: string | null;
  finalReplyAfterComplete: boolean;
  lastError: string | null;
  running: boolean;
};

// ---------------------------
//----------------- INTERRUPTED RUN RECOVERY TYPES ------------
/**
 * One chat turn the websocket gateway has just admitted, as its turn-lifecycle
 * listeners hear of it (see the websocket module's `onChatTurnLifecycle`).
 *
 * Produced by the gateway for every turn, whoever started it (a browser, a
 * queued or scheduled message, a resume after a restart), and consumed by the
 * run-recovery module, which records it as in flight. `options` are the
 * composer options the turn was sent with, attachments left out: enough to
 * start the session's turn again with the same model, effort, permission
 * mode and tool rules. `runId` is the chat run registry's id of the run.
 */
export type ChatTurnStartedEvent = {
  appSessionId: string;
  runId: string;
  provider: LLMProvider;
  userId: string | number | null;
  projectPath: string | null;
  options: AnyRecord;
  startedAt: number;
};

/**
 * One chat turn whose provider run has settled: it completed, failed, was
 * stopped, or (for a Claude process held open past its turn for background
 * work) handed the session back. Produced by the websocket gateway once the
 * runtime's promise for the turn has resolved or rejected, and consumed by the
 * run-recovery module to forget the in-flight row the turn wrote.
 */
export type ChatTurnSettledEvent = {
  appSessionId: string;
  runId: string;
};

/**
 * Listener the websocket gateway calls, synchronously, as each chat turn
 * starts and settles. Registered by the run-recovery module through
 * `onChatTurnLifecycle`; a throwing listener is logged and never breaks the
 * turn.
 */
export type ChatTurnLifecycleListener = {
  turnStarted(event: ChatTurnStartedEvent): void;
  turnSettled(event: ChatTurnSettledEvent): void;
};

/**
 * Why a session the restart interrupted was not resumed:
 * - `disabled`: its user turned "Resume interrupted sessions after a restart" off;
 * - `crash_loop`: it was resumed shortly before this restart, so its own work
 *   may be what brought the server down;
 * - `unavailable`: its agent is turned off or not available;
 * - `continued`: a turn of the session was already running again (the user,
 *   or a queued or scheduled message, got there first);
 * - `failed`: the resume turn could not be started.
 */
export type InterruptedRunSkipReason = 'disabled' | 'crash_loop' | 'unavailable' | 'continued' | 'failed';

/**
 * What a session's restart notice says. Written by the run-recovery module as
 * a stored session notice, read back by the providers module's sessions
 * service into the session's history as a row flagged `restartNotice`, which
 * the chat draws as a notice instead of an agent reply.
 */
export type SessionRestartNotice =
  | { outcome: 'resumed' }
  | { outcome: 'not_resumed'; reason: InterruptedRunSkipReason };

/**
 * What a session's background-wait notice says: CloudCLI stopped holding the
 * session's agent process open after `silentForMs` milliseconds with no
 * activity, so the work it was held for will not report back.
 *
 * Without `waitedFor` it is the Claude runtime's: background work nothing
 * reports on (Monitor, ScheduleWakeup, CronCreate), ceiling
 * CLAUDE_BG_WAIT_CEILING_MS. With `waitedFor: 'subagents'` it is the Codex
 * runtime's: spawned agents Codex no longer reported as running, ceiling
 * CODEX_BG_WAIT_CEILING_MS. Written by those runtimes as a stored session
 * notice and sent live as the same row; read back by the sessions service
 * into the session's history as a row flagged `backgroundWaitNotice`, which
 * the chat draws as a notice instead of an agent reply.
 */
export type SessionBackgroundWaitNotice = {
  silentForMs: number;
  waitedFor?: 'subagents';
};

// ---------------------------
//----------------- MEMORY WATCHDOG TYPES ------------
/**
 * The server's memory as `/proc/meminfo` reports it, in bytes: `MemTotal` and
 * `MemAvailable` (the kernel's estimate of what can be handed out without
 * swapping). Read by the memory-watchdog module every tick; the percentage it
 * acts on is `availableBytes / totalBytes`.
 */
export type MemorySnapshot = {
  totalBytes: number;
  availableBytes: number;
};

/**
 * `/proc/pressure/memory` (PSI): the share of the last 10 seconds, in
 * percent, in which some (`someAvg10`) or all (`fullAvg10`) runnable tasks
 * were stalled waiting for memory. Missing on kernels without PSI. The memory
 * watchdog uses it only to scan early and to report; thresholds act on
 * `MemorySnapshot` alone.
 */
export type MemoryPressure = {
  someAvg10: number;
  fullAvg10: number;
};

/**
 * One process of the server's user, as the memory watchdog read it from
 * `/proc/<pid>`:
 * - `name`: the kernel's short name (`Name:` in `status`, at most 15 chars).
 * - `command`: the whole command line, space-joined (`[name]` when it is empty).
 * - `rssBytes`: resident memory (`VmRSS`).
 * - `startTime`: field 22 of `stat`, the start time in clock ticks since
 *   boot, kept as text. With the pid it identifies the process: a pid reused
 *   by a new process gets a different start time, which is how the watchdog
 *   makes sure it signals the process it measured.
 * - `sessionTag`: the `CLOUDCLI_SESSION_ID` the process was started with, or
 *   null when it has none (or its environment could not be read).
 */
export type WatchedProcess = {
  pid: number;
  ppid: number;
  uid: number;
  name: string;
  command: string;
  rssBytes: number;
  startTime: string;
  sessionTag: string | null;
};

/**
 * How short of memory the server is, from `MemAvailable` against the memory
 * watchdog's thresholds: `ok`, `warning` (sessions are told) or `critical`
 * (the heaviest session's largest process is stopped when the setting allows).
 */
export type MemoryPressureLevel = 'ok' | 'warning' | 'critical';

/**
 * The memory watchdog's settings, server-wide (stored in `app_config`, with
 * optional environment overrides):
 * - `enabled`: run the watchdog at all (on by default; Linux only).
 * - `warningPercent` / `criticalPercent`: `MemAvailable` as a percentage of
 *   `MemTotal` below which the level is `warning` / `critical`. Whole
 *   numbers, always `1 <= criticalPercent <= 80`, `2 <= warningPercent <= 90`
 *   and `criticalPercent < warningPercent`.
 * - `stopOnCritical`: at `critical`, stop the heaviest session's largest
 *   process (on by default); off, the session and the user are only told.
 */
export type MemoryWatchdogSettings = {
  enabled: boolean;
  warningPercent: number;
  criticalPercent: number;
  stopOnCritical: boolean;
};

/**
 * A watched process with what the memory watchdog made of it:
 * - `sessionId`: the app session it counts toward: its own tag when that
 *   names a session of this server, else the nearest tagged ancestor's (for a
 *   tool that cleared its environment), else null.
 * - `role`: `agent` for the agent CLI itself (a process the server started,
 *   or a known agent binary), `tool` for anything that CLI started, and
 *   `untagged` for a process no session accounts for.
 */
export type AttributedProcess = WatchedProcess & {
  sessionId: string | null;
  role: 'agent' | 'tool' | 'untagged';
};

/** One session's memory: the total of its processes and the processes themselves, largest first. */
export type SessionMemoryUsage = {
  sessionId: string;
  totalBytes: number;
  processes: AttributedProcess[];
};

/**
 * One scan's attribution: sessions by memory use (heaviest first), and the
 * processes of the server's user that belong to no session (largest first).
 * The CloudCLI server and its ancestors are in neither list: they are never
 * reported as a hog and never stopped.
 */
export type MemoryAttribution = {
  sessions: SessionMemoryUsage[];
  untagged: AttributedProcess[];
};

// ---------------------------
//----------------- AGENT QUESTION TYPES ------------
/**
 * One structured question an agent asks the user, in the shape of Claude's
 * `AskUserQuestion` input, which the chat's question card renders as is:
 * - `question`: the full question, one sentence.
 * - `header`: a short label for the card's tab (Claude caps it at 12 chars).
 * - `options`: the choices; the card always adds a free-text "Other" answer.
 * - `multiSelect`: whether several options may be picked.
 *
 * Built by the agent-questions module from an `AskUserQuestion` MCP tool call
 * (CloudCLI's question tool for agents without a native one, Antigravity
 * today) and handed to the runtime that shows it.
 */
export type AgentQuestion = {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
};

/**
 * How one round of agent questions ended, as the runtime that showed it
 * reports back to the agent-questions module:
 * - `answered`: the user submitted; `answers` holds the picked labels (and any
 *   typed "Other" answer) of each question, in question order, possibly empty.
 * - `dismissed`: the user skipped the card without answering.
 * - `unattended`: the run has nobody to ask (an unattended `/api/agent` run),
 *   so the card was never shown.
 * - `cancelled`: the turn was stopped or ended, or the agent withdrew the call.
 * - `timeout`: nobody answered within the runtime's question timeout.
 */
export type AgentQuestionOutcome =
  | { status: 'answered'; answers: string[][] }
  | { status: 'dismissed' | 'unattended' | 'cancelled' | 'timeout' };

// ---------------------------

//----------------- FILE PLACES ------------
// What the Files tab's "This computer" and "Servers" say to the process behind
// them. The same definitions are in src/shared/types.ts; change both.

/** A server the user saved. Passwords and passphrases are never part of it. */
export type SftpServer = {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  /** Private key on the CloudCLI machine; empty tries the usual ones in ~/.ssh. */
  identityFile: string;
  /** Folder to open first; empty opens the login folder. */
  startPath: string;
};

/** A `Host` from ~/.ssh/config, offered without saving it. */
export type SftpConfigServer = SftpServer & {
  /** Why it cannot be used here, or empty. */
  unsupported: string;
};

export type PlaceEntryKind = 'dir' | 'file' | 'link' | 'other';

export type PlaceEntry = {
  name: string;
  kind: PlaceEntryKind;
  /** For a link: what it points at; `other` when that is gone or unreadable. */
  targetKind?: PlaceEntryKind;
  size: number;
  /** Epoch ms. */
  mtime: number;
  /** Permission bits. */
  mode: number;
};

/** Where a connection attempt stands: finished, or waiting for the user. */
export type SftpConnectStep =
  | { type: 'connected'; connectionId: string; name: string; path: string }
  | { type: 'failed'; message: string }
  | { type: 'hostKey'; host: string; keyType: string; fingerprint: string }
  | { type: 'password'; account: string; retry: boolean }
  | { type: 'passphrase'; key: string; retry: boolean }
  | { type: 'prompts'; title: string; instructions: string; prompts: { prompt: string; echo: boolean }[] };

/** `delete` is a job like the copies: it can take as long, and be cancelled. */
export type PlaceTransferDirection = 'toServer' | 'toProject' | 'delete';
export type PlaceConflictChoice = 'replace' | 'skip';

export type PlaceTransfer = {
  id: string;
  direction: PlaceTransferDirection;
  title: string;
  state: 'waiting' | 'scanning' | 'running' | 'done' | 'failed' | 'cancelled';
  /** For a delete 0: they are counted as they go. */
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  /** Files left alone: already there, or not something that can be copied. */
  skipped: number;
  errorCount: number;
  /** The first few errors. */
  errors: { path: string; message: string }[];
};

/** Every RPC answers one of these with HTTP 200: the host drops the body of any other status. */
export type PlaceRpcResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string };

/** Upload from the user's device over the socket: what the tab sends as JSON. */
export type PlaceUploadClientMessage =
  | { type: 'start'; connectionId: string; directory: string; name: string; size: number; conflict?: PlaceConflictChoice }
  | { type: 'end' }
  | { type: 'cancel' };
/** …and what the server answers. Binary frames after `ready` are the file. */
export type PlaceUploadServerMessage =
  | { type: 'hello' }
  | { type: 'ready' }
  | { type: 'exists' }
  | { type: 'ack'; received: number }
  | { type: 'done' }
  | { type: 'error'; message: string };
