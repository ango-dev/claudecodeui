export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { createCompleteMessage, createNormalizedMessage, createStreamDeltaRelay } from './utils.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';

// Database and Providers share the persisted session-pin summary contract.
export type { SessionPinRecord } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { AgentPermissionSettingsUpdate, CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from './utils.js';
// Database keeps rows of turned-off agents (Cursor, OpenCode) out of session
// lists; Providers refuses them on its `:provider` routes.
export { assertEnabledProvider, enabledProviderSqlCondition } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, WorkflowAgentActivity } from './types.js';
// Providers reads the restart notices the run-recovery module posts into a session's history.
export type { SessionRestartNotice } from './types.js';
// Providers stores, sends and reads back the notice that a Claude session stopped waiting for its background work.
export type { SessionBackgroundWaitNotice } from './types.js';
// Providers turns the plugin API's session and task stops into responses.
export type { SessionStopResult } from './types.js';
export { sliceTailPage } from './utils.js';
// Providers names a CloudCLI-started session from its first message.
export { buildCloudCliSessionName } from './utils.js';
// Providers' Codex runtime, history reader and token-usage service measure a
// Codex thread's context with this one formula, so the ring agrees everywhere.
export { buildCodexContextUsage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata.
export { normalizeProjectPath } from './utils.js';
export type { SessionForkAncestor } from './types.js';
