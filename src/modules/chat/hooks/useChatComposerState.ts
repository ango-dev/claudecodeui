import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useDropzone } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  PROVIDER_PERMISSION_PREFERENCE_KEYS,
} from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';
import { createLocalMessageId, createPastedTextFiles, isPromptCommand, withPastedTexts } from '@/shared/utils';
import type { AttachmentRejection, AttachmentUploadState, BackgroundStopReason, CommandModalPayload, CostCommandData, HelpCommandData, MarkSessionProcessing, ModelCommandData, PastedText, PendingSteer, QueuedDraft, SessionActivityMap, StatusCommandData, SteerOutcome,QueuedSendOptions,ChatAttachment,ChatMessage,PendingPermissionRequest,PermissionMode,SessionEstablishedContext,Project,ProjectSession,LLMProvider,SlashCommand } from '@/shared/types';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { uploadAttachmentFiles } from '@/modules/chat/utils/uploadAttachmentFiles';
import {
  appendQueuedMessage,
  hydrateChatDrafts,
  readDraftText,
  readQueuedMessages,
  removeQueuedMessage,
  subscribeToChatDrafts,
  writeDraftText,
} from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { confirmDialog } from '@/shared/ui';
import { useAskSideQuestion } from '@/modules/chat/hooks/useSideQuestions';

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  /** Bumped on every New Session click; a new chat's session records the value its send started under. */
  newSessionTrigger?: number;
  provider: LLMProvider;
  permissionMode: PermissionMode | string;
  cyclePermissionMode: () => void;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  currentProviderEffort: string;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  /**
   * Sessions whose process the server keeps open, idle, with Codex subagents'
   * results the main agent has not read (the running-sessions poll's
   * `idleSessions`). The composer previews a send there, to warn when it
   * would start a new process and lose those results; it never holds it back.
   */
  idleSessionIds?: ReadonlySet<string>;
  canAbortSession: boolean;
  tokenBudget: Record<string, unknown> | null;
  sendMessage: (message: unknown) => void;
  /** Whether the chat socket is currently open; a side-question ask while it is not would send nothing and leave the optimistic entry pending forever. */
  isConnected?: boolean;
  sendByCtrlEnter?: boolean;
  /** From the capability matrix, like `supportsSideQuestions`: whether the provider can take a message into a running turn (`chat.steer`). Gates the send menu's Steer choice. */
  supportsSteering?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  /**
   * The session id the route names, when there is one.
   *
   * A `/session/<id>` URL is the user saying which conversation this is. Until
   * that id is resolved into `selectedSession`, the composer has no session to
   * send to, and treating that gap as "brand-new chat" allocated a second
   * session and sent the same message into it, leaving the conversation the
   * user was looking at untouched (two sessions, one task). Sending is refused
   * while the route names a session this view has not bound yet.
   */
  routeSessionId?: string | null;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  /** Runs the `/clear` command: clears the open session's context. */
  onClearContext?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /** From the capability matrix, exactly like `supportsSessionForking`; false until it has loaded. Gates the `/btw` branch. */
  supportsSideQuestions?: boolean;
};

type MentionableFile = {
  name: string;
  path: string;
};

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};





type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
  /**
   * The send menu's (or the edit banner's) answer for a session with
   * background work, given before `submitMessage` runs: `queue` holds the
   * message until the work ends without asking the server first; `send` sends
   * it now even when that stops the work ("Send anyway", "Save & stop").
   * Left out, a message that would stop the work is queued, and an edit is
   * held back for the edit banner's explicit "Save & stop".
   */
  presetBackgroundChoice?: 'queue' | 'send';
  /**
   * The send menu's Steer row: while a turn runs, send the message into it
   * (read at the agent's next tool call) instead of queueing it for after.
   * Falls through to the ordinary send when no turn is running any more.
   */
  steerIntoTurn?: boolean;
  /**
   * The send menu's "Queue separately" row (true) or its Queue row (false):
   * queue the message as a turn of its own, never merged with the messages
   * queued around it, or as an ordinary queued message. Left out (Enter, the
   * queue button), a message pulled back from a separate one is queued
   * separately again and any other is queued as usual.
   */
  queueSeparately?: boolean;
};

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};

/**
 * A v4 UUID for a steered message or attachment upload request. The id becomes the message's transcript
 * uuid, so it must be a real one. `crypto.randomUUID` only exists in secure
 * contexts, and the app is often opened over plain http on a LAN address
 * (a phone on the same network), so this falls back to `getRandomValues`.
 */
const createSteerMessageId = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** Whether an upload failed because it was aborted on purpose (its attachment was removed). */
const isUploadCanceled = (error: unknown): boolean => (
  error instanceof DOMException && error.name === 'AbortError'
);

/** An attachment as the composer tracks its upload: its File, or a pasted card's id. */
type AttachmentUploadKey = File | string;

/** An upload a send is running, with what aborts it and the attachments it carries. */
type ActiveAttachmentUpload = { controller: AbortController; keys: AttachmentUploadKey[] };

const NO_ATTACHMENT_UPLOADS: ReadonlyMap<AttachmentUploadKey, AttachmentUploadState> = new Map();

/** Whether a live user message is the echo of the steered message with this id. */
const isEchoOfSteer = (echoId: string, messageId: string): boolean => (
  // A text-only message is echoed under its own id; one with images is split
  // into parts named `<id>_text_<n>` / `<id>_images`.
  echoId === messageId || echoId.startsWith(`${messageId}_`)
);

/** A user message of a saved conversation, as far as matching a steered message needs. */
type SavedUserMessage = { id: string; content: string; timestamp: number };

/** The user messages at the end of a session's saved conversation; none when it cannot be read. */
const readSavedUserMessages = async (sessionKey: string): Promise<SavedUserMessage[]> => {
  try {
    const response = await api.providers.sessionMessages(sessionKey, { limit: 100, offset: 0 });
    const body = response.ok ? await response.json() : null;
    const rows: unknown = body?.data?.messages ?? body?.messages;
    return (Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [])
      .filter((row) => row.kind === 'text' && row.role === 'user')
      .map((row) => ({
        id: String(row.id ?? ''),
        content: String(row.content ?? ''),
        timestamp: Date.parse(String(row.timestamp ?? '')) || 0,
      }));
  } catch {
    return [];
  }
};

/**
 * Whether a saved user message is this steered one. Claude keeps the id it was
 * sent with; for the others it is the same text, saved since it was sent (the
 * minute allows for the browser's clock being off).
 */
const isSavedCopyOfSteer = (saved: SavedUserMessage, steer: PendingSteer): boolean => (
  isEchoOfSteer(saved.id, steer.messageId)
  || (steer.content.trim() !== ''
    && saved.content.trim() === steer.content.trim()
    && saved.timestamp >= steer.sentAt - 60_000)
);

/**
 * Whether a slash command is one of this app's built-ins (`/help`, `/clear`,
 * …), which it runs itself, rather than a custom command it expands.
 */
const isBuiltInCommand = (command: SlashCommand): boolean => (
  command.type === 'built-in' || command.metadata?.type === 'builtin'
);

/**
 * Built-ins that act on the session's conversation, so cannot run while a
 * turn is going: `/clear` would drop the context the running turn works in.
 * Every other built-in only shows or opens something, and runs at once.
 */
const IDLE_ONLY_BUILT_IN_COMMANDS = new Set(['/clear']);

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

/**
 * A message to submit in place of the composer's own input: a plan follow-up.
 * It has no queue id until it is queued.
 */
type ComposerSubmission = Omit<QueuedDraft, 'id'>;

/**
 * What a send took from the composer: the typed text (what a chat's draft
 * holds) and the pasted-text cards sent with it. Pasted texts, like
 * attachments, are shared by every chat, so the cleanup after a send that
 * outlasted a chat switch removes exactly these and nothing typed since.
 * `scope` is the chat it was submitted from and `revision` that chat's input
 * revision at that moment; see `settleSubmittedDraft`.
 */
type ComposerSendParts = { typedText: string; pastedTexts: PastedText[]; scope: string | null; revision: number };

/**
 * A session's queue as the draft store holds it, oldest first. `files` holds
 * the browser File objects of messages queued from this composer; a message
 * restored from storage only has its uploaded copies.
 */
const restoreQueuedDrafts = (sessionKey: string, files: Map<string, File[]>): QueuedDraft[] => (
  readQueuedMessages(sessionKey).map((saved) => ({
    id: saved.id,
    content: saved.content,
    attachments: files.get(saved.id) ?? [],
    uploadedAttachments: saved.attachments,
    options: saved.options,
    ...(saved.separate === true ? { separate: true } : {}),
  }))
);

const sameQueuedDrafts = (left: QueuedDraft[], right: QueuedDraft[]): boolean => (
  left.length === right.length
  && left.every((draft, index) => (
    draft.id === right[index]?.id
    && draft.content === right[index]?.content
    && Boolean(draft.separate) === Boolean(right[index]?.separate)
  ))
);

/**
 * A paste this long becomes a card, as Claude does, instead of filling the
 * message box: past this it is easier to read and edit on its own.
 */
const PASTE_CARD_MIN_CHARACTERS = 1_000;
const PASTE_CARD_MIN_LINES = 15;

const isLongPaste = (text: string): boolean => (
  text.length >= PASTE_CARD_MIN_CHARACTERS || text.split('\n').length >= PASTE_CARD_MIN_LINES
);

