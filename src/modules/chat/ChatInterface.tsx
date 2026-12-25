import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon } from 'lucide-react';

import { useTasksSettings } from '@/modules/task-master';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { api } from '@/shared/api';
import { confirmDialog } from '@/shared/ui';
import { readDraftText, writeDraftText } from '@/shared/chatDrafts';
import type {
  ChatMessage,
  ChatScheduleDraft,
  LLMProvider,
  Project,
  ProjectSession,
  QuoteReference,
  SessionEstablishedContext,
  SessionNavigationOptions,
} from '@/shared/types';
import { appendQuoteToDraft, buildQuoteBlock, setPendingQuoteJump } from '@/modules/chat/utils/quoteReply';
import { useChatFontFamily } from '@/modules/chat/hooks/useChatFontFamily';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import ChatScheduleDialog from '@/modules/chat/schedules/ChatScheduleDialog';
import type { ChatScheduleView } from '@/modules/chat/schedules/ChatScheduleDialog';
import ChatScheduleNotice from '@/modules/chat/schedules/ChatScheduleNotice';
import { useChatSchedules } from '@/modules/chat/schedules/useChatSchedules';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useEscapeToAbortSession } from '@/modules/chat/hooks/useEscapeToAbortSession';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useIdleSessionIdSet } from '@/shared/context/IdleSessionsContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import { isPhoneSizedScreen } from '@/shared/hooks/useDeviceSettings';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** The session id the route names, when it names one; see `routeSessionId` on the composer. */
  routeSessionId?: string | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project, as the sidebar's New Session does. */
  onStartNewSession?: (project: Project) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  /** Queued follow-ups are sent together as one message (the default) rather than one turn each. */
  combineQueuedMessages?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  routeSessionId = null,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onStartNewSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  combineQueuedMessages = true,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe, isConnected } = useWebSocket();
  useChatFontFamily();
  const { t } = useTranslation('chat');
  const processingSessions = useProcessingSessions();
  const idleSessionIds = useIdleSessionIdSet();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const sessionStore = useSessionStore();
  // Streamed text and its pending flush, keyed by session id: several
  // sessions can be streaming at once and each writes its own transcript row.
  const streamTimersRef = useRef(new Map<string, number>());
  const accumulatedStreamsRef = useRef(new Map<string, string>());
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  // Cancels the pending writes only. The text stays, because a session left
  // mid-stream goes on streaming: its next delta, or its end, writes all of it.
  const resetStreamingState = useCallback(() => {
    for (const pendingFlush of streamTimersRef.current.values()) {
      clearTimeout(pendingFlush);
    }
    streamTimersRef.current.clear();
  }, []);

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    revealMessage,
    revealQuoteSource,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    olderSpacerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    requestLatestMessages,
  } = useChatSessionState({
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  const {
    provider,
    setProvider,
    providerModels,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    seedSessionSelection,
    savesPickOnSession,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
    supportsSideQuestions,
    supportsSteering,
    supportsSteerCancel,
    supportsContextClearing,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    newSessionTrigger,
    currentSessionId,
  });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    seedSessionSelection({
      provider: context.provider,
      sessionId,
      selection: context.selection,
      projectPath: context.project.fullPath,
      newSessionTrigger: context.newSessionTrigger,
    });
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [seedSessionSelection, setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  /**
   * Clears the open session's context: the conversation stays on screen, with
   * a divider where the clear happened, and the next message starts fresh.
   */
  const handleClearContext = useCallback(async () => {
    const sessionId = selectedSession?.id || currentSessionId;
    if (routeSessionId && routeSessionId !== sessionId) return;
    if (!supportsContextClearing) {
      addMessage({ type: 'assistant', content: t('misc.clearContextUnsupported'), timestamp: Date.now() });
      return;
    }
    // A chat that has not sent its first message has no context yet.
    if (!sessionId) {
      addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
      return;
    }

    try {
      const response = await api.clearSessionContext(sessionId);
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      if (!payload?.data?.cleared) {
        addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
        return;
      }
      // The counter described the context that was just left behind.
      setTokenBudget(null);
      // Brings in the divider the server now ends the history with.
      await requestLatestMessages(sessionId, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.clearContextFailed', { message }), timestamp: Date.now() });
    }
  }, [addMessage, currentSessionId, requestLatestMessages, routeSessionId, selectedSession?.id, setTokenBudget, supportsContextClearing, t]);

  // The button asks first, in the app's themed dialog: unlike a typed
  // `/clear`, a click can be a slip. Queued messages are left alone: they are
  // what the user wants sent next, and go into the fresh context.
  const handleClearContextClick = useCallback(async () => {
    const confirmed = await confirmDialog(t('misc.clearContextConfirm'), {
      confirmLabel: t('misc.clearContext'),
    });
    if (confirmed) {
      await handleClearContext();
    }
  }, [handleClearContext, t]);

  const {
    input,
    setInput,
    submitDraftAction,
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
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    pastedTexts,
    updatePastedText,
    removePastedText,
    setAttachedFiles,
    attachmentRejections,
    dismissAttachmentRejections,
    attachmentUploads,
    retryAttachmentUpload,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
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
    pendingSteers,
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
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    newSessionTrigger,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    idleSessionIds,
    canAbortSession,
    tokenBudget,
    sendMessage,
    isConnected,
    sendByCtrlEnter,
    supportsSteering,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    onClearContext: handleClearContext,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
    supportsSideQuestions,
    routeSessionId,
  });

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden) for what the live replay cannot bring back: a run
  // that finished while the socket was down is served over REST only. The
  // re-subscribe is not sent here: useChatSessionState subscribes the open
  // session whenever the provider hands out a new open socket, which happens
  // on this same reconnect, so the `chat_subscribed` ack (activity indicator,
  // pending approvals) and the replay of missed live events arrive alongside
  // this fetch instead of after it, and the replay is not sent twice.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    await requestLatestMessages(selectedSession.id, isActive);
  }, [isActive, requestLatestMessages, selectedProject, selectedSession]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimersRef,
    accumulatedStreamsRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
    onSteerOutcome: handleSteerOutcome,
    onRunEndedWithSteers: handleRunEndedWithSteers,
  });

  // Lets other modules (through the command palette ops) hand text to the
  // composer: append it after a separating space, then focus the textarea with
  // the caret at the end once React has rendered the new value.
  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  usePaletteOpsRegister({ insertComposerText });

  // Puts the caret under a quote that was just handed to the composer. The
  // quote may not be in the textarea yet — one taken to a new session arrives
  // with that session's draft, a few renders later — so this waits for it,
  // and gives up rather than focus a composer that never received it.
  const focusComposerAfterQuote = useCallback((quoteBlock: string) => {
    // Focused at once as well, while the tap that asked for the quote is still
    // being handled: a phone only raises its keyboard for a focus made then.
    textareaRef.current?.focus({ preventScroll: true });
    let framesLeft = 30;
    const focusWhenQuoted = () => {
      const textarea = textareaRef.current;
      if (textarea && textarea.value.includes(quoteBlock)) {
        textarea.focus();
        const caretPosition = textarea.value.length;
        textarea.setSelectionRange(caretPosition, caretPosition);
        textarea.scrollTop = textarea.scrollHeight;
        return;
      }
      framesLeft -= 1;
      if (framesLeft > 0) {
        window.requestAnimationFrame(focusWhenQuoted);
      }
    };
    window.requestAnimationFrame(focusWhenQuoted);
  }, [textareaRef]);

  /** Quotes text selected in a reply into this session's composer, ready to be answered. */
  const handleQuoteInReply = useCallback((selectedText: string) => {
    const quoteBlock = buildQuoteBlock(selectedText);
    setInput((previous) => appendQuoteToDraft(previous, quoteBlock));
    focusComposerAfterQuote(quoteBlock);
  }, [focusComposerAfterQuote, setInput]);

  const quoteSourceSessionId = selectedSession?.id || currentSessionId;
  const quoteSourceTitle = selectedSession?.summary || selectedSession?.title;
  /**
   * Opens a new session in this project with the selected text quoted in its
   * composer. The quote is written to the new chat's draft first, so it is
   * what the composer shows when it gets there, and it names this session so
   * the new one can lead back to the reply.
   */
  const handleQuoteInNewSession = useCallback((selectedText: string) => {
    if (!selectedProject || !onStartNewSession) return;
    const quoteBlock = buildQuoteBlock(selectedText, quoteSourceSessionId ? {
      sessionId: quoteSourceSessionId,
      title: quoteSourceTitle || t('quote.untitledSource'),
    } : undefined);
    // An edit of a sent message belongs to the session being left. Kept, it
    // would turn the new session's first send into an edit of a message that
    // session does not have, which the server refuses after the composer has
    // already let go of the text.
    if (editingAnchorId) {
      cancelEditMessage();
    }
    // A chat that has not been sent yet keeps its draft under its project.
    const newChatDraftScope = `project:${selectedProject.projectId}`;
    writeDraftText(newChatDraftScope, appendQuoteToDraft(readDraftText(newChatDraftScope), quoteBlock));
    onStartNewSession(selectedProject);
    focusComposerAfterQuote(quoteBlock);
  }, [
    cancelEditMessage,
    editingAnchorId,
    focusComposerAfterQuote,
    onStartNewSession,
    quoteSourceSessionId,
    quoteSourceTitle,
    selectedProject,
    t,
  ]);

  /**
   * Goes to the reply a quote in a sent message was taken from: a scroll when
   * it was said in this session, a switch to its own session — which scrolls
   * once it has loaded — when the quote names another one.
   */
  const handleOpenQuoteSource = useCallback((reference: QuoteReference, message: ChatMessage) => {
    if (reference.sessionId && reference.sessionId !== quoteSourceSessionId) {
      if (reference.quote) {
        setPendingQuoteJump(reference.sessionId, { quote: reference.quote, quotedAt: message.timestamp });
      }
      onNavigateToSession?.(reference.sessionId);
      return;
    }
    if (reference.quote) {
      revealQuoteSource(reference.quote, message.timestamp);
    }
  }, [onNavigateToSession, quoteSourceSessionId, revealQuoteSource]);

  useEscapeToAbortSession({
    canAbortSession,
    onAbortSession: handleAbortSession,
    composerRef: textareaRef,
  });

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json().catch(() => null);
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      // A provider can refuse a fork, as Codex does for a turn it never
      // finished. Nothing else changes on screen then, so the reason is said
      // in the transcript instead of only in the console.
      console.error('Error forking session:', error);
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.forkFailed', { message }), timestamp: Date.now() });
    }
  }, [addMessage, onNavigateToSession, selectedSession?.id, t]);

  const boundScheduleSessionId = selectedSession?.id || currentSessionId || null;
  const scheduledSessionId = routeSessionId && routeSessionId !== boundScheduleSessionId ? null : boundScheduleSessionId;
  const { scheduledMessages, schedule: scheduleMessage, cancel: cancelScheduledMessage } =
    useScheduledMessages(scheduledSessionId, subscribe);

  // ── Scheduled chats ──
  const chatSchedules = useChatSchedules(subscribe);
  const [scheduleView, setScheduleView] = useState<ChatScheduleView | null>(null);
  const isNewChat = !routeSessionId && !boundScheduleSessionId;
  const scheduleProjectPath = selectedProject ? selectedProject.fullPath || selectedProject.path || '' : '';
  // A schedule runs with what the composer is set to as it is written.
  const createScheduleDraft = useCallback((): ChatScheduleDraft | null => (scheduleProjectPath ? {
    name: '',
    content: '',
    customCommand: null,
    provider,
    projectPath: scheduleProjectPath,
    sessionId: null,
    options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    recurrence: null,
    startsAt: null,
  } : null), [currentProviderEffort, currentProviderModel, permissionMode, provider, scheduleProjectPath]);
  // Still to run in the open chat; in a new chat, those that start one in its project.
  const schedulesHere = chatSchedules.schedules.filter(({ sessionId, projectPath, nextRunAt, paused }) => (
    nextRunAt && !paused && (isNewChat ? !sessionId && projectPath === scheduleProjectPath : sessionId === scheduledSessionId)
  ));
  const describeScheduleSettings = ({ provider: scheduleProvider, options }: Pick<ChatScheduleDraft, 'provider' | 'options'>) => [
    t(`messageTypes.${scheduleProvider}`, { defaultValue: 'Antigravity' }),
    options.model && options.model !== 'default' ? options.model : null,
    options.effort && options.effort !== 'default' ? options.effort : null,
    options.permissionMode ? t(`codex.modes.${options.permissionMode}`, { defaultValue: options.permissionMode }) : null,
  ].filter(Boolean).join(' · ');

  /**
   * Hands the composer's current text to the server to send later, and clears
   * the box as a send would — the message has left the composer either way. In
   * a new chat the server starts the chat then: there is none to send to yet.
   */
  const saveSchedule = chatSchedules.save;
  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    if (routeSessionId && routeSessionId !== scheduledSessionId) return;
    // A scheduled message is text only (attached files are not scheduled with
    // it, and the server stores and shows just its content), so the composer
    // hands over its pasted cards inline, ahead of the typed text. A custom
    // command is handed over as typed and named, for the server to expand
    // when it sends it.
    await submitDraftAction(async (content, { customCommand }) => {
      if (scheduledSessionId) {
        return Boolean(await scheduleMessage({
          content,
          scheduledFor,
          options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
          customCommand,
        }));
      }
      const draft = createScheduleDraft();
      if (!draft) return false;
      try {
        await saveSchedule({ ...draft, content, customCommand, startsAt: scheduledFor.toISOString() }, null);
        return true;
      } catch (error) {
        addMessage({
          type: 'error',
          content: t('chatSchedules.form.failed', { reason: error instanceof Error ? error.message : String(error) }),
          timestamp: new Date(),
        });
        return false;
      }
    });
  }, [addMessage, createScheduleDraft, currentProviderEffort, currentProviderModel, permissionMode, routeSessionId, saveSchedule, scheduledSessionId, scheduleMessage, submitDraftAction, t]);

  // Settles the message taken from the composer for the editor: true clears it there.
  const settleScheduledDraftRef = useRef<((isSaved: boolean) => void) | null>(null);
  const changeScheduleView = useCallback((view: ChatScheduleView | null) => {
    if (view?.kind !== 'edit') {
      settleScheduledDraftRef.current?.(false);
      settleScheduledDraftRef.current = null;
    }
    setScheduleView(view);
  }, []);
  /** Opens the schedule editor with the composer's message, which stays in the composer until it is saved. */
  const handleScheduleRepeat = useCallback(() => {
    const draft = createScheduleDraft();
    if (!draft) return;
    const open = (content: string, customCommand: string | null, onSaved?: () => void) => setScheduleView({
      kind: 'edit',
      id: null,
      draft: { ...draft, content, customCommand, recurrence: { kind: 'week', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } },
      onSaved,
    });
    open('', null);
    void submitDraftAction((content, { customCommand }) => new Promise<boolean>((resolve) => {
      settleScheduledDraftRef.current = resolve;
      open(content, customCommand, () => resolve(true));
    }));
  }, [createScheduleDraft, submitDraftAction]);

  // A plan whose request is gone is answered with a new message. Leaving plan
  // mode first takes a render, so the message is sent once the mode reads right.
  const latestPlanToolId = useMemo(() => {
    for (let index = chatMessages.length - 1; index >= 0; index -= 1) {
      const message = chatMessages[index];
      if (message.toolName === 'ExitPlanMode' || message.toolName === 'exit_plan_mode') {
        return message.toolId ?? null;
      }
    }
    return null;
  }, [chatMessages]);
  const pendingPlanFollowUpRef = useRef<string | null>(null);
  const submitPlanFollowUp = useCallback((text: string) => {
    void handleSubmit(
      { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>,
      { content: text, attachments: [] },
    );
  }, [handleSubmit]);
  const sendPlanFollowUp = useCallback((text: string, leavePlanMode: boolean) => {
    if (leavePlanMode && permissionMode === 'plan') {
      pendingPlanFollowUpRef.current = text;
      selectPermissionMode('default');
      return;
    }
    submitPlanFollowUp(text);
  }, [permissionMode, selectPermissionMode, submitPlanFollowUp]);
  useEffect(() => {
    const text = pendingPlanFollowUpRef.current;
    if (!text || permissionMode === 'plan') return;
    pendingPlanFollowUpRef.current = null;
    submitPlanFollowUp(text);
  }, [permissionMode, submitPlanFollowUp]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
    latestPlanToolId,
    isSessionBusy: isProcessing,
    sendPlanFollowUp,
  }), [pendingPermissionRequests, handlePermissionDecision, latestPlanToolId, isProcessing, sendPlanFollowUp]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  // Lets a workflow card fetch its agents' timelines for this session.
  const transcriptSessionValue = useMemo(() => ({ sessionId: currentSessionId }), [currentSessionId]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  // The empty state picks for any provider, the composer for its own. Either
  // pick also replaces the model a new chat takes from its project.
  const pickProviderModel = useCallback((targetProvider: LLMProvider, model: string) => {
    selectProviderModel(targetProvider, model)
      .catch((error) => console.error('Error changing the model:', error));
  }, [selectProviderModel]);
  const handleSelectComposerModel = useCallback((model: string) => {
    pickProviderModel(provider, model);
  }, [pickProviderModel, provider]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [provider, selectProviderEffort]);

  // The composer floats over the bottom of the transcript (as in Claude Code),
  // so the transcript and its scrollbar run the full height of the column.
  // Two measurements keep that layout honest: the composer's height becomes
  // the transcript's bottom padding (the last message is never hidden), and
  // the transcript's scrollbar width keeps the composer off the scrollbar.
  //
  // Each variable is written on the elements that read it, not on the column:
  // custom properties inherit, so one written on the column made the browser
  // recompute the style of every element in the transcript whenever the
  // composer changed height (a new line typed, the activity tab appearing,
  // a queued card), and the transcript can hold thousands of them. index.css
  // registers both as non-inherited, so the transcript's own rows are not
  // touched either.
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const topFadeRef = useRef<HTMLDivElement | null>(null);
  const hasSelectedProject = Boolean(selectedProject);
  useEffect(() => {
    const dock = composerDockRef.current;
    const pane = scrollContainerRef.current;
    const topFade = topFadeRef.current;
    if (!dock || !pane || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const measure = () => {
      pane.style.setProperty('--composer-dock-height', `${dock.offsetHeight}px`);
      const scrollbarWidth = `${pane.offsetWidth - pane.clientWidth}px`;
      dock.style.setProperty('--chat-scrollbar-width', scrollbarWidth);
      topFade?.style.setProperty('--chat-scrollbar-width', scrollbarWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [hasSelectedProject, scrollContainerRef]);

  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  const selectedProviderLabel =
    provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
            ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
            : provider === 'antigravity'
              ? t('messageTypes.antigravity', { defaultValue: 'Antigravity' })
              : t('messageTypes.claude');

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <div data-composer-docked="" className="relative flex h-full min-h-0 flex-col">
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <TranscriptSessionContext.Provider value={transcriptSessionValue}>
            <ChatMessagesPane
              scrollContainerRef={scrollContainerRef}
              olderSpacerRef={olderSpacerRef}
              // Not redundant with the `scroll` listener. A first page is 20 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleScroll}
              onTouchMove={handleScroll}
              isLoadingSessionMessages={isLoadingSessionMessages}
              isProcessing={isProcessing}
              hasActivityIndicator={hasActivityIndicator}
              chatMessages={chatMessages}
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              setProvider={setProvider}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={pickProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              tasksEnabled={tasksEnabled}
              isTaskMasterInstalled={isTaskMasterInstalled}
              onShowAllTasks={onShowAllTasks}
              setInput={setInput}
              onSchedule={handleScheduleRepeat}
              isLoadingMoreMessages={isLoadingMoreMessages}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              sessionMessagesCount={chatMessages.length}
              visibleMessageCount={visibleMessageCount}
              visibleMessages={visibleMessages}
              loadEarlierMessages={loadEarlierMessages}
              revealMessage={revealMessage}
              backgroundTasks={sessionActivity?.tasks}
              sendMessage={sendMessage}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={handleGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
              onForkFromMessage={supportsSessionForking ? handleForkFromMessage : undefined}
              onQuoteInReply={handleQuoteInReply}
              onQuoteInNewSession={onStartNewSession ? handleQuoteInNewSession : undefined}
              onOpenQuoteSource={handleOpenQuoteSource}
            />
          </TranscriptSessionContext.Provider>
        </MarkdownWorkspaceContext.Provider>

        {/* Soft fade where messages scroll under the header. */}
        <div ref={topFadeRef} aria-hidden="true" className="chat-top-fade pointer-events-none absolute left-0 top-0 z-10 h-6" />

        <div ref={composerDockRef} className="chat-composer-dock absolute bottom-0 left-0 z-10">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="motion-chip pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          <ChatComposer
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          activity={sessionActivity}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          onStopBackgroundWork={handleStopBackgroundWork}
          canAbortSession={canAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          provider={provider}
          providerLabel={selectedProviderLabel}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          onClearContext={supportsContextClearing && (currentSessionId || selectedSession?.id) ? handleClearContextClick : undefined}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onScheduleMessage={handleScheduleMessage}
          onCancelScheduledMessage={cancelScheduledMessage}
          scheduleCount={chatSchedules.schedules.length}
          scheduleNotice={schedulesHere.length > 0
            ? <ChatScheduleNotice schedules={schedulesHere} onManage={() => changeScheduleView({ kind: 'list' })} />
            : null}
          isNewChat={isNewChat}
          onScheduleRepeat={handleScheduleRepeat}
          onShowSchedules={() => changeScheduleView({ kind: 'list' })}
          slashCommandsCount={slashCommandsCount}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          backgroundSendStopReason={backgroundSendStopReason}
          sendLosesUnreadResults={sendLosesUnreadResults}
          editStopConfirmRequested={editStopConfirmRequested}
          queuedDrafts={queuedDrafts}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          combineQueuedMessages={combineQueuedMessages}
          onEditAllQueuedDrafts={editAllQueuedDrafts}
          onDeleteAllQueuedDrafts={deleteAllQueuedDrafts}
          requeuesSeparately={requeuesSeparately}
          onSendMenuChoice={handleSendMenuChoice}
          supportsSteering={supportsSteering}
          pendingSteers={pendingSteers}
          onTakeBackSteer={supportsSteerCancel ? takeBackSteer : undefined}
          attachedFiles={attachedFiles}
          pastedTexts={pastedTexts}
          onChangePastedText={updatePastedText}
          onRemovePastedText={removePastedText}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          attachmentUploads={attachmentUploads}
          onRetryAttachmentUpload={retryAttachmentUpload}
          attachmentRejections={attachmentRejections}
          onDismissAttachmentRejections={dismissAttachmentRejections}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onVoiceTranscript={handleVoiceTranscript}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          // The full hint does not fit a phone's one-line prompt box.
          placeholder={isPhoneSizedScreen()
            ? t('input.placeholderShort', { provider: selectedProviderLabel })
            : t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          projectId={selectedProject.projectId}
          onInsertText={insertTextAtCaret}
          exportControl={(
            <ChatExportMenu
              messages={chatMessages}
              sessionTitle={selectedSession?.summary || selectedSession?.title}
              provider={provider}
              selectedProject={selectedProject}
              createDiff={createDiff}
              onLoadFullTranscript={loadFullTranscript}
            />
          )}
          supportsSideQuestions={supportsSideQuestions}
        />
        </div>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        savesPickOnSession={savesPickOnSession}
        onSelectProviderModel={selectProviderModel}
      />
      <ChatScheduleDialog
        view={scheduleView}
        onChangeView={changeScheduleView}
        createDraft={createScheduleDraft}
        actions={chatSchedules}
        currentSessionId={scheduledSessionId}
        hasAttachments={attachedFiles.length > 0}
        describeSettings={describeScheduleSettings}
        onOpenChat={(sessionId) => {
          changeScheduleView(null);
          onNavigateToSession?.(sessionId);
        }}
      />
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
