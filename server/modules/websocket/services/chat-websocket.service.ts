import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { WebSocket } from 'ws';

import { sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed } from '@/modules/notifications/index.js';
import {
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  providerCapabilitiesService,
  providerModelsService,
  sessionsService,
  sideQuestionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  ChatTurnLifecycleListener,
  ChatTurnSettledEvent,
  ChatTurnStartedEvent,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
  SendBackgroundWorkImpact,
  SessionStopResult,
  SideQuestion,
  SideQuestionEvent,
  SideQuestionRuntime,
} from '@/shared/types.js';
import {
  AppError,
  assertEnabledProvider,
  createNormalizedMessage,
  parseIncomingJsonObject,
  SIDE_QUESTION_ID_PATTERN,
} from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = SideQuestionRuntime & {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** Delivers a message into the session's running turn; false when no turn can take it. */
  steer(provider: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /** Takes back a steered message the model has not read; false once it has. */
  cancelSteer(provider: LLMProvider, sessionId: string, messageId: string): Promise<boolean>;
  /** Ends the session's background work and the process held for it; false when there is none. */
  stopBackgroundWork(provider: LLMProvider, sessionId: string): boolean;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  /**
   * Previews whether running a turn with these runtime options would stop the
   * session's background work (its held process could not take the turn).
   */
  wouldStopBackgroundWork(
    provider: LLMProvider,
    sessionId: string,
    options: AnyRecord,
  ): Promise<SendBackgroundWorkImpact>;
  /** Calls `listener` when a process held open for a session's background work ends; returns the unsubscribe. */
  onBackgroundWorkEnded(listener: (sessionId: string) => void): () => void;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  extra: AnyRecord = {}
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  // Cursor and OpenCode are turned off: their earlier sessions are hidden, and
  // one opened by its id is refused here, by name (see ENABLED_PROVIDERS).
  let provider: LLMProvider;
  try {
    provider = assertEnabledProvider(session.provider);
  } catch (error) {
    const refusal = error instanceof AppError ? error : new AppError(String(error));
    sendProtocolError(ws, refusal.code, refusal.message, sessionId);
    return null;
  }
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * The runtime options a turn runs with, apart from its attachments (which
 * dispatchRun re-validates and adds). Shared by dispatchRun and the send
 * preview (checkSendStopsBackgroundWork) so the preview asks the runtime about
 * exactly the options the send would hand it.
 *
 * The provider runtimes receive the stable app session id. When their CLI/SDK
 * needs the provider-native id for resume, they resolve it from the session
 * row themselves (sessionsService.resolveProviderSessionId). Brand-new
 * sessions have no provider id yet, so the runtime starts fresh and announces
 * one, which the gateway writer captures and maps back to the app session id.
 */
function buildTurnRuntimeOptions(
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  clientOptions: AnyRecord,
  extraRuntimeOptions: AnyRecord = {},
): AnyRecord {
  return {
    ...clientOptions,
    ...extraRuntimeOptions,
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
  };
}

/**
 * The attachments a send names, from any of the option keys clients use,
 * narrowed to files in the upload store and with duplicates dropped.
 */
function readVerifiedAttachments(clientOptions: AnyRecord): ChatAttachmentDescriptor[] {
  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  return verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

type ChatRunHandle = NonNullable<ReturnType<typeof chatRunRegistry.startRun>>;

/** Listeners told as each turn starts and settles; see `onChatTurnLifecycle`. */
const turnLifecycleListeners = new Set<ChatTurnLifecycleListener>();

/**
 * Calls `listener.turnStarted` as each chat turn is admitted (its run is
 * registered) and `listener.turnSettled` once the provider runtime's promise
 * for that turn has settled — whichever way it ended: completed, failed, or
 * stopped. Every turn passes through here: a browser's `chat.send` and
 * `chat.edit-send`, and every turn the server starts itself
 * (runDetachedChatTurn).
 *
 * The settle is the runtime's, not the registry's `complete`: a Claude turn
 * that leaves background work running completes at its `result` while the
 * CLI process is held open, and the runtime's promise only settles when that
 * process lets go (or hands its next turn to a new run).
 *
 * Consumed by the run-recovery module, which keeps a database row for every
 * turn in flight so a server restart can tell which sessions it cut off.
 * Listeners are called synchronously; one that throws is logged. Returns the
 * unsubscribe function.
 */
export function onChatTurnLifecycle(listener: ChatTurnLifecycleListener): () => void {
  turnLifecycleListeners.add(listener);
  return () => {
    turnLifecycleListeners.delete(listener);
  };
}

function notifyTurnLifecycle(
  phase: 'turnStarted' | 'turnSettled',
  event: ChatTurnStartedEvent | ChatTurnSettledEvent,
): void {
  for (const listener of turnLifecycleListeners) {
    try {
      if (phase === 'turnStarted') {
        listener.turnStarted(event as ChatTurnStartedEvent);
      } else {
        listener.turnSettled(event);
      }
    } catch (error) {
      console.error(`[Chat] Turn ${phase} listener failed`, {
        sessionId: event.appSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** The composer options a turn's listeners are given: what it was sent with, minus its attachments. */
function readListenerTurnOptions(clientOptions: AnyRecord): AnyRecord {
  const options: AnyRecord = { ...clientOptions };
  delete options.attachments;
  delete options.images;
  delete options.files;
  return options;
}

/**
 * The id a client may give the optimistic echo of the message it sends
 * (`clientMessageId` on `chat.send` / `chat.edit-send`). It is repeated on the
 * turn's prompt event so that client recognises its own echo; anything else is
 * replaced by a server id.
 */
const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Puts the turn's own prompt on the run's stream, as a user `text` row
 * flagged `isTurnPrompt`, before the provider is asked for anything.
 *
 * No provider echoes the prompt it was started with, so until now the only
 * copy on screen was the sending tab's optimistic echo. Every other viewer —
 * another tab, or the tab that has the session open when the server sends a
 * queued or scheduled message — saw the reply arrive under nothing, or (as
 * nothing told it a run had started) saw nothing at all until a reload.
 *
 * Going through the writer gives it a `seq` and a place in the replay buffer,
 * so a tab that subscribes mid-run gets it first. The flag lets clients retire
 * the row once the persisted transcript has the same message, the way they
 * retire their own optimistic echo; `queuedMessageIds` tells them which queued
 * messages this turn took, so their queue cards drop at once.
 */
function announceTurnPrompt(
  run: ChatRunHandle,
  input: {
    provider: LLMProvider;
    sessionId: string;
    content: string;
    attachments: ChatAttachmentDescriptor[];
    clientMessageId: unknown;
    queuedMessageIds: string[];
  },
): void {
  const id = typeof input.clientMessageId === 'string' && CLIENT_MESSAGE_ID_PATTERN.test(input.clientMessageId)
    ? input.clientMessageId
    : `prompt_${randomUUID()}`;
  const images = input.attachments.filter(isImageAttachmentDescriptor);
  const files = input.attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor));

  run.writer.send({
    kind: 'text',
    role: 'user',
    id,
    sessionId: input.sessionId,
    provider: input.provider,
    timestamp: new Date().toISOString(),
    content: input.content,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
    isTurnPrompt: true,
    ...(input.queuedMessageIds.length > 0 ? { queuedMessageIds: input.queuedMessageIds } : {}),
  });
}

/**
 * Returns the error to show when a turn's working directory is not a folder on
 * this machine, or null when the turn can start there.
 *
 * Every runtime runs its CLI in that directory (as the spawn cwd, or through
 * `--cd` for Codex), and none of them names the folder when it is missing.
 * Node reports a missing spawn cwd as ENOENT, the same code as a missing
 * executable, so the Claude SDK says "Claude Code native binary not found" (or
 * "exists but failed to launch"). OpenCode shows "spawn opencode ENOENT", Codex
 * "No such file or directory", and Cursor exits with no message at all. Users
 * then reinstall a CLI that is fine. The real cause is a session whose folder
 * only exists somewhere else (created inside WSL or on another computer) or
 * that was moved or deleted, so that is what the error says.
 *
 * Synchronous on purpose, like the Shell tab's own project-path check: the
 * runtime still starts in the same tick as before, so nothing that races a
 * send (an abort, a second frame) sees a new window.
 */
function describeMissingWorkingDirectory(workingDirectory: unknown): string | null {
  // Without a directory the runtimes fall back to the server's own cwd. Only
  // an empty value counts, because that is the runtimes' own truthiness test.
  if (typeof workingDirectory !== 'string' || !workingDirectory) {
    return null;
  }

  try {
    if (fs.statSync(workingDirectory).isDirectory()) {
      return null;
    }
  } catch (error) {
    // Only "nothing there" is diagnosed here; anything else (e.g. EACCES) is
    // left for the runtime to report as it always has.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return null;
    }
  }

  return `Project folder "${workingDirectory}" was not found on this machine. The session may have been `
    + 'created in WSL or on another computer, or the folder was moved or deleted. Restore the folder, '
    + 'or continue the session where the folder exists.';
}

/**
 * Registers the run, announces its prompt, and hands the turn to the provider
 * runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 * `queuedMessageIds` names the queued messages a server-sent turn is made of.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  {
    extraRuntimeOptions = {},
    beforeRun,
    queuedMessageIds = [],
  }: {
    extraRuntimeOptions?: AnyRecord;
    beforeRun?: (run: ChatRunHandle) => void | Promise<void>;
    queuedMessageIds?: string[];
  } = {},
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';

  const uniqueAttachments = readVerifiedAttachments(clientOptions);

  const runtimeOptions: AnyRecord = {
    ...buildTurnRuntimeOptions(sessionId, session, clientOptions, extraRuntimeOptions),
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images: uniqueAttachments.filter(isImageAttachmentDescriptor),
    files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
  };

  const turnPrompt = {
    provider,
    sessionId,
    content: command,
    attachments: uniqueAttachments,
    clientMessageId: data.clientMessageId,
    queuedMessageIds,
  };

  // Right before the try, so every turn that is announced as started is also
  // announced as settled by the finally below.
  notifyTurnLifecycle('turnStarted', {
    appSessionId: sessionId,
    runId: run.runId,
    provider,
    userId,
    projectPath: session.project_path ?? null,
    options: readListenerTurnOptions(clientOptions),
    startedAt: run.startedAt,
  });

  let failure: string | null = null;
  try {
    // Checked before `beforeRun` so an edit does not truncate or rewind a
    // conversation whose turn cannot start. Reported the way a runtime reports
    // its own failure: an error in the chat, plus the "run failed"
    // notification, because a queued or scheduled turn often fails while
    // nobody is watching. The `finally` below emits the terminal `complete`.
    // `cwd || projectPath` is the directory Codex, Cursor and OpenCode pick.
    const missingDirectoryError = describeMissingWorkingDirectory(runtimeOptions.cwd || runtimeOptions.projectPath);
    if (missingDirectoryError) {
      console.warn('[Chat] Working directory is missing; not starting the provider', { sessionId, provider });
      // The error answers this prompt, and nothing else shows it to the other
      // viewers or, for a queued message, drops its queue card. An edit's
      // prompt stays out: its message was not replaced, so it is still there.
      if (!beforeRun) {
        announceTurnPrompt(run, turnPrompt);
      }
      run.writer.send(createNormalizedMessage({ kind: 'error', content: missingDirectoryError, sessionId, provider }));
      notifyRunFailed({
        userId,
        provider,
        sessionId,
        sessionName: clientOptions.sessionSummary,
        error: missingDirectoryError,
      });
      return { started: true, error: missingDirectoryError };
    }

    // Record what this turn runs with so reopening the session later restores the
    // same model, reasoning effort and permission mode, and so the resume path
    // has a session-scoped model answer to use. A failed write only costs that
    // restore, so it never fails the turn.
    try {
      providerModelsService.recordSessionSelection(provider, sessionId, clientOptions);
    } catch (error) {
      console.error('Failed to record the session selection:', error);
    }
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    // After `beforeRun`: an edit's `history_truncated` has to reach the other
    // tabs first, or their truncation would cut the replacement too.
    announceTurnPrompt(run, turnPrompt);
    await dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
    notifyTurnLifecycle('turnSettled', { appSessionId: sessionId, runId: run.runId });
  }

  return { started: true, error: failure };
}

/**
 * Reports a `chat.side_question` refusal to the asking socket only, in the
 * same `kind` other side-question events use, so the client does not need a
 * second error shape for "this side question never started".
 *
 * `sideQuestion` carries the existing row on a duplicate id, so the asker
 * upserts its real state instead of marking a good answer failed.
 */
function sendSideQuestionError(
  ws: WebSocket,
  sessionId: string,
  sideQuestionId: string,
  error: string,
  sideQuestion?: SideQuestion,
): void {
  const event: SideQuestionEvent = {
    kind: 'side_question',
    sessionId,
    sideQuestionId,
    phase: 'error',
    error,
    sideQuestion,
    timestamp: new Date().toISOString(),
  };
  sendJson(ws, event);
}

/**
 * A side question's whole text sits in a service-memory row for as long as
 * the session lives, and every character of it broadcasts to every connected
 * tab on `started`. No model takes an input anywhere near this large either,
 * so refusing past it costs nothing a real question would ever hit.
 */
const MAX_SIDE_QUESTION_LENGTH = 100_000;

/**
 * Handles `chat.side_question`: asks a question on the side while a turn
 * runs, or while only background work runs. Unlike `chat.send`, it never
 * calls `chatRunRegistry.startRun`, so it never competes with (or waits
 * behind) the session's main turn.
 *
 * The provider-native session id and project path come from the session row,
 * never from the client; only the question, its id and the model come from
 * the frame.
 */
function handleChatSideQuestion(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): void {
  const sideQuestionId = typeof data.sideQuestionId === 'string' ? data.sideQuestionId : '';
  const idLooksValid = SIDE_QUESTION_ID_PATTERN.test(sideQuestionId);
  const rawSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';

  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.side_question');
  if (!resolved) {
    // resolveSendTarget already sent its own protocol_error; a valid-looking
    // id additionally gets the side-question-shaped refusal the client reads
    // to clear a pending pair it drew optimistically.
    if (idLooksValid) {
      sendSideQuestionError(ws, rawSessionId, sideQuestionId, 'chat.side_question could not be started for that session.');
    }
    return;
  }

  const { sessionId, session, provider } = resolved;

  if (!idLooksValid) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'sideQuestionId must be 1 to 100 characters of [A-Za-z0-9_-].');
    return;
  }

  if (!providerCapabilitiesService.getProviderCapabilities(provider).supportsSideQuestions) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, `Provider "${provider}" has no side questions.`);
    return;
  }

  const question = typeof data.question === 'string' ? data.question.trim() : '';
  if (!question) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question requires a non-empty question.');
    return;
  }

  if (question.length > MAX_SIDE_QUESTION_LENGTH) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `chat.side_question question must be at most ${MAX_SIDE_QUESTION_LENGTH} characters.`,
    );
    return;
  }

  // Looked up across every session, not just this one, so a duplicate from
  // another session is refused instead of leaking into it. The existing
  // question is only attached to the refusal when it belongs to the asker's
  // own session — never leak another session's question to this one.
  const existing = sideQuestionsService.getById(sideQuestionId);
  if (existing) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      'A side question with that id already exists.',
      existing.sessionId === sessionId ? existing : undefined,
    );
    return;
  }

  // Checked here, not inside `ask`, so the refusal stays asker-only like
  // every other pre-start refusal above — `ask`'s own notify broadcasts to
  // every tab, which is right once a question has actually started, not for
  // one that never will. A slot frees as soon as `ask` settles or `dismiss`
  // removes a running question (both delete from the service's `controllers`
  // that `countRunning` reads).
  if (sideQuestionsService.countRunning(sessionId) >= MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `No more than ${MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION} side questions can run at once in a session.`,
    );
    return;
  }

  const options = (data.options ?? {}) as AnyRecord;
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;

  // Not awaited: the frame is accepted as soon as the question is admitted,
  // and the answer streams in through started/delta/done/error broadcasts.
  // `ask` resolves on every runtime/provider failure (an `error` outcome),
  // but a DB error inside it (create/appendAnswer/finish/getById) still
  // rejects the promise; without this `.catch` that is an unhandled
  // rejection, and Node 26 exits the whole process on one of those — every
  // session on the server would go down for one bad `chat.side_question` frame.
  sideQuestionsService
    .ask(
      {
        sessionId,
        provider,
        providerSessionId: session.provider_session_id,
        projectPath: session.project_path,
        sideQuestionId,
        question,
        model,
      },
      dependencies.runtime,
    )
    .catch((error: unknown) => {
      console.error('[Chat] side question "ask" rejected unexpectedly', { sessionId, sideQuestionId, error });
      sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question failed unexpectedly.');
    });
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    {
      // `null` is meaningful: the edited turn was the first prompt, so the
      // conversation starts over instead of resuming.
      extraRuntimeOptions: rewinds
        ? {}
        : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
      beforeRun: async (run) => {
        // Emitted through the run's writer so it is sequenced and replayed like
        // any other event — a second tab watching this session has to truncate
        // too.
        //
        // Before the rewind, not after it. A rewind that has to branch spawns a
        // process and waits on a JSON-RPC round trip, and holding the frame
        // until that came back left the message the user had just edited away
        // sitting on screen for about a second — the very flicker this feature
        // exists to avoid. Announcing first is safe because a rewind that fails
        // still ends the run, and the terminal `complete` makes every client
        // re-read the transcript, which puts back anything that turned out not
        // to have been replaced after all.
        run.writer.send({
          kind: 'history_truncated',
          provider,
          sessionId,
          anchorId,
        });

        // Nothing precedes an edited first prompt, so the run starts a new
        // provider session. The row follows it when it announces its id.
        run.replacesProviderSession = !rewinds && resumeThroughId === null;

        if (rewinds) {
          try {
            await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
            // Ends the run before the provider is asked to continue a
            // conversation that was not rewound after all.
            throw error;
          }
        }
      },
    },
  );
}