/**
 * The pasted-text files a send has to refuse, named as the attachment notice
 * shows them: any over the size limit, and, when the message would carry more
 * files than the limit, the newest pastes past it. `pastedFiles` go first in
 * the message, so with `totalFileCount` files in all the newest pastes are the
 * ones over the limit. The picker already keeps the user's own files within it
 * (each paste takes a slot), so only pastes can overflow it.
 */
const findPastedFileRejections = (pastedFiles: File[], totalFileCount: number): AttachmentRejection[] => {
  const overflow = Math.min(pastedFiles.length, Math.max(0, totalFileCount - MAX_CHAT_ATTACHMENT_COUNT));
  const firstOverflowing = pastedFiles.length - overflow;
  return pastedFiles.flatMap((file, index): AttachmentRejection[] => {
    if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
      return [{ fileName: file.name, reason: 'too-large', pastedText: true }];
    }
    return index >= firstOverflowing ? [{ fileName: file.name, reason: 'too-many', pastedText: true }] : [];
  });
};

/**
 * Why sending would cost the session something its held process has: the
 * stop reason, and whether what is lost is Codex subagents' results the main
 * agent has not read (an idle process) rather than background work.
 */
type SendStopImpact = { reason: BackgroundStopReason; losesUnreadResults: boolean };

/**
 * Asks the server whether sending with these options would stop the
 * session's background work (or lose the unread subagent results an idle
 * process holds), and why: only the server knows what the process was
 * started with. Null when it would not. A check that fails says it would, so
 * a message over background work is queued rather than the work stopped
 * unasked (over an idle process it only warns).
 */
const readSendStopImpact = async (
  sessionId: string,
  options: QueuedSendOptions,
  idle: boolean,
): Promise<SendStopImpact | null> => {
  const unknown: SendStopImpact = { reason: 'unavailable', losesUnreadResults: idle };
  try {
    const response = await api.providers.sendCheck(sessionId, options);
    if (!response.ok) {
      return unknown;
    }
    const body = await response.json() as {
      data?: { stopsBackgroundWork?: boolean; reason?: BackgroundStopReason | null; losesUnreadResults?: boolean };
    };
    if (!body.data?.stopsBackgroundWork) {
      return null;
    }
    return { reason: body.data.reason ?? 'unavailable', losesUnreadResults: body.data.losesUnreadResults === true };
  } catch {
    return unknown;
  }
};

/** An id that is unique across devices without asking the server; for queued messages and pasted texts. */
const createLocalId = (): string => (
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
);

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

/**
 * A phone or tablet types through an on-screen keyboard: its return key is
 * labelled "new line", and Shift+Enter — the desktop combination for a newline
 * in Enter-to-send mode — cannot be typed on it at all. `(pointer: coarse)`
 * marks exactly those primary inputs; a touch laptop keeps its fine primary
 * pointer and with it the desktop Enter behaviour.
 */
function isSoftKeyboardEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

/** The composer's input state machine — text, drafts, sending, queueing and the keyboard handling around them; used by ChatInterface. */
export function useChatComposerState({
  selectedProject,
  selectedSession,
  currentSessionId,
  newSessionTrigger,
  provider,
  permissionMode,
  cyclePermissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  currentProviderEffort,
  isLoading,
  processingSessions,
  idleSessionIds,
  canAbortSession,
  tokenBudget,
  sendMessage,
  isConnected = true,
  supportsSideQuestions = false,
  sendByCtrlEnter,
  supportsSteering = false,
  onSessionProcessing,
  onSessionEstablished,
  onFileOpen,
  onShowSettings,
  onClearContext,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  setPendingPermissionRequests,
  routeSessionId = null,
}: UseChatComposerStateArgs) {
  const { t } = useTranslation('chat');
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    const initialScope = routeSessionId || selectedSession?.id || currentSessionId
      || (selectedProject ? `project:${selectedProject.projectId}` : null);
    return {
      scope: initialScope,
      value: initialScope ? readDraftText(initialScope) : '',
    };
  });
  const input = inputState.value;
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  // Long pastes shown as cards rather than in the message box; sent ahead of
  // the typed text and cleared with it, like attached files.
  const [pastedTexts, setPastedTexts] = useState<PastedText[]>([]);
  // Files the latest attach or send attempt refused. A refused file never
  // becomes an attachment (and a refused pasted text keeps its card but cannot
  // go out as a file), so the composer names them in their own notice; without
  // it a refused file just vanishes from a multi-file pick.
  const [attachmentRejections, setAttachmentRejections] = useState<AttachmentRejection[]>([]);
  // Each attachment's place in the upload a send is running, keyed by its
  // File or its pasted card's id, which the chips draw as a progress ring. A
  // failed upload stays `failed` (the chip offers retry and remove); every
  // entry goes as its attachment leaves the composer.
  const [attachmentUploads, setAttachmentUploads] = useState(NO_ATTACHMENT_UPLOADS);
  // The uploads in flight, so removing one of their attachments can abort them.
  const activeUploadsRef = useRef(new Set<ActiveAttachmentUpload>());
  // The send menu choice (steer, queue, ...) of the composer send whose upload
  // failed last, so a chip's retry sends the message the same way again.
  const failedUploadSubmitOptionsRef = useRef<SubmitOptions | undefined>(undefined);
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  // The session whose composer holds a message pulled back out of the queue
  // that had been queued separately, so Enter queues it separately again
  // rather than merging it into the queued message: editing must not quietly
  // undo "Queue separately". Null otherwise; forgotten as soon as the text is
  // emptied (queued, sent or cleared by hand), see setInput.
  const [separateRequeueSessionKey, setSeparateRequeueSessionKey] = useState<string | null>(null);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: ComposerSubmission,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
  const inputValueRef = useRef(input);
  // Read when a send starts, so the established session reports that send's
  // New Session trigger even if the user clicks New Session while it is out.
  // Written once committed, never from a render React throws away.
  const newSessionTriggerRef = useRef(newSessionTrigger);
  useLayoutEffect(() => {
    newSessionTriggerRef.current = newSessionTrigger;
  }, [newSessionTrigger]);
  const selectedProjectId = selectedProject?.projectId;
  // Prefer the stable backend-allocated id (selectedSession.id) but fall back
  // to currentSessionId for a just-established session that hasn't been
  // handed back to the parent's `selectedSession` prop yet.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // Always the composer's own `sendMessage`, never `useWebSocket()` directly,
  // which throws outside a provider and would break the composer's tests.
  const askSideQuestion = useAskSideQuestion(sendMessage);
  // The chat scope a draft belongs to: the open session, or the project for a
  // chat that has not been sent yet and so has no session id. Drafts used to be
  // keyed by project alone, so every session in a project shared one draft.
  const draftScope = routeSessionId ?? sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  const draftScopeRef = useRef(draftScope);
  draftScopeRef.current = draftScope;
  // Edits made while a submit is in progress are counted per draft scope.
  const inputRevisionRef = useRef(new Map<string | null, number>());
  const readInputRevision = useCallback((scope = draftScopeRef.current) => inputRevisionRef.current.get(scope) ?? 0, []);
  // What a send or command would target: read by handlers that can run after
  // an await, so it follows each commit rather than the render that made them.
  const commandTargetRef = useRef({ routeSessionId, boundSessionId: sessionKey });
  useLayoutEffect(() => {
    commandTargetRef.current = { routeSessionId, boundSessionId: sessionKey };
  }, [routeSessionId, sessionKey]);
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    const scope = draftScopeRef.current;
    inputRevisionRef.current.set(scope, readInputRevision(scope) + 1);
    if (typeof next === 'string') inputValueRef.current = next;
    // Emptied text means the pulled-back separate message is gone; whatever
    // is typed next is a new message, queued the default way.
    if (typeof next === 'string' && !next.trim()) setSeparateRequeueSessionKey(null);
    setInputState((previous) => ({
      scope,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, [readInputRevision]);
  // Called once a send that waited on an upload has taken its message: true
  // when the composer still shows the chat it was submitted from, holding
  // exactly that text, so it can be cleared. A chat left during the upload
  // (or a route that moved on before the bound session did) has its stored
  // draft cleared here instead, when that still holds just the sent text, or
  // going back and pressing Enter would send it a second time. Text edited
  // since stays either way: it is the next message, not this one.
  const settleSubmittedDraft = useCallback(({ scope, revision, typedText }: ComposerSendParts): boolean => {
    const unchangedSinceSubmit = readInputRevision(scope) === revision;
    if (draftScopeRef.current !== scope) {
      if (scope && unchangedSinceSubmit && readDraftText(scope) === typedText) {
        writeDraftText(scope, '');
      }
      return false;
    }
    return unchangedSinceSubmit && inputValueRef.current === typedText;
  }, [readInputRevision]);
  // (`submitDraftAction`, which schedules the composer's message, is defined
  // below `findAppCommand`, whose classification it shares.)
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  // Browser File objects of messages queued from this composer, by queue id,
  // so editing one puts its files back into the composer. They cannot be
  // stored, so they live only as long as this composer.
  const queuedFilesRef = useRef(new Map<string, File[]>());
  // This session's queue, mirrored from the draft store (which the server
  // keeps in step) so the cards re-render as messages are queued, edited,
  // removed, or sent by the server.
  const [queuedDrafts, setQueuedDrafts] = useState<QueuedDraft[]>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return [];
    }
    return restoreQueuedDrafts(sessionKey, queuedFilesRef.current);
  });

  // Only for the open session, and only while the composer still holds
  // something: an emptied composer's next message is a new one.
  const requeuesSeparately = separateRequeueSessionKey !== null
    && separateRequeueSessionKey === sessionKey
    && Boolean(input.trim() || attachedFiles.length > 0);

  // Messages this tab sent into a running turn that the agent has not read
  // yet. Each is a card above the composer until its echo reaches the
  // transcript; the run ending without it puts the text back in the composer,
  // and a refusal (the turn had already ended) queues it as the next turn.
  // Every session's, whichever is open: only the open session's are shown.
  const [pendingSteers, setPendingSteers] = useState<PendingSteer[]>([]);
  // Read by the outcome handler, which the realtime listener calls between
  // renders: a refusal can follow an acceptance before React re-renders.
  // Written only through `updatePendingSteers` below, with the state.
  const pendingSteersRef = useRef(pendingSteers);

  // The route names a conversation this view has not bound yet, or names one
  // while the view still holds another. Shared by normal submits, `/btw`, the
  // send menu's side-question row, and Alt+Enter so no path can deliver into
  // the wrong conversation or lose what the user typed once the route binds.
  const refuseUnresolvedRouteSession = useCallback(
    (): boolean => {
      const { routeSessionId, boundSessionId } = commandTargetRef.current;
      if (!routeSessionId || boundSessionId === routeSessionId) {
        return false;
      }
      addMessage({
        type: 'error',
        content: t('input.routeSessionUnresolved'),
        timestamp: new Date(),
      });
      return true;
    },
    [addMessage, t],
  );

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        case 'clear':
          onClearContext?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onClearContext, onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (
    result: CommandExecutionResult,
    isCurrentTarget: () => boolean,
    // How the command itself was submitted ("Queue separately", say), which
    // its expanded body is submitted with in turn.
    forwardedSubmitOptions?: Pick<SubmitOptions, 'queueSeparately' | 'presetBackgroundChoice'>,
  ) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = await confirmDialog(
        'This command contains bash commands that will be executed. Do you want to proceed?',
        { confirmLabel: 'Run' },
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (isCurrentTarget() && inputValueRef.current === commandContent && handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { ...forwardedSubmitOptions, skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage]);

  const executeCommand = useCallback(
    async (
      command: SlashCommand,
      rawInput?: string,
      options?: {
        preserveInput?: boolean;
        submitOptions?: Pick<SubmitOptions, 'queueSeparately' | 'presetBackgroundChoice'>;
      },
    ) => {
      const effectiveInput = rawInput ?? input;
      if (!command || !selectedProject || refuseUnresolvedRouteSession()) {
        return;
      }
      const scope = draftScopeRef.current;
      const originalInput = inputValueRef.current;
      const route = commandTargetRef.current.routeSessionId;
      const isCurrentTarget = () => draftScopeRef.current === scope
        && commandTargetRef.current.routeSessionId === route;

      try {
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          // The selected session first: currentSessionId can still name the previous one.
          sessionId: selectedSession?.id || currentSessionId || null,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (!isCurrentTarget()) {
          if (scope && result.type === 'custom') {
            const saved = readDraftText(scope);
            if (!saved || saved === originalInput) writeDraftText(scope, result.content || '');
          }
          return;
        }
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result, isCurrentTarget, options?.submitOptions);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      currentProviderModel,
      currentSessionId,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      provider,
      refuseUnresolvedRouteSession,
      selectedProject,
      selectedSession?.id,
      addMessage,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  // The slash command this app runs itself for a message — a built-in, or a
  // custom command it expands into a prompt — or null for anything else,
  // including a command the provider runs (`/compact`, a skill), which goes
  // out as typed. The one classification every path uses (send, queue, Queue
  // separately, steer, schedule), so a command never reaches the agent as
  // text from one of them. `typedText` is what was typed, without pasted
  // cards: pasted text that starts with a command name is not a command.
  // Exact "help" is an alias for /help, unless a pasted card makes it a
  // message about the paste.
  const findAppCommand = useCallback(
    (messageText: string, typedText: string, hasPastedCards: boolean): { command: SlashCommand; commandInput: string } | null => {
      const commandInput = messageText.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help' && !hasPastedCards;
      if (!(commandInput.startsWith('/') && typedText.trimStart().startsWith('/')) && !isHelpAlias) {
        return null;
      }
      // The name ends at the first whitespace of any kind, so "/cmd" followed
      // by a line break still runs /cmd (the Claude Code CLI splits the same way).
      const firstWhitespace = commandInput.search(/\s/);
      const commandName = isHelpAlias
        ? '/help'
        : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
      const matchedCommand =
        slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
        (commandName === '/help'
          ? ({
              name: '/help',
              description: 'Show help documentation for Claude Code',
              namespace: 'builtin',
              metadata: { type: 'builtin' },
            } as SlashCommand)
          : undefined);
      if (!matchedCommand || isPromptCommand(matchedCommand)) {
        return null;
      }
      return { command: matchedCommand, commandInput: isHelpAlias ? '/help' : commandInput };
    },
    [slashCommands],
  );

  // Hands the composer's message to `action` (scheduling it, in ChatInterface)
  // and clears what it took once that succeeds. The message is text only, so
  // its pasted cards go inline, ahead of the typed text, rather than as
  // `.txt` files. The typed text is cleared only from the chat it came from
  // and only while unchanged, as after a send that outlasted a chat switch.
  // A custom command goes as typed, named in `customCommand`: the server
  // expands it when it sends the message, as a send from here would now.
  const submitDraftAction = useCallback(async (
    action: (text: string, details: { customCommand: string | null }) => Promise<boolean>,
  ) => {
    const scope = draftScopeRef.current;
    const revision = readInputRevision();
    const text = inputValueRef.current;
    const takenPastedTexts = pastedTexts;
    const content = withPastedTexts(takenPastedTexts, text).trim();
    if (!content) return;
    // A built-in this app runs cannot be scheduled: the server would send its
    // text to the agent as a turn. It stays in the composer. Every other
    // command this app runs is a custom command (see `findAppCommand`).
    const appCommand = findAppCommand(content, text, takenPastedTexts.length > 0);
    if (appCommand && isBuiltInCommand(appCommand.command)) {
      addMessage({
        type: 'error',
        content: t('input.commandNotSchedulable', { command: appCommand.command.name }),
        timestamp: new Date(),
      });
      return;
    }
    if (!(await action(content, { customCommand: appCommand?.command.name ?? null }))) return;

    // Pasted texts are not kept per chat: the ones the message took leave
    // even when another chat is open now.
    setPastedTexts((current) => current.filter((pasted) => !takenPastedTexts.includes(pasted)));
    if (draftScopeRef.current !== scope) {
      if (scope && readInputRevision(scope) === revision && readDraftText(scope) === text) writeDraftText(scope, '');
      return;
    }
    if (readInputRevision() === revision && inputValueRef.current === text) {
      if (scope) writeDraftText(scope, '');
      setInput('');
    }
  }, [addMessage, findAppCommand, pastedTexts, readInputRevision, setInput, t]);

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  // Picker, drag-and-drop and paste all come through here, so the size and count
  // limits are checked in one place and every refused file is reported. Each
  // attempt replaces the notice, so it always describes the latest one. Each
  // pasted-text card goes out as a file too, so the cards take slots as well.
  const handleAttachmentFiles = useCallback((files: File[]) => {
    const accepted: File[] = [];
    const rejections: AttachmentRejection[] = [];
    let freeSlots = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - attachedFiles.length - pastedTexts.length);

    files.forEach((file) => {
      if (!file || typeof file !== 'object') {
        console.warn('Invalid file object:', file);
        return;
      }
      const fileName = file.name || 'Unknown file';
      if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
        rejections.push({ fileName, reason: 'too-large' });
        return;
      }
      if (freeSlots === 0) {
        rejections.push({ fileName, reason: 'too-many' });
        return;
      }
      freeSlots -= 1;
      accepted.push(file);
    });

    setAttachmentRejections(rejections);
    if (accepted.length > 0) {
      setAttachedFiles((previous) => [...previous, ...accepted]);
    }
  }, [attachedFiles, pastedTexts]);

  const dismissAttachmentRejections = useCallback(() => {
    setAttachmentRejections([]);
  }, []);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);

      const pastedText = event.clipboardData.getData('text/plain');
      if (pastedText && isLongPaste(pastedText)) {
        event.preventDefault();
        setPastedTexts((previous) => [...previous, { id: createLocalId(), text: pastedText }]);
      }

      // One call for the whole paste: the free-slot count is read once per call,
      // so attaching the images one by one would let a paste overfill the composer.
      const pastedImages = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (pastedImages.length > 0) {
        handleAttachmentFiles(pastedImages);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        const imageFiles = files.filter((file) => file.type.startsWith('image/'));
        if (imageFiles.length > 0) {
          handleAttachmentFiles(imageFiles);
        }
      }
    },
    [handleAttachmentFiles],
  );

  // A send refused for a pasted text names it in the notice; once the cards
  // change, that notice no longer describes them, so it goes.
  const clearPastedTextRejections = useCallback(() => {
    setAttachmentRejections((current) => (
      current.some((rejection) => rejection.pastedText) ? [] : current
    ));
  }, []);

  const updatePastedText = useCallback((id: string, text: string) => {
    setPastedTexts((previous) => previous.map((pasted) => (pasted.id === id ? { ...pasted, text } : pasted)));
    clearPastedTextRejections();
  }, [clearPastedTextRejections]);

  const removePastedText = useCallback((id: string) => {
    setPastedTexts((previous) => previous.filter((pasted) => pasted.id !== id));
    clearPastedTextRejections();
  }, [clearPastedTextRejections]);

  // Uploads a send's attachments and reports each one's progress to its chip,
  // named by `keys` (index for index with `files`; empty for attachments that
  // have no chip, such as a plan follow-up's). Progress is passed on in whole
  // percents only, so a fast connection does not re-render the composer on
  // every progress event.
  const uploadComposerAttachments = useCallback(
    async (files: File[], keys: AttachmentUploadKey[]): Promise<unknown[]> => {
      if (files.length === 0) {
        return [];
      }
      const upload: ActiveAttachmentUpload = { controller: new AbortController(), keys };
      const setStates = (stateOf: (index: number) => AttachmentUploadState | null) => {
        if (keys.length === 0) {
          return;
        }
        setAttachmentUploads((current) => {
          const next = new Map(current);
          keys.forEach((key, index) => {
            const state = stateOf(index);
            if (state) {
              next.set(key, state);
            } else {
              next.delete(key);
            }
          });
          return next;
        });
      };
      const percents = keys.map(() => -1);
      activeUploadsRef.current.add(upload);
      setStates(() => ({ status: 'uploading', progress: null }));
      try {
        const uploaded = await uploadAttachmentFiles(files, createSteerMessageId(), {
          signal: upload.controller.signal,
          onProgress: (fileProgress) => {
            const next = fileProgress.map((share) => Math.round(share * 100));
            if (next.every((percent, index) => percent === percents[index])) {
              return;
            }
            next.forEach((percent, index) => { percents[index] = percent; });
            setStates((index) => ({ status: 'uploading', progress: percents[index] ?? null }));
          },
        });
        setStates(() => ({ status: 'done' }));
        return uploaded;
      } catch (error) {
        // Canceled by removing an attachment: the others are simply idle again.
        setStates(() => (isUploadCanceled(error)
          ? null
          : { status: 'failed', message: error instanceof Error ? error.message : 'Upload failed.' }));
        throw error;
      } finally {
        // Before the caller clears the chips, so that clearing aborts nothing.
        activeUploadsRef.current.delete(upload);
      }
    },
    [],
  );

  // An attachment leaving the composer takes its upload state with it. One
  // removed while a send uploads it cancels that send (the send is no longer
  // what the user means to send); the rest of the message stays in the
  // composer to send again. Sent attachments leave only after their upload
  // settled, so this never aborts a send that is going out.
  const composerAttachmentKeysRef = useRef(new Set<AttachmentUploadKey>());
  useEffect(() => {
    const present = new Set<AttachmentUploadKey>([...attachedFiles, ...pastedTexts.map((pasted) => pasted.id)]);
    const removed = [...composerAttachmentKeysRef.current].filter((key) => !present.has(key));
    composerAttachmentKeysRef.current = present;
    if (removed.length === 0) {
      return;
    }
    for (const upload of activeUploadsRef.current) {
      if (upload.keys.some((key) => removed.includes(key))) {
        upload.controller.abort();
      }
    }
    setAttachmentUploads((current) => {
      if (!removed.some((key) => current.has(key))) {
        return current;
      }
      const next = new Map(current);
      removed.forEach((key) => next.delete(key));
      return next;
    });
  }, [attachedFiles, pastedTexts]);

  // No `maxSize` / `maxFiles` here: react-dropzone would set those files aside
  // before `onDrop` (and `maxFiles` refuses the whole drop, not just the extra
  // files), so `handleAttachmentFiles` applies both limits itself and reports them.
  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    onDrop: (acceptedFiles) => handleAttachmentFiles(acceptedFiles),
    noClick: true,
    noKeyboard: true,
  });

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();

    return {
      model: currentProviderModel,
      effort: currentProviderEffort,
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
    };
  }, [
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // `buildSendOptions` for the background-work preview below, which must not
  // re-run each time the selected session object is replaced.
  const buildSendOptionsRef = useRef(buildSendOptions);
  useEffect(() => {
    buildSendOptionsRef.current = buildSendOptions;
  }, [buildSendOptions]);

  // The open session's background work, while no turn is being written: a
  // message sent now goes to the process holding that work, or, when that
  // process cannot take it, stops the work.
  const openSessionActivity = sessionKey ? processingSessions?.get(sessionKey) : undefined;
  const hasOpenBackgroundWork = !isLoading && Boolean(openSessionActivity?.background);
  // Or no work, but a process kept idle with Codex subagents' results unread:
  // a message sent now goes to it, or, when it cannot take it, loses them.
  // Nothing runs, so that is only warned about: the send is never held.
  const hasOpenIdleProcess = !isLoading && !hasOpenBackgroundWork
    && Boolean(sessionKey && idleSessionIds?.has(sessionKey));
  // What the server's answer depends on: the session, the options the message
  // would carry and the work itself (a task ending or starting can change it,
  // and so does the work ending with the process kept idle).
  const backgroundPreviewKey = (hasOpenBackgroundWork || hasOpenIdleProcess) && sessionKey
    ? JSON.stringify([
      sessionKey,
      currentProviderModel,
      currentProviderEffort,
      permissionMode,
      (openSessionActivity?.tasks ?? []).map((task) => task.taskId).sort(),
      hasOpenIdleProcess,
    ])
    : null;

  // The server's answer to "would sending now stop the open session's
  // background work?", asked ahead of any send so the composer can show that
  // Enter queues (and offer Send anyway) before the user presses it. Kept with
  // the key it answers, so an answer for another session, effort or set of
  // tasks reads as unknown rather than as this one's. The send itself asks
  // again; this only shapes the composer.
  const [backgroundStopPreview, setBackgroundStopPreview] = useState<{ key: string; impact: SendStopImpact | null } | null>(null);

  useEffect(() => {
    if (!backgroundPreviewKey || !sessionKey) {
      return;
    }
    let cancelled = false;
    void readSendStopImpact(sessionKey, buildSendOptionsRef.current(''), hasOpenIdleProcess).then((impact) => {
      if (!cancelled) {
        setBackgroundStopPreview({ key: backgroundPreviewKey, impact });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [backgroundPreviewKey, hasOpenIdleProcess, sessionKey]);

  /**
   * Why a message sent now would stop the open session's background work, or
   * null when it would not (or there is none, or the server has not answered
   * yet). An edit always would: it restarts the session. Used by ChatComposer
   * to queue on Enter, show the send menu with Send anyway, and ask for an
   * explicit "Save & stop" on an edit.
   */
  const previewImpact = backgroundStopPreview?.key === backgroundPreviewKey ? backgroundStopPreview.impact : null;
  const backgroundSendStopReason: BackgroundStopReason | null = !hasOpenBackgroundWork
    ? null
    : editingAnchorId
      ? 'edit'
      // A process the server reports idle holds no work to queue behind.
      : previewImpact && !previewImpact.losesUnreadResults
        ? previewImpact.reason
        : null;
  /**
   * Whether a message (or the edit) sent now would start a new process and
   * lose Codex subagents' results the main agent has not read yet: the
   * session's process is kept idle for them and cannot take this send. Only
   * a warning, shown before the send so the settings can be changed back;
   * the send itself goes as usual. Used by ChatComposer for its note and the
   * edit banner.
   */
  const sendLosesUnreadResults = hasOpenIdleProcess
    && (Boolean(editingAnchorId) || Boolean(previewImpact?.losesUnreadResults));

  // The edit whose Enter (or send button) was held back because saving it
  // would stop the session's background work: the edit banner then says so,
  // louder, next to its "Save & stop" action. Kept by anchor id so it lapses
  // on its own when that edit is saved, cancelled or replaced by another (and
  // cleared when an edit begins).
  const [editStopConfirmAnchorId, setEditStopConfirmAnchorId] = useState<string | null>(null);
  const editStopConfirmRequested = editingAnchorId !== null && editStopConfirmAnchorId === editingAnchorId;

  // A side question never touches the session: on a successful ask, the
  // typed text is cleared the same way a sent message is, without the parts
  // (queued draft, session processing) that belong only to an actual turn.
  // A side question cannot carry attachments, so they are left untouched — unlike a real
  // send, which takes them. Called only when `askSideQuestion` returned
  // `true`; a refusal (no connection) leaves the text in place too, so the
  // user does not lose what they typed.
  //
  // Also ends edit mode, matching `cancelEditMessage`: a side question asked
  // while editing a sent message must not leave `editingAnchorId` set over
  // the now-empty composer, which previously turned the next plain send into
  // a `chat.edit-send` that replaced the edited turn and everything after it.
  // Every caller asks synchronously from the open composer, so the open
  // chat's draft is the one the question was typed in.
  const clearComposerAfterSideQuestion = useCallback(() => {
    if (draftScopeRef.current) {
      writeDraftText(draftScopeRef.current, '');
    }
    setInput('');
    inputValueRef.current = '';
    setEditingAnchorId(null);
    resetCommandMenuState();
    setIsTextareaExpanded(false);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [resetCommandMenuState, setInput]);

  // Shared by the `/btw` command, Option/Alt+Enter and the send menu's side
  // question row: all three ask the same way and clear the composer the same way on success, and
  // refuse the same way when there is nothing to ask it on — no connection,
  // no provider support, or (a brand-new chat) no session yet. Without this
  // check here, a caller with no session relied on `useAskSideQuestion`
  // refusing a null `sessionId` on its own, which it does silently: the
  // keypress did nothing, with no error and no explanation. Checking it once,
  // here, means every caller gets the same `noSession` message instead of
  // each needing its own copy of the check.
  const askSideQuestionAndClear = useCallback(
    (sessionId: string | null, text: string) => {
      if (refuseUnresolvedRouteSession()) {
        return;
      }
      if (!supportsSideQuestions) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.unsupported'),
          timestamp: Date.now(),
        });
        return;
      }
      if (!sessionId) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.noSession'),
          timestamp: Date.now(),
        });
        return;
      }
      if (askSideQuestion(sessionId, text, { model: currentProviderModel }, isConnected)) {
        clearComposerAfterSideQuestion();
      }
    },
    [addMessage, askSideQuestion, clearComposerAfterSideQuestion, currentProviderModel, isConnected, refuseUnresolvedRouteSession, supportsSideQuestions, t],
  );

  // Adds a composed message to the end of a session's queue (the server sends
  // them one per turn, oldest first) and clears the composer it came from.
  // Used while a turn is in flight and while sending now would stop the
  // session's background work. Attachments must already be uploaded.
  const queueMessage = useCallback(
    (
      queuedSessionKey: string,
      message: { content: string; options: QueuedSendOptions; uploadedAttachments: unknown[]; files: File[]; separate?: boolean },
      // What the message took from the composer; null when it did not come
      // from the composer input (a plan follow-up, a refused steer).
      takenFromComposer: ComposerSendParts | null,
    ) => {
      // The card shows at once; the store takes it back out if the server
      // refuses it.
      const id = createLocalId();
      queuedFilesRef.current.set(id, message.files);
      void appendQueuedMessage(queuedSessionKey, {
        id,
        content: message.content,
        options: message.options,
        attachments: message.uploadedAttachments,
        // Sent only when set, so an ordinary queued message keeps its shape.
        ...(message.separate ? { separate: true } : {}),
      }).then((result) => {
        if (result.kept) {
          return;
        }
        queuedFilesRef.current.delete(id);
        // Its files come back for the retry whenever the chat it was queued
        // for is open when the refusal arrives, also after a switch away and
        // back: all were taken from this composer. Browser files cannot
        // follow it into a composer that is not open. The text comes back
        // with Up, as the error says.
        if (message.files.length > 0 && sessionKeyRef.current === queuedSessionKey) {
          setAttachedFiles((current) => [...message.files.filter((file) => !current.includes(file)), ...current]);
        }
        addMessage({
          type: 'error',
          content: `Could not queue your message${result.reason ? `: ${result.reason}` : ''}. Press Up in the message box to get it back, then try again.`,
          timestamp: new Date(),
        });
      });

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(message.content, queuedSessionKey);

      // A plan follow-up is not the composer's input: it is left as it is.
      if (!takenFromComposer) {
        return;
      }
      // Attachments and pasted texts are not kept per chat: the queued ones
      // leave even when another chat is open now, or a send from there would
      // take them along.
      setAttachedFiles((files) => files.filter((file) => !message.files.includes(file)));
      setPastedTexts((current) => current.filter((pasted) => !takenFromComposer.pastedTexts.includes(pasted)));
      if (!settleSubmittedDraft(takenFromComposer)) {
        return;
      }

      setInput('');
      inputValueRef.current = '';
      setAttachmentRejections([]);
      resetCommandMenuState();
      setIsTextareaExpanded(false);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
      if (draftScopeRef.current) {
        writeDraftText(draftScopeRef.current, '');
      }
    },
    [addMessage, recordSentMessage, resetCommandMenuState, setInput, settleSubmittedDraft],
  );

  // Every change to the pending steers goes through here so the ref the
  // outcome handler reads is never behind the state.
  const updatePendingSteers = useCallback((update: (current: PendingSteer[]) => PendingSteer[]) => {
    const next = update(pendingSteersRef.current);
    pendingSteersRef.current = next;
    setPendingSteers(next);
  }, []);

  // Sends a message into the session's running turn (`chat.steer`): the agent
  // reads it at its next tool call, without the turn stopping. It leaves the
  // composer at once, as a sent message does, and waits as a card until the
  // agent reads it. Attachments must already be uploaded.
  const steerIntoRunningTurn = useCallback(
    (
      message: { content: string; attachments: File[]; uploadedAttachments: unknown[] },
      steerSessionKey: string,
      takenFromComposer: ComposerSendParts,
    ) => {
      const messageId = createSteerMessageId();
      updatePendingSteers((current) => [...current, {
        messageId,
        sessionKey: steerSessionKey,
        content: message.content,
        attachments: message.attachments,
        uploadedAttachments: message.uploadedAttachments,
        // Kept for a refusal, which may be settled with another session open.
        sendOptions: buildSendOptions(message.content),
        sentAt: Date.now(),
        status: 'sending',
      }]);
      sendMessage({
        type: 'chat.steer',
        sessionId: steerSessionKey,
        messageId,
        content: message.content,
        options: { attachments: message.uploadedAttachments },
      });
      recordSentMessage(message.content, steerSessionKey);
      // Attachments and pasted texts are not kept per chat: the steered ones
      // leave even when another chat is open now. The pasted texts went out
      // with it, as files.
      setAttachedFiles((files) => files.filter((file) => !message.attachments.includes(file)));
      setPastedTexts((current) => current.filter((pasted) => !takenFromComposer.pastedTexts.includes(pasted)));

      if (settleSubmittedDraft(takenFromComposer)) {
        setInput('');
        inputValueRef.current = '';
        setAttachmentRejections([]);
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      }
    },
    [buildSendOptions, recordSentMessage, resetCommandMenuState, sendMessage, setInput, settleSubmittedDraft, updatePendingSteers],
  );

  // What the user asked for each steered message being taken back, until the
  // server answers: put it back in the message box, or drop it.
  const steerCancelIntentsRef = useRef(new Map<string, 'edit' | 'delete'>());

  // Cards belong to the session they were sent into and are kept, hidden,
  // while another session is open: a refusal or a stop can still arrive for
  // them, and settles them there.
  //
  // The files of steered messages put back into the draft of a session that
  // was not open when its run stopped, by session. Browser files cannot be
  // stored with the draft, so they wait here for that session's composer.
  const restoredSteerFilesRef = useRef(new Map<string, File[]>());

  // Puts steered messages nothing will deliver any more back into their
  // session's composer, ahead of what it holds: the box when it is open, its
  // stored draft (and its files once it opens) when it is not.
  const restoreSteersToComposer = useCallback((steerSessionKey: string, steers: PendingSteer[]) => {
    const isOpen = sessionKeyRef.current === steerSessionKey;
    const restored = [...steers.map((steer) => steer.content), isOpen ? inputValueRef.current : readDraftText(steerSessionKey)]
      .filter((part) => part.trim())
      .join('\n\n');
    writeDraftText(steerSessionKey, restored);
    if (isOpen) {
      setInput(restored);
      inputValueRef.current = restored;
      setAttachedFiles((current) => [...steers.flatMap((steer) => steer.attachments), ...current]);
      return;
    }
    restoredSteerFilesRef.current.set(steerSessionKey, [
      ...steers.flatMap((steer) => steer.attachments),
      ...(restoredSteerFilesRef.current.get(steerSessionKey) ?? []),
    ]);
  }, [setInput]);

  /**
   * Settles a steered message as the realtime handler reports on it. Used by
   * ChatInterface, which hands it to the realtime handler.
   */
  const handleSteerOutcome = useCallback(
    (_sessionId: string, messageId: string, outcome: SteerOutcome) => {
      if (outcome === 'canceled' || outcome === 'cancelRefused') {
        const intent = steerCancelIntentsRef.current.get(messageId);
        steerCancelIntentsRef.current.delete(messageId);
        const takenBack = pendingSteersRef.current.find((candidate) => candidate.messageId === messageId);
        // Refused: the agent has it, and its echo takes the card away.
        if (outcome === 'canceled' && takenBack) {
          updatePendingSteers((current) => current.filter((candidate) => candidate.messageId !== messageId));
          if (intent !== 'delete') {
            restoreSteersToComposer(takenBack.sessionKey, [takenBack]);
          }
        }
        return;
      }
      if (outcome === 'delivered') {
        if (pendingSteersRef.current.some((steer) => isEchoOfSteer(messageId, steer.messageId))) {
          updatePendingSteers((current) => current.filter((steer) => !isEchoOfSteer(messageId, steer.messageId)));
        }
        return;
      }

      const steer = pendingSteersRef.current.find((candidate) => candidate.messageId === messageId);
      if (!steer) {
        return;
      }
      if (outcome === 'accepted') {
        updatePendingSteers((current) => current.map((candidate) => (
          candidate.messageId === messageId ? { ...candidate, status: 'accepted' } : candidate
        )));
        return;
      }

      // Refused: the turn had already ended when it arrived. The user meant it
      // for this conversation now, so it goes out as the next turn — the
      // queue sends it as soon as the session is idle, which it about is.
      // Queued for its own session, with that session's options, whichever
      // session is open now.
      updatePendingSteers((current) => current.filter((candidate) => candidate.messageId !== messageId));
      // It already left the composer, so whatever was typed since stays put.
      queueMessage(steer.sessionKey, {
        content: steer.content,
        options: steer.sendOptions,
        uploadedAttachments: steer.uploadedAttachments,
        files: steer.attachments,
      }, null);
    },
    [queueMessage, restoreSteersToComposer, updatePendingSteers],
  );

  /**
   * The session's run ended in front of this page (its `complete` arrived), so
   * a steered message still unread stays unread: the user stopped the turn, or
   * it failed. It waited its turn like a queued message, so it now goes out as
   * the next one, as the queued messages do after a Stop. Used by
   * ChatInterface, which hands it to the realtime handler.
   */
  const handleRunEndedWithSteers = useCallback((endedSessionKey: string) => {
    const unread = pendingSteersRef.current.filter(
      (steer) => steer.sessionKey === endedSessionKey && steer.status === 'accepted',
    );
    if (unread.length === 0) {
      return;
    }
    updatePendingSteers((current) => current.filter((steer) => !unread.includes(steer)));
    const intents = steerCancelIntentsRef.current;
    const takenBack = unread.filter((steer) => intents.get(steer.messageId) === 'edit');
    if (takenBack.length > 0) {
      restoreSteersToComposer(endedSessionKey, takenBack);
    }
    for (const steer of unread) {
      if (!intents.has(steer.messageId)) {
        queueMessage(steer.sessionKey, {
          content: steer.content,
          options: steer.sendOptions,
          uploadedAttachments: steer.uploadedAttachments,
          files: steer.attachments,
        }, null);
      }
      intents.delete(steer.messageId);
    }
  }, [queueMessage, restoreSteersToComposer, updatePendingSteers]);

  // A session found idle without its run's `complete` (the page slept, or the
  // socket was down) says nothing about whether the agent read a steered
  // message first. The saved conversation does: one that is in it is done, and
  // the rest go back into the composer rather than being sent a second time.
  const steerChecksRef = useRef(new Set<string>());
  useEffect(() => {
    const settled = new Set(pendingSteers
      .filter((steer) => steer.status === 'accepted')
      .map((steer) => steer.sessionKey)
      .filter((steerSessionKey) => {
        if (steerSessionKey === sessionKey) {
          return !isLoading;
        }
        const activity = processingSessions?.get(steerSessionKey);
        return processingSessions !== undefined && !(activity && !activity.background);
      }));
    for (const steerSessionKey of settled) {
      if (steerChecksRef.current.has(steerSessionKey)) {
        continue;
      }
      steerChecksRef.current.add(steerSessionKey);
      void readSavedUserMessages(steerSessionKey).then((saved) => {
        steerChecksRef.current.delete(steerSessionKey);
        const steers = pendingSteersRef.current.filter(
          (steer) => steer.sessionKey === steerSessionKey && steer.status === 'accepted',
        );
        if (steers.length === 0) {
          return;
        }
        updatePendingSteers((current) => current.filter((steer) => !steers.includes(steer)));
        const unread = steers.filter((steer) => (
          !saved.some((message) => isSavedCopyOfSteer(message, steer))
          && steerCancelIntentsRef.current.get(steer.messageId) !== 'delete'
        ));
        if (unread.length > 0) {
          restoreSteersToComposer(steerSessionKey, unread);
        }
      });
    }
  }, [isLoading, pendingSteers, processingSessions, restoreSteersToComposer, sessionKey, updatePendingSteers]);

  // Asks the server to take a steered message back before the agent reads it:
  // `edit` returns it to the message box, `delete` drops it. The card stays
  // until the answer, since the agent may have read it a moment ago.
  const takeBackSteer = useCallback((messageId: string, intent: 'edit' | 'delete') => {
    const steer = pendingSteersRef.current.find((candidate) => candidate.messageId === messageId);
    if (!steer || steer.status !== 'accepted') {
      return;
    }
    steerCancelIntentsRef.current.set(messageId, intent);
    sendMessage({ type: 'chat.steer-cancel', sessionId: steer.sessionKey, messageId });
  }, [sendMessage]);

  // Opening a session gives back the files of its steered messages restored
  // into its draft while it was not open.
  useEffect(() => {
    const restoredFiles = sessionKey ? restoredSteerFilesRef.current.get(sessionKey) : undefined;
    if (!sessionKey || !restoredFiles) {
      return;
    }
    restoredSteerFilesRef.current.delete(sessionKey);
    setAttachedFiles((current) => [...restoredFiles, ...current.filter((file) => !restoredFiles.includes(file))]);
  }, [sessionKey]);

  // Only the open session's cards are shown.
  const visiblePendingSteers = useMemo(
    () => pendingSteers.filter((steer) => steer.sessionKey === sessionKey),
    [pendingSteers, sessionKey],
  );

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: ComposerSubmission,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      // Snapshot now: the New Session trigger this send started under, even if
      // the user clicks New Session while the upload or allocation is out.
      const sendNewSessionTrigger = newSessionTriggerRef.current;
      // What was typed (or the follow-up being submitted), without the pasted
      // texts: only it can be a slash command, and it names a new chat.
      const typedInput = queuedSubmission?.content ?? inputValueRef.current;
      // A follow-up submitted in place of the input takes no pasted cards.
      const sentPastedTexts = queuedSubmission ? [] : pastedTexts;
      // Each pasted card goes as a `.txt` file, as Claude sends a long paste,
      // and the message text is only what was typed. A message that opens
      // with "/" is read as a slash command, whose input is its argument
      // text, not a file: there the pastes stay inline after the command, as
      // they always did (a custom command's `$ARGUMENTS` gets them).
      const inlinesPastedTexts = typedInput.trimStart().startsWith('/');
      const currentInput = inlinesPastedTexts ? withPastedTexts(sentPastedTexts, typedInput) : typedInput;
      const pastedFiles = inlinesPastedTexts ? [] : createPastedTextFiles(sentPastedTexts);
      // A new chat sent with only pastes is still named after their words.
      const summaryInput = typedInput.trim() ? typedInput : withPastedTexts(sentPastedTexts, typedInput);
      // Pasted files go first, in paste order, ahead of the user's own files.
      const currentAttachments = queuedSubmission?.attachments ?? [...pastedFiles, ...attachedFiles];
      // The chips the upload's progress shows on, file for file: a pasted
      // file's card by its id, an attached file by itself. A follow-up has none.
      const uploadKeys: AttachmentUploadKey[] = queuedSubmission
        ? []
        : [...(inlinesPastedTexts ? [] : sentPastedTexts.map((pasted) => pasted.id)), ...attachedFiles];
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      if (
        (
          !currentInput.trim()
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
        )
        || !selectedProject
      ) {
        return;
      }
      // The chat this send belongs to: the upload and session allocation below can outlast a
      // chat switch, and the cleanup at the end must not empty whichever chat is open by then.
      const submittedScope = draftScopeRef.current;
      const sentParts: ComposerSendParts = {
        typedText: typedInput,
        pastedTexts: sentPastedTexts,
        scope: submittedScope,
        revision: readInputRevision(submittedScope),
      };

      // Check route binding before `/btw`, queue, steer, and normal send so
      // neither side questions nor turn submissions can land in a stale chat
      // or allocate a duplicate session while the routed session resolves.
      if (refuseUnresolvedRouteSession()) {
        return;
      }

      // `/btw <question>` never becomes a turn: checked before the in-flight
      // queue below, since that branch runs before slash-command
      // interception ever would. Recognised in every state, including a
      // brand-new chat that has no session yet — there is nothing to ask it
      // on the side of, so `askSideQuestionAndClear` refuses it with an error
      // instead of falling through to the normal send path below, which
      // would otherwise allocate a session and send the raw `/btw ...` text
      // as a turn. A queued re-dispatch never carries this prefix, so it is
      // skipped.
      if (!queuedSubmission && !submitOptions?.skipCommandInterception) {
        // The typed text only: pasted cards go ahead of it, so with any the
        // message no longer starts with the command.
        const btwMatch = typedInput.trim().match(/^\/btw(?:\s+([\s\S]*))?$/i);
        if (btwMatch) {
          askSideQuestionAndClear(sessionKey, btwMatch[1] ?? '');
          return;
        }
      }

      // Pasted files count toward the per-message file limit and its size
      // limit, as attached files do. A send that breaks either is refused
      // here, with everything left in the composer, rather than dropping a
      // paste or failing the upload: the attachment notice names each pasted
      // text that cannot go out, and its card stays to be edited or removed.
      const pastedFileRejections = findPastedFileRejections(pastedFiles, currentAttachments.length);
      if (pastedFileRejections.length > 0) {
        setAttachmentRejections(pastedFileRejections);
        return;
      }

      // A command this app runs itself (see `findAppCommand`), checked before
      // the in-flight queue below: queued, its text would later reach the
      // agent as a turn. It runs here instead — a custom command's expanded
      // prompt is submitted again, and queued then if a turn is still going.
      const appCommand = submitOptions?.skipCommandInterception
        ? null
        : findAppCommand(currentInput, typedInput, pastedFiles.length > 0);
      const runAppCommand = (command: SlashCommand, commandInput: string) => {
        executeCommand(command, commandInput, {
          // The expanded prompt is queued the way the command was (Queue
          // separately, say). Never steered: a command is a turn of its own.
          submitOptions: {
            queueSeparately: submitOptions?.queueSeparately,
            presetBackgroundChoice: submitOptions?.presetBackgroundChoice,
          },
        });
        recordSentMessage(currentInput);
        setInput('');
        inputValueRef.current = '';
        setAttachedFiles([]);
        setPastedTexts([]);
        setAttachmentRejections([]);
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
      };

      // A turn is already in flight: stash this message instead of sending it.
      // Upload attached files now so the queued record contains durable image
      // descriptors that can be sent even if another session is open later.
      if (isLoading) {
        const queuedSessionKey = sessionKey;
        if (!queuedSessionKey) {
          // Nothing has been sent yet, so there is no session to queue for.
          return;
        }

        if (appCommand) {
          // `/clear` would pull the context out from under the running turn:
          // refused, and left in the composer to send once the turn ends.
          if (isBuiltInCommand(appCommand.command) && IDLE_ONLY_BUILT_IN_COMMANDS.has(appCommand.command.name)) {
            addMessage({
              type: 'error',
              content: t('input.commandUnavailableWhileRunning', { command: appCommand.command.name }),
              timestamp: new Date(),
            });
            return;
          }
          runAppCommand(appCommand.command, appCommand.commandInput);
          return;
        }

        // Enter hands the message to the running turn when the provider can
        // take it: the agent reads it at its next step, as in Claude Code,
        // instead of after everything it is doing. The send menu's other rows
        // say outright that it waits for the turn's end. A slash command is a
        // turn of its own, so it always waits, and so does a message that was
        // queued separately before it was pulled back for an edit.
        const asksToWait = submitOptions?.presetBackgroundChoice === 'queue'
          || submitOptions?.queueSeparately === true
          || submitOptions?.skipCommandInterception === true
          || requeuesSeparately
          || editingAnchorId !== null
          || !canAbortSession;
        const steersIntoTurn = (submitOptions?.steerIntoTurn === true || !asksToWait)
          && supportsSteering
          && !queuedSubmission
          && !typedInput.trimStart().startsWith('/');
        const queuedOptions = queuedSubmission?.options ?? buildSendOptions(summaryInput);
        const queuesSeparately = submitOptions?.queueSeparately ?? (!queuedSubmission && requeuesSeparately);
        let uploadedAttachments: unknown[] = [];
        try {
          uploadedAttachments = [
            ...previouslyUploadedAttachments,
            ...await uploadComposerAttachments(currentAttachments, uploadKeys),
          ];
        } catch (error) {
          if (isUploadCanceled(error)) {
            return;
          }
          if (!queuedSubmission) {
            failedUploadSubmitOptionsRef.current = submitOptions;
          }
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Queued file upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (steersIntoTurn) {
          steerIntoRunningTurn({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
          }, queuedSessionKey, sentParts);
          return;
        }

        queueMessage(queuedSessionKey, {
          content: currentInput,
          options: queuedOptions,
          uploadedAttachments,
          files: currentAttachments,
          separate: queuesSeparately,
        }, queuedSubmission ? null : sentParts);
        return;
      }

      // Intercept slash commands only when "/" is the first input character
      // (and exact "help"); see `findAppCommand`.
      if (appCommand) {
        runAppCommand(appCommand.command, appCommand.commandInput);
        return;
      }

      // An edit resumes the transcript partway in a new process, which stops
      // the session's background work. It can be neither queued nor sent on
      // Enter: only the edit banner's "Save & stop" (a preset `send`) sends
      // it. Held back before the upload, with everything left in the
      // composer, and the banner is told to ask for that action.
      if (
        editingAnchorId
        && submitOptions?.presetBackgroundChoice !== 'send'
        && sessionKey
        && processingSessionsRef.current?.get(sessionKey)?.background
      ) {
        setEditStopConfirmAnchorId(editingAnchorId);
        return;
      }

      const messageContent = currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await uploadComposerAttachments(currentAttachments, uploadKeys);
        } catch (error) {
          if (isUploadCanceled(error)) {
            return;
          }
          if (!queuedSubmission) {
            failedUploadSubmitOptionsRef.current = submitOptions;
          }
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }

      const resolvedProjectPath = selectedProject.fullPath || selectedProject.path || '';
      const sessionSummary = getNotificationSessionSummary(selectedSession, summaryInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      // Built once: the new session row records the same selection the send carries.
      // Named after the typed text (or, with only pastes, their words).
      const sendOptions = queuedSubmission?.options ?? buildSendOptions(summaryInput);
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      if (!targetSessionId) {
        let createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: resolvedProjectPath,
            // Only names the new session; with nothing typed, the pastes do.
            initialMessage: summaryInput,
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          });
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }

        onSessionEstablished?.(targetSessionId, {
          provider,
          project: selectedProject,
          summary: createdSessionName,
          newSessionTrigger: sendNewSessionTrigger,
          selection: {
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          },
        });
      }

      // A message goes to the process a session's background work runs under,
      // so that work carries on. When the server says that process would not
      // take it (a different reasoning effort, say), sending would stop the
      // agents, workflows and commands it still has going; the message is
      // queued instead, as during a running turn, and the server sends it
      // once the work ends. The send menu's Send anyway (a preset `send`)
      // sends it now regardless; its Queue rows (a preset `queue`) queue it
      // without asking. An edit was held back above.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      const presetBackgroundChoice = submitOptions?.presetBackgroundChoice;
      // A process kept idle with Codex subagents' results unread holds no
      // work: a message for it is never queued, even when the server turns
      // out to hold it idle (its preview warned that a new process loses them).
      if (backgroundActivity?.background && presetBackgroundChoice !== 'send' && !editingAnchorId) {
        const impact = presetBackgroundChoice === 'queue' ? null : await readSendStopImpact(targetSessionId, sendOptions, false);
        const queuesBehindWork = presetBackgroundChoice === 'queue' || (impact !== null && !impact.losesUnreadResults);
        if (queuesBehindWork) {
          // Attachments were uploaded above; queue the same descriptors. The
          // server holds it until sending it would no longer stop the work.
          queueMessage(targetSessionId, {
            content: currentInput,
            options: sendOptions,
            uploadedAttachments,
            files: currentAttachments,
            separate: submitOptions?.queueSeparately ?? (!queuedSubmission && requeuesSeparately),
          }, queuedSubmission ? null : sentParts);
          return;
        }
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      // The echo's id goes with the send, and the server opens the run with
      // the prompt under that id: other tabs show it, this one keeps its echo.
      const clientMessageId = createLocalMessageId();
      const userMessage: ChatMessage = {
        type: 'user',
        clientMessageId,
        content: currentInput,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(editingAnchorId ? { replacesAnchorId: editingAnchorId } : {}),
      };

      addMessage(userMessage);
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). The id is always
      // concrete at this point — no pending placeholder exists anymore.
      onSessionProcessing?.(targetSessionId, {
        statusText: null,
        canInterrupt: true,
      });

      setIsUserScrolledUp(false);
      setTimeout(() => scrollToBottom(), 100);

      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        clientMessageId,
        options: {
          ...sendOptions,
          attachments: uploadedAttachments,
        },
      });
      // Only this send's edit: an edit begun in another chat during the upload stays.
      setEditingAnchorId((current) => (current === editingAnchorId ? null : current));

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput, targetSessionId);
      // Attachments and pasted texts are not kept per chat, so only the ones just sent go.
      setAttachedFiles((files) => files.filter((file) => !currentAttachments.includes(file)));
      setPastedTexts((current) => current.filter((pasted) => !sentParts.pastedTexts.includes(pasted)));
      // A brand-new chat moves from its project scope to its allocated session id meanwhile.
      const stillOpen = draftScopeRef.current === submittedScope || draftScopeRef.current === targetSessionId;
      if (!stillOpen) {
        // The chat left keeps text the user went back and edited during the
        // upload. Its draft holds the typed text only, not the pasted cards.
        if (submittedScope && readDraftText(submittedScope) === typedInput) {
          writeDraftText(submittedScope, '');
        }
        return;
      }
      if (submittedScope) {
        writeDraftText(submittedScope, '');
      }
      setInput('');
      inputValueRef.current = '';
      resetCommandMenuState();
      setAttachmentRejections([]);
      setIsTextareaExpanded(false);

      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    },
    [
      selectedSession,
      askSideQuestionAndClear,
      attachedFiles,
      pastedTexts,
      buildSendOptions,
      canAbortSession,
      currentSessionId,
      editingAnchorId,
      executeCommand,
      findAppCommand,
      isLoading,
      onSessionProcessing,
      onSessionEstablished,
      provider,
      queueMessage,
      readInputRevision,
      recordSentMessage,
      requeuesSeparately,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
      addMessage,
      setIsUserScrolledUp,
      steerIntoRunningTurn,
      supportsSteering,
      refuseUnresolvedRouteSession,
      t,
      uploadComposerAttachments,
    ],
  );

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: ComposerSubmission,
      submitOptions?: SubmitOptions,
    ) => {
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage],
  );

  // The send menu's entry point (and the edit banner's "Save & stop", which is
  // its `send`): side question never becomes a turn, so it never goes
  // through `submitMessage`; Queue and Send anyway settle what happens to the
  // session's background work up front, so the send asks the server nothing; Steer
  // goes through the submit like Queue does (same upload and validation) and
  // only diverges once the message is ready to leave the composer. Queue and
  // Queue separately say outright whether the message merges, overriding what
  // an edited separate message would otherwise do.
  const handleSendMenuChoice = useCallback(
    async (choice: 'queue' | 'queueSeparately' | 'steer' | 'sideQuestion' | 'send'): Promise<void> => {
      if (choice === 'sideQuestion') {
        askSideQuestionAndClear(sessionKey, inputValueRef.current);
        return;
      }
      if (choice === 'steer') {
        await handleSubmit(createFakeSubmitEvent(), undefined, { steerIntoTurn: true });
        return;
      }
      if (choice === 'send') {
        await handleSubmit(createFakeSubmitEvent(), undefined, { presetBackgroundChoice: 'send' });
        return;
      }
      await handleSubmit(createFakeSubmitEvent(), undefined, {
        presetBackgroundChoice: 'queue',
        queueSeparately: choice === 'queueSeparately',
      });
    },
    [askSideQuestionAndClear, handleSubmit, sessionKey],
  );

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // A failed chip's retry: sends what the composer holds now, the way the
  // failed send was made (steered, queued, ...). Through the ref, so the
  // chips keep one callback while the composer's contents change.
  const retryAttachmentUpload = useCallback(() => {
    void handleSubmitRef.current?.(createFakeSubmitEvent(), undefined, failedUploadSubmitOptionsRef.current);
  }, []);

  // The server owns sending. While cards are showing, re-read the drafts
  // now and then so a message the server has sent drops off its card.
  const hasQueuedDrafts = queuedDrafts.length > 0;
  useEffect(() => {
    if (!sessionKey || !hasQueuedDrafts) {
      return;
    }
    const timer = setInterval(() => void hydrateChatDrafts(), 5_000);
    return () => clearInterval(timer);
  }, [hasQueuedDrafts, sessionKey]);

  // A hidden tab's timers are slowed or stopped, so a tab shown again
  // re-reads at once: messages queued on another device appear, and ones the
  // server sent meanwhile drop off, without waiting for the next re-read.
  useEffect(() => {
    if (!sessionKey) {
      return;
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void hydrateChatDrafts();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [sessionKey]);

  // Editing takes the message out of the queue and back into the composer,
  // after anything already typed there.
  const editQueuedDraft = useCallback((id: string) => {
    const draft = queuedDrafts.find((queued) => queued.id === id);
    if (!draft || !sessionKey) {
      return;
    }
    removeQueuedMessage(sessionKey, id);
    queuedFilesRef.current.delete(id);
    const typed = inputValueRef.current;
    const next = typed.trim() ? `${typed}\n\n${draft.content}` : draft.content;
    setInput(next);
    inputValueRef.current = next;
    // Queued again on its own only when it is all the composer holds. Set
    // after setInput, which forgets it when the text is empty (an
    // attachments-only message).
    if (draft.separate && !typed.trim() && attachedFiles.length === 0) {
      setSeparateRequeueSessionKey(sessionKey);
    }
    setAttachedFiles((previous) => [...previous, ...draft.attachments]);
    textareaRef.current?.focus();
  }, [attachedFiles.length, queuedDrafts, sessionKey, setInput]);

  const deleteQueuedDraft = useCallback((id: string) => {
    if (!sessionKey) {
      return;
    }
    removeQueuedMessage(sessionKey, id);
    queuedFilesRef.current.delete(id);
  }, [sessionKey]);

  // For the combined card, whose queued follow-ups go as one message: edit
  // and delete act on all of them. Editing puts them back into the composer
  // in order, after anything already typed there.
  const editAllQueuedDrafts = useCallback(() => {
    if (!sessionKey || queuedDrafts.length === 0) {
      return;
    }
    for (const draft of queuedDrafts) {
      removeQueuedMessage(sessionKey, draft.id);
      queuedFilesRef.current.delete(draft.id);
    }
    const typed = inputValueRef.current;
    const next = [typed, ...queuedDrafts.map((draft) => draft.content)]
      .filter((part) => part.trim())
      .join('\n\n');
    setInput(next);
    inputValueRef.current = next;
    // The composer holds one message, so the queue's boundaries cannot survive
    // the edit. When every message pulled back had been queued separately
    // (and nothing else was in the composer), Enter queues the edited text
    // separately again; otherwise it merges, as an ordinary message does.
    // Set after setInput, which forgets it when the text is empty.
    if (queuedDrafts.every((draft) => draft.separate) && !typed.trim() && attachedFiles.length === 0) {
      setSeparateRequeueSessionKey(sessionKey);
    }
    setAttachedFiles((previous) => [...previous, ...queuedDrafts.flatMap((draft) => draft.attachments)]);
    textareaRef.current?.focus();
  }, [attachedFiles.length, queuedDrafts, sessionKey, setInput]);

  const deleteAllQueuedDrafts = useCallback(() => {
    if (!sessionKey) {
      return;
    }
    for (const draft of queuedDrafts) {
      removeQueuedMessage(sessionKey, draft.id);
      queuedFilesRef.current.delete(draft.id);
    }
  }, [queuedDrafts, sessionKey]);

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const next = base ? `${base} ${text}` : text;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
  }, [setInput]);

  // A preset picked from the composer's menu goes where the caret was, replacing
  // any selection, as typing would; it is never sent. The textarea keeps its
  // selection while the menu has focus. When the box is not on screen, or holds
  // a value it has not rendered yet, the text goes at the end instead.
  const insertTextAtCaret = useCallback((text: string) => {
    const current = inputValueRef.current;
    const textarea = textareaRef.current;
    const inSync = textarea !== null && textarea.value === current;
    const start = inSync ? textarea.selectionStart : current.length;
    const end = inSync ? Math.max(start, textarea.selectionEnd) : current.length;
    const next = `${current.slice(0, start)}${text}${current.slice(end)}`;
    const caret = start + text.length;
    setInput(next);
    inputValueRef.current = next;
    setCursorPosition(caret);
    // After React has rendered the new value, or the caret would land in the old one.
    window.requestAnimationFrame(() => {
      const box = textareaRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  }, [setCursorPosition, setInput]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope) {
      return;
    }

    const restoreDraft = () => {
      const savedInput = readDraftText(draftScope);
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
    };

    restoreDraft();
    return subscribeToChatDrafts(restoreDraft);
  }, [draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) {
      return;
    }
    writeDraftText(draftScope, inputState.value);
  }, [inputState, draftScope]);

  // Show the open session's queue, and follow it as it changes: a message
  // queued here or on another device, or one the server has just sent.
  useEffect(() => {
    if (!sessionKey) {
      setQueuedDrafts([]);
      return;
    }
    const sync = () => {
      const next = restoreQueuedDrafts(sessionKey, queuedFilesRef.current);
      setQueuedDrafts((previous) => (sameQueuedDrafts(previous, next) ? previous : next));
    };
    sync();
    return subscribeToChatDrafts(sync);
  }, [sessionKey]);

  useEffect(() => {
    if (!textareaRef.current) {
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Option/Alt+Enter asks a side question in every state (loading,
        // background, idle) and even with the command menu or file-mention
        // dropdown open, so this has to run ahead of
        // `handleCommandMenuKeyDown`/`handleFileMentionsKeyDown` below: both
        // consume a plain Enter to select their highlighted entry and never
        // check altKey, so they would otherwise run the highlighted command
        // or mention instead of asking the side question.
        if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          // An agent that cannot answer side questions has no side-question
          // row in the send menu, and the shortcut follows it: nothing is
          // sent and nothing is written into the transcript, which an error
          // row about a keypress the agent never saw would otherwise be.
          if (supportsSideQuestions) {
            askSideQuestionAndClear(sessionKey, inputValueRef.current);
          }
          return;
        }
      }

      if (handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      if (handleHistoryKeyDown(event)) {
        return;
      }

      if (event.key === 'Tab' && !showFileDropdown && !showCommandMenu) {
        event.preventDefault();
        cyclePermissionMode();
        return;
      }

      if (event.key === 'Enter') {
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          handleSubmit(event);
        } else if (
          !event.shiftKey
          && !event.ctrlKey
          && !event.metaKey
          && !sendByCtrlEnter
          // Submitting on plain Enter strands the newline on a soft keyboard:
          // the return key is the only Enter, and no Shift exists to combine
          // with it. The send button still submits.
          && !isSoftKeyboardEnvironment()
        ) {
          event.preventDefault();
          handleSubmit(event);
        }
      }
    },
    [
      askSideQuestionAndClear,
      cyclePermissionMode,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSubmit,
      sendByCtrlEnter,
      sessionKey,
      showCommandMenu,
      showFileDropdown,
      supportsSideQuestions,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
    });
  }, [canAbortSession, currentSessionId, selectedSession?.id, sendMessage]);

  // Ends the work a session still has going after its turn: its agents,
  // commands and watchers. Its own frame, so a Stop that arrives just as a
  // turn ends never takes that work down.
  const handleStopBackgroundWork = useCallback(() => {
    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (targetSessionId) {
      sendMessage({ type: 'chat.stop-background', sessionId: targetSessionId });
    }
  }, [currentSessionId, selectedSession?.id, sendMessage]);

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(suggestion.entry);
    },
    [provider],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests],
  );

  const [isInputFocused, setIsInputFocused] = useState(false);

  const handleInputFocusChange = useCallback(
    (focused: boolean) => {
      setIsInputFocused(focused);
    },
    [],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditingAnchorId(message.transcriptAnchorId);
    // A new edit of the same message starts without the earlier held-back Enter.
    setEditStopConfirmAnchorId(null);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    // The stored draft is cleared here as well as through `setInput`: a
    // cancel made on the way out of the session (quoting into a new one)
    // is followed by a scope change before the state write is persisted, and
    // the edited text would otherwise be waiting as a draft on return.
    if (draftScopeRef.current) {
      writeDraftText(draftScopeRef.current, '');
    }
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  return {
    input,
    setInput,
    submitDraftAction,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles: filteredFiles as MentionableFile[],
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    pastedTexts,
    setPastedTexts,
    updatePastedText,
    removePastedText,
    attachmentRejections,
    dismissAttachmentRejections,
    attachmentUploads,
    retryAttachmentUpload,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker: open,
    handleSubmit,
    handleSendMenuChoice,
    backgroundSendStopReason,
    sendLosesUnreadResults,
    editStopConfirmRequested,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    editAllQueuedDrafts,
    deleteAllQueuedDrafts,
    requeuesSeparately,
    pendingSteers: visiblePendingSteers,
    handleSteerOutcome,
    handleRunEndedWithSteers,
    takeBackSteer,
    handleVoiceTranscript,
    insertTextAtCaret,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleAbortSession,
    handleStopBackgroundWork,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
  };
}