// The id a steered message is tracked by becomes its transcript uuid, so it has
// to be one.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Handles `chat.steer`: delivers a message into the session's running turn
 * instead of starting a new one. The model reads it at its next tool-call
 * boundary and carries on; the provider echoes it on the run's stream at that
 * moment, which is how every attached tab learns it was read. The sender gets
 * `chat_steer_accepted` once the provider has taken it.
 *
 * Refused with `STEER_UNAVAILABLE` (naming the `messageId`) when no turn can
 * take it: the run has ended, its turn has already been reported complete, or
 * the provider cannot write into a running turn. The client then sends the
 * message the ordinary way, so nothing typed is lost to the race.
 */
async function handleChatSteer(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }

  const { sessionId, provider } = resolved;
  const requestedId = typeof data.messageId === 'string' ? data.messageId.trim() : '';
  const messageId = UUID_PATTERN.test(requestedId) ? requestedId : randomUUID();
  const content = typeof data.content === 'string' ? data.content : '';
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const attachments = readVerifiedAttachments(clientOptions);

  if (!content.trim() && attachments.length === 0) {
    sendProtocolError(ws, 'MESSAGE_REQUIRED', 'chat.steer requires a message.', sessionId, { messageId });
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const steered = run?.status === 'running'
    ? await dependencies.runtime.steer(provider, sessionId, content, {
      images: attachments.filter(isImageAttachmentDescriptor),
      files: attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
      messageId,
    })
    : false;

  if (!steered) {
    sendProtocolError(
      ws,
      'STEER_UNAVAILABLE',
      `Session "${sessionId}" has no running turn to send the message into.`,
      sessionId,
      { messageId },
    );
    return;
  }

  // Tells the sender the message is on its way into the turn. From here it is
  // the run's: the echo when Claude reads it, or the run ending without it.
  sendJson(ws, {
    kind: 'chat_steer_accepted',
    sessionId,
    messageId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handles `chat.steer-cancel`: takes a message sent with `chat.steer` back
 * before the model reads it, so its card can be edited or deleted like a
 * queued one. Always answered with `chat_steer_canceled`, whose `canceled` is
 * false when the model already has it: the message then stands and shows up in
 * the transcript where it was read.
 */
async function handleChatSteerCancel(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer-cancel');
  if (!resolved) {
    return;
  }
  const { sessionId, provider } = resolved;
  const messageId = typeof data.messageId === 'string' ? data.messageId.trim() : '';
  const canceled = Boolean(messageId)
    && await dependencies.runtime.cancelSteer(provider, sessionId, messageId);
  sendJson(ws, {
    kind: 'chat_steer_canceled',
    sessionId,
    messageId,
    canceled,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handles `chat.stop-background`: ends everything a session still has going
 * after its turn. Its own frame rather than a second meaning of `chat.abort`,
 * so a Stop that arrives just as the turn ends never takes down work the user
 * meant to keep. The provider reports the stopped tasks on the session's
 * stream.
 */
function handleChatStopBackground(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.stop-background');
  if (!resolved) {
    return;
  }
  const { sessionId, provider } = resolved;
  if (chatRunRegistry.isProcessing(sessionId)) {
    // A turn (one Claude started, say) has begun meanwhile; Stop ends that.
    sendProtocolError(ws, 'BACKGROUND_STOP_REFUSED', `Session "${sessionId}" is running a turn; stop that first.`, sessionId);
    return;
  }
  if (!dependencies.runtime.stopBackgroundWork(provider, sessionId)) {
    sendProtocolError(ws, 'BACKGROUND_STOP_REFUSED', `Session "${sessionId}" has no background work running.`, sessionId);
  }
}

type TrackedChatRun = NonNullable<ReturnType<typeof chatRunRegistry.getRun>>;

/**
 * What the chat's Stop does to a running run: aborts the provider runtime,
 * then emits the run's terminal `complete` (aborted) on its behalf — runtimes
 * skip their own complete for an aborted run, and the registry drops any
 * duplicate. Shared by `chat.abort`, a scheduled message that interrupts a
 * run, and stopSessionTurn (the plugin API's stop), so all three end a run
 * identically: the same frames, queue and dispatcher handling, notifications.
 */
async function abortRunningRun(run: TrackedChatRun, dependencies: ChatWebSocketDependencies): Promise<void> {
  const success = await dependencies.runtime.abort(run.provider, run.appSessionId);

  // Scoped to the run that was stopped: a stop can take a round trip, and a
  // new run of the session may have started by the time it returns.
  chatRunRegistry.completeRunIfCurrent(run, {
    exitCode: success ? 0 : 1,
    aborted: true,
    keepsBackgroundWork: dependencies.runtime.hasBackgroundWork(run.appSessionId),
  });
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  if (!run || run.status !== 'running') {
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    return;
  }

  await abortRunningRun(run, dependencies);
}

/**
 * What the background-tasks strip's ✕ does: stops one background task through
 * the session's provider runtime, which then reports the stop on the session's
 * stream. Shared by `chat.stop-task` and stopSessionBackgroundTask.
 */
async function stopRuntimeBackgroundTask(
  provider: LLMProvider,
  sessionId: string,
  taskId: string,
  dependencies: ChatWebSocketDependencies,
): Promise<{ status: 'stopped' | 'not_running' } | { status: 'failed'; error: string }> {
  try {
    const stopped = await dependencies.runtime.stopBackgroundTask(provider, sessionId, taskId);
    return { status: stopped ? 'stopped' : 'not_running' };
  } catch (error) {
    // The stop did not take (task still running, or the CLI could not be reached): say so instead of staying silent.
    console.warn(`[chat] Stopping background task ${taskId} of ${sessionId} failed:`, error);
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  const result = await stopRuntimeBackgroundTask(session.provider as LLMProvider, sessionId, taskId, dependencies);
  if (result.status === 'failed') {
    sendProtocolError(ws, 'TASK_STOP_FAILED', result.error, sessionId, { taskId });
    return;
  }
  if (result.status === 'not_running') {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
      // Names the task so the client can settle a chip whose end it missed.
      { taskId },
    );
  }
}

/**
 * Finds the session a stop from outside the chat socket names. Plugins see
 * agent processes, so besides the app session id the provider's own id is
 * accepted (a Claude session id, a Codex thread id), as the session details
 * route does. With `provider`, the row must be that provider's, so an id
 * never resolves to another agent's session.
 */
function resolveStopTargetSession(sessionId: string, provider: LLMProvider | null) {
  const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
  if (!session || (provider && session.provider !== provider)) {
    return null;
  }
  return session;
}

/**
 * Sessions are not stored per user; what ties one to a user is the run they
 * started. A session whose current or last run another signed-in user
 * started is theirs and is not stopped for this one. With no run on record
 * there is no other owner to protect.
 */
function isRunOfAnotherUser(run: TrackedChatRun | null | undefined, userId: string | number | null): boolean {
  const owner = run?.writer.userId;
  if (owner === null || owner === undefined) {
    return false;
  }
  return userId === null || String(owner) !== String(userId);
}

/**
 * Stops a session's running turn exactly as the chat's Stop button does
 * (`chat.abort`), for a caller with no chat socket: the providers module's
 * session stop route, which plugin UIs reach as `stopSession`. The run ends
 * as a stop, not an error: its watchers get the one aborted `complete`.
 *
 * Background work beside the turn is spared where the agent allows it, as for
 * the Stop button; stopSessionBackgroundTask stops one task.
 */
export async function stopSessionTurn(
  input: { sessionId: string; provider?: LLMProvider | null; userId: string | number | null },
  dependencies: ChatWebSocketDependencies,
): Promise<SessionStopResult> {
  const session = resolveStopTargetSession(input.sessionId, input.provider ?? null);
  if (!session) {
    return { status: 'not_found', sessionId: null };
  }

  const sessionId = session.session_id;
  const run = chatRunRegistry.getRun(sessionId);
  if (isRunOfAnotherUser(run, input.userId)) {
    return { status: 'forbidden', sessionId };
  }
  if (!run || run.status !== 'running') {
    return { status: 'not_running', sessionId };
  }

  await abortRunningRun(run, dependencies);
  return { status: 'stopped', sessionId };
}

/**
 * Stops one background task of a session exactly as the background-tasks
 * strip's ✕ does (`chat.stop-task`), for a caller with no chat socket: the
 * providers module's task stop route, which plugin UIs reach as
 * `stopBackgroundTask`. The provider reports the stop on the session's stream.
 */
export async function stopSessionBackgroundTask(
  input: { sessionId: string; taskId: string; provider?: LLMProvider | null; userId: string | number | null },
  dependencies: ChatWebSocketDependencies,
): Promise<SessionStopResult> {
  const session = resolveStopTargetSession(input.sessionId, input.provider ?? null);
  if (!session) {
    return { status: 'not_found', sessionId: null };
  }

  const sessionId = session.session_id;
  if (isRunOfAnotherUser(chatRunRegistry.getRun(sessionId), input.userId)) {
    return { status: 'forbidden', sessionId };
  }

  const result = await stopRuntimeBackgroundTask(session.provider as LLMProvider, sessionId, input.taskId, dependencies);
  return result.status === 'failed'
    ? { status: 'failed', sessionId, error: result.error }
    : { status: result.status, sessionId };
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  // The frame says which sessions this socket now has open (a client sends
  // one when it opens a session, and an empty one when it leaves them all).
  // Recorded so the next run of those sessions reaches it however it starts —
  // a queued or scheduled message the server sends, or a turn sent from
  // another tab — and so a session it left no longer does.
  chatRunRegistry.setViewedSessions(ws, targets.flatMap((target: unknown) => {
    const sessionId = target && typeof target === 'object' ? (target as AnyRecord).sessionId : null;
    return typeof sessionId === 'string' && sessionId.trim() ? [sessionId.trim()] : [];
  }));

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (isProcessing || dependencies.runtime.hasBackgroundWork(sessionId)) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // The client's `lastSeq` is the highest it has seen for the session, over
    // all its runs; the registry numbers a session's runs on from each other
    // and replays a run whole to a `lastSeq` it never issued (see replayEvents).
    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options?, clientMessageId? }
 * - `chat.edit-send`           { sessionId, anchorId, content, options?, clientMessageId? }
 * - `chat.side_question`       { sessionId, sideQuestionId, question, options?: { model? } }
 * - `chat.steer`               { sessionId, messageId, content, options? }
 * - `chat.steer-cancel`        { sessionId, messageId } — answered with `chat_steer_canceled` { messageId, canceled }
 * - `chat.abort`               { sessionId }
 * - `chat.stop-background`     { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 * - `chat.presence`            { visible, focused }
 * - `chat.ping`                {} — answered with `{ kind: 'pong' }`
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`; every run opens with its prompt
 * as a user `text` row flagged `isTurnPrompt`, and ends with one `complete`
 * carrying the run's `runId` and, for exactly one socket, `playSound: true`) or a gateway event
 * (`chat_subscribed`, `chat_steer_accepted`, `session_upserted`,
 * `loading_progress`, `protocol_error`, `side_question`, `pong`).
 */
/**
 * Runs a turn the server starts itself, with no requesting client.
 *
 * Used by scheduled and queued messages, which fire from a timer or from the
 * previous turn ending: there is no socket to report errors to. The run is
 * registered exactly like an interactive one: every socket that has the
 * session open watches it from its prompt on, anyone who opens the session
 * while it is going subscribes and replays it from the start, and the session
 * shows as busy everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
    /**
     * The queued messages this turn is made of, repeated on its prompt event
     * so viewers drop their queue cards as the turn starts.
     */
    queuedMessageIds?: string[];
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    await abortRunningRun(activeRun, dependencies);
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
    { queuedMessageIds: input.queuedMessageIds ?? [] },
  );
}

/**
 * Previews whether a `chat.send` with these client options would stop the
 * session's background work, because the process holding it could not take
 * the turn and a new one would replace it. Nothing is sent or recorded.
 *
 * Consumed by the scheduled-messages dispatcher, so a queued turn waits for
 * the work instead of stopping it, and by the providers module's send-check
 * route, which asks before the composer sends. Options are built exactly as
 * dispatchRun builds them for the real send.
 *
 * Resolves null when the session does not exist.
 */
export async function checkSendStopsBackgroundWork(
  input: { sessionId: string; options?: AnyRecord },
  dependencies: ChatWebSocketDependencies,
): Promise<SendBackgroundWorkImpact | null> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return null;
  }

  const provider = session.provider as LLMProvider;
  // The send itself would be refused, so it cannot stop anything.
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { stops: false };
  }

  return dependencies.runtime.wouldStopBackgroundWork(
    provider,
    input.sessionId,
    buildTurnRuntimeOptions(input.sessionId, session, input.options ?? {}),
  );
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.side_question':
          handleChatSideQuestion(ws, data, dependencies);
          return;
        case 'chat.steer-cancel':
          await handleChatSteerCancel(ws, data, dependencies);
          return;
        case 'chat.stop-background':
          handleChatStopBackground(ws, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        case 'chat.presence':
          // Whether this page is in front of the user; decides which of a
          // run's watchers plays the completion sound. No reply.
          chatRunRegistry.setConnectionPresence(ws, {
            visible: data.visible === true,
            focused: data.focused === true,
          });
          return;
        case 'chat.ping':
          // Liveness check: a page that woke from sleep or changed networks
          // asks whether this socket still carries frames, and opens a new
          // one at once if no answer comes.
          sendJson(ws, { kind: 'pong', timestamp: new Date().toISOString() });
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
    chatRunRegistry.forgetConnection(ws);
  });
}
