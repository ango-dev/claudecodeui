import { useTranslation } from 'react-i18next';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type { BackgroundTaskSummary,
  ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition,
  QuoteReference } from '@/shared/types';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { countInitiallyMountedTailRows } from '@/modules/chat/utils/initialTailRows';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import { useScrollAnchorFallback, usesScrollAnchorFallback } from '@/modules/chat/hooks/useScrollAnchorFallback';
import { useFollowLiveOutput } from '@/modules/chat/hooks/useFollowLiveOutput';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import QuoteSelectionMenu from '@/modules/chat/transcript/QuoteSelectionMenu';

/**
 * Up to this many rows, Safari renders every row on first commit instead of
 * starting older ones as estimated placeholders: an estimate that turns out
 * wrong moves the transcript there (see useScrollAnchorFallback), while a row
 * that was rendered once collapses to its measured height and moves nothing.
 */
const MAX_ROWS_RENDERED_BEFORE_MEASURING = 300;
/**
 * A live turn adds a row or two per update (the prompt, then the reply or a
 * tool row). More rows than this arriving at once is history being loaded,
 * which must appear in place without animating.
 */
const MAX_ROWS_ENTERING_TOGETHER = 2;
/**
 * How long after it arrived a remounted row still picks its enter animation
 * back up; a little under the animation's own length (`--motion-base`).
 */
const ROW_ENTER_WINDOW_MS = 200;
/** Length of the fade when another conversation's transcript appears. */
const TRANSCRIPT_FADE_MS = 180;
/** How long a session's history may take to load before the loading line shows. */
const LOADING_INDICATOR_DELAY_MS = 200;

type ChatMessagesPaneProps = {
  scrollContainerRef: RefObject<HTMLDivElement>;
  /** Blank space above the oldest loaded message on Safari; useChatSessionState sizes it. */
  olderSpacerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  /** Opens the schedule editor; offered on the new-chat screen. */
  onSchedule?: () => void;
  isLoadingMoreMessages: boolean;
  hasMoreMessages: boolean;
  totalMessages: number;
  sessionMessagesCount: number;
  visibleMessageCount: number;
  visibleMessages: ChatMessage[];
  loadEarlierMessages: () => void;
  revealMessage: (message: ChatMessage) => void;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  /** The chat websocket's send, which the background-tasks strip stops a task over. */
  sendMessage: (message: unknown) => void;
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Puts text selected in a reply into the composer as a quote. */
  onQuoteInReply: (selectedText: string) => void;
  /** Starts a new session with the selected text quoted in its composer; absent when one cannot be started from here. */
  onQuoteInNewSession?: (selectedText: string) => void;
  /** Goes to the reply a quote in a sent message was taken from. */
  onOpenQuoteSource: (reference: QuoteReference, message: ChatMessage) => void;
};

/**
 * More replies than this changing key in one commit is a transcript being
 * reloaded, not replies being finalized; each then keeps its own key.
 */
const MAX_REPLIES_REKEYED_TOGETHER = 40;

/** What the last commit drew, for a reply to take over the key of the row it replaces. */
type KeyedCommit = {
  sessionKey: string | null;
  /** Every key a row was drawn under. */
  keys: Set<string>;
  /** The replies drawn, by the key each was drawn under. */
  replies: Map<string, ChatMessage>;
  /** A row's own key to the key it is drawn under instead. */
  inheritedKeys: Map<string, string>;
};

/** Holds the last commit's keys for one pane; see `keyedHistory` in ChatMessagesPane. */
function createKeyedHistory(sessionKey: string | null) {
  let lastCommit: KeyedCommit = { sessionKey, keys: new Set(), replies: new Map(), inheritedKeys: new Map() };
  return {
    read: () => lastCommit,
    record: (commit: KeyedCommit) => {
      lastCommit = commit;
    },
  };
}

/** An assistant reply in prose: the row whose text streams, settles and is saved under changing keys. */
const isReplyRow = (message: ChatMessage): boolean =>
  message.type === 'assistant'
  && !message.isToolUse
  && !message.isThinking
  && !message.sideQuestion
  && typeof message.content === 'string'
  && message.content.trim().length > 0;

/**
 * True when `next` is `previous` at a later moment of its life: the same text,
 * or, for a reply that was still streaming, text one of them begins the other
 * with (the stream grew, or its final row dropped a trailing tag).
 */
const isSameReply = (previous: ChatMessage, next: ChatMessage): boolean => {
  const before = String(previous.content).trim();
  const after = String(next.content).trim();
  if (before === after) return true;
  return Boolean(previous.isStreaming) && (after.startsWith(before) || before.startsWith(after));
};

/**
 * Keys for the rows inside a collapsed tool group. They only have to be unique
 * among that group's own rows (ToolGroupContainer disambiguates repeats), so
 * they do not depend on the pane's per-render key map — and being a module
 * function, the prop keeps its identity, which is what lets
 * memo(ToolGroupContainer) skip a group on a stream tick that did not touch it.
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * load-all-history overlay.
 */
function ChatMessagesPane({
  scrollContainerRef,
  olderSpacerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  onSchedule,
  isLoadingMoreMessages,
  hasMoreMessages,
  totalMessages,
  sessionMessagesCount,
  visibleMessageCount,
  visibleMessages,
  loadEarlierMessages,
  revealMessage,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onQuoteInReply,
  onQuoteInNewSession,
  onOpenQuoteSource,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  const transcriptContentRef = useRef<HTMLDivElement>(null);
  useScrollAnchorFallback(scrollContainerRef, transcriptContentRef);
  useFollowLiveOutput(scrollContainerRef, transcriptContentRef, isProcessing);
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(visibleMessages, Boolean(showThinking)),
    [visibleMessages, showThinking],
  );

  // The row count before the latest change, to tell a page of older rows
  // arriving from a mass arrival (renderEveryRowFirst below).
  const [rowCounts, setRowCounts] = useState({ current: 0, previous: 0 });
  if (rowCounts.current !== groupedVisibleMessages.length) {
    setRowCounts({ current: groupedVisibleMessages.length, previous: rowCounts.current });
  }

  // Which rows are new arrivals in the conversation being read, and so enter
  // with a short settle (LazyMessageRow's getArrivalElapsedMs): only the one
  // or two rows a turn appends to a transcript that was already on screen. A
  // row asks as it mounts, and is answered against what the previous commit
  // showed (that ref is written after every row of a commit has mounted), so
  // history, older pages and the commit that changes session, replacing the
  // whole list, animate nothing.
  //
  // A row is often remounted moments after it arrives, under a new key: the
  // prompt when the server echoes it, the reply when its stream is finalized.
  // The arrival time is remembered per position, so the replacement carries
  // on from where the animation had got to instead of cutting it short, and a
  // remount after it has finished does not enter again.
  const transcriptSessionKey = selectedSession?.id ?? currentSessionId ?? null;
  const transcriptRowCount = groupedVisibleMessages.length;
  const lastCommitRef = useRef({ sessionKey: transcriptSessionKey, rowCount: transcriptRowCount });
  const arrivalsRef = useRef({ sessionKey: transcriptSessionKey, startedAt: new Map<number, number>() });
  useEffect(() => {
    lastCommitRef.current = { sessionKey: transcriptSessionKey, rowCount: transcriptRowCount };
  }, [transcriptSessionKey, transcriptRowCount]);
  const isLoadingHistory = isLoadingSessionMessages || isLoadingMoreMessages || isLoadingAllMessages;
  const getArrivalElapsedMs = useCallback((rowIndex: number): number | null => {
    const lastCommit = lastCommitRef.current;
    // A new conversation gets its id while its first rows are on screen.
    const isSameSession = lastCommit.sessionKey === transcriptSessionKey || lastCommit.sessionKey === null;
    if (!isSameSession || isLoadingHistory) {
      arrivalsRef.current = { sessionKey: transcriptSessionKey, startedAt: new Map() };
      return null;
    }
    const arrivals = arrivalsRef.current.startedAt;
    const now = performance.now();
    const appendedRowCount = transcriptRowCount - lastCommit.rowCount;
    const hasJustArrived = appendedRowCount > 0
      && appendedRowCount <= MAX_ROWS_ENTERING_TOGETHER
      && rowIndex >= lastCommit.rowCount
      // An empty transcript filling up is history unless a turn is running.
      && (lastCommit.rowCount > 0 || isProcessing);
    if (hasJustArrived) {
      arrivals.set(rowIndex, now);
      return 0;
    }
    const startedAt = arrivals.get(rowIndex);
    if (startedAt === undefined) return null;
    const elapsedMs = now - startedAt;
    if (elapsedMs < ROW_ENTER_WINDOW_MS) return elapsedMs;
    arrivals.delete(rowIndex);
    return null;
  }, [isLoadingHistory, isProcessing, transcriptRowCount, transcriptSessionKey]);

  // Going to another conversation: its transcript fades in once its rows are
  // there, so the switch reads as a change of page rather than a jump cut.
  // Opacity only, on the scroll viewport (not the full-height list), run by the
  // compositor; nothing is laid out or scrolled differently. Not on the first
  // transcript shown after the page loads, and not for a conversation that is
  // just being started, whose rows enter on their own.
  const hasTranscriptRows = transcriptRowCount > 0;
  // The conversation whose transcript was last shown: `undefined` until the
  // first one is, which appears without a fade.
  const shownSessionKeyRef = useRef<string | null | undefined>(undefined);
  const transcriptFadeRef = useRef<Animation | null>(null);
  useEffect(() => {
    if (!hasTranscriptRows || shownSessionKeyRef.current === transcriptSessionKey) return;
    const isFirstTranscript = shownSessionKeyRef.current === undefined;
    shownSessionKeyRef.current = transcriptSessionKey;
    // Switching again before the last fade finished starts over from it.
    transcriptFadeRef.current?.cancel();
    transcriptFadeRef.current = null;
    const viewport = scrollContainerRef.current;
    // A turn's first rows are a conversation being started, not one being opened.
    const isBeingStarted = isProcessing || transcriptRowCount <= MAX_ROWS_ENTERING_TOGETHER;
    if (isFirstTranscript || isBeingStarted || !viewport || typeof viewport.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    transcriptFadeRef.current = viewport.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: TRANSCRIPT_FADE_MS, easing: 'ease-out' },
    );
  }, [transcriptSessionKey, hasTranscriptRows, transcriptRowCount, isProcessing, scrollContainerRef]);

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  //
  // A reply's own key does not last its lifetime, though: it is made of the
  // row's timestamp and opening words, and both change under it — while its
  // first words stream in, when the provider's final row takes the stream's
  // place, and again when the saved copy retires the live row. Each change
  // remounted the reply: its DOM rebuilt, a selection in it lost, and a reveal
  // in progress cut short. So a reply that appears under a new key exactly as
  // one with the same text disappears keeps that one's key (`inheritedKeys`),
  // for as long as the row is drawn.
  // What the last commit drew: written after each commit, read by the next
  // render. Kept outside React state because recording it must not render.
  const [keyedHistory] = useState(() => createKeyedHistory(transcriptSessionKey));
  const keyedMessages = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const lastCommit = keyedHistory.read();
    const isSameSession = lastCommit.sessionKey === transcriptSessionKey || lastCommit.sessionKey === null;
    const inheritedKeys = new Map<string, string>();
    const ownKeys = new Map<ChatMessage, string>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      ownKeys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item)) {
        item.messages.forEach(assign);
      } else {
        assign(item);
      }
    }

    // The keys the rows are drawn under: an inherited one where the row had
    // one in the last commit, its own otherwise.
    const drawnKeys = new Set<string>();
    for (const [message, ownKey] of ownKeys) {
      const inherited = isSameSession ? lastCommit.inheritedKeys.get(ownKey) : undefined;
      if (inherited !== undefined) inheritedKeys.set(ownKey, inherited);
      const key = inherited ?? ownKey;
      keys.set(message, key);
      drawnKeys.add(key);
    }

    const replies = new Map<string, ChatMessage>();
    const newReplies: ChatMessage[] = [];
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item) || !isReplyRow(item)) continue;
      const key = keys.get(item)!;
      replies.set(key, item);
      if (isSameSession && !lastCommit.keys.has(key)) newReplies.push(item);
    }
    if (newReplies.length > 0 && newReplies.length <= MAX_REPLIES_REKEYED_TOGETHER) {
      const gone = [...lastCommit.replies].filter(([key]) => !drawnKeys.has(key));
      for (const reply of newReplies) {
        const match = gone.findIndex(([, previous]) => isSameReply(previous, reply));
        if (match < 0) continue;
        const [previousKey] = gone.splice(match, 1)[0];
        const ownKey = ownKeys.get(reply)!;
        inheritedKeys.set(ownKey, previousKey);
        replies.delete(keys.get(reply)!);
        replies.set(previousKey, reply);
        drawnKeys.delete(keys.get(reply)!);
        drawnKeys.add(previousKey);
        keys.set(reply, previousKey);
      }
    }
    return { keys, commit: { sessionKey: transcriptSessionKey, keys: drawnKeys, replies, inheritedKeys } };
  }, [groupedVisibleMessages, transcriptSessionKey, keyedHistory]);
  const messageKeyMap = keyedMessages.keys;
  useEffect(() => {
    keyedHistory.record(keyedMessages.commit);
  }, [keyedMessages, keyedHistory]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  return (
    <div
      ref={scrollContainerRef}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain pt-3 sm:pt-4 ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
    >
      {chatMessages.length > 0 && (
        <div className="pointer-events-none sticky right-4 top-3 z-10 mb-2 flex items-start justify-between gap-2 sm:px-4">
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className="pointer-events-auto min-w-0 pl-4 sm:pl-0">
            <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          </div>
        </div>
      )}
      {/* Where older messages land mid-fling on Safari (useChatSessionState's olderSpacerRef). */}
      {usesScrollAnchorFallback() && <div ref={olderSpacerRef} aria-hidden="true" />}
      <div ref={transcriptContentRef} className="chat-content-width mx-auto w-full space-y-3 px-4 sm:space-y-4">
      {(isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 ? (
        // Fades in only after a moment: a session that loads quickly (most do,
        // on a local network) used to flash the spinner for a frame or two.
        <div
          className="motion-fade mt-8 text-center text-gray-500 dark:text-gray-400"
          style={{ animationDelay: `${LOADING_INDICATOR_DELAY_MS}ms` }}
        >
          <div className="flex items-center justify-center space-x-2">
            <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
            <p>{t('session.loading.sessionMessages')}</p>
          </div>
        </div>
      ) : chatMessages.length === 0 ? (
        <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          setProvider={setProvider}
          textareaRef={textareaRef}
          providerModels={providerModels}
          setProviderModel={setProviderModel}
          providerModelCatalog={providerModelCatalog}
          providerModelActions={providerModelActions}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
          onSchedule={onSchedule}
        />
      ) : (
        <>
          {/* Loading indicator for older messages (hide when load-all is active) */}
          {isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded && (
            <div className="py-3 text-center text-gray-500 dark:text-gray-400">
              <div className="flex items-center justify-center space-x-2">
                <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
                <p className="text-sm">{t('session.loading.olderMessages')}</p>
              </div>
            </div>
          )}

          {/* Indicator showing there are more messages to load (hide when all loaded) */}
          {hasMoreMessages && !isLoadingMoreMessages && !allMessagesLoaded && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {totalMessages > 0 && (
                <span>
                  {t('session.messages.showingOf', { shown: sessionMessagesCount, total: totalMessages })}{' '}
                  <span className="text-xs">{t('session.messages.scrollToLoad')}</span>
                </span>
              )}
            </div>
          )}

          <LoadAllMessagesOverlay
            showLoadAllOverlay={showLoadAllOverlay}
            isLoadingAllMessages={isLoadingAllMessages}
            loadAllJustFinished={loadAllJustFinished}
            totalMessages={totalMessages}
            onLoadAllMessages={loadAllMessages}
          />

          {/* Legacy message count indicator (for non-paginated view). Safari
              reveals hidden loaded messages itself as the reader nears them. */}
          {!hasMoreMessages && chatMessages.length > visibleMessageCount && !usesScrollAnchorFallback() && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {t('session.messages.showingLast', { count: visibleMessageCount, total: chatMessages.length })} |
              <button className="ml-1 text-blue-600 underline hover:text-blue-700" onClick={loadEarlierMessages}>
                {t('session.messages.loadEarlier')}
              </button>
              {' | '}
              <button
                className="text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                onClick={loadAllMessages}
              >
                {t('session.messages.loadAll')}
              </button>
            </div>
          )}

          {(() => {
            let prevMessage: ChatMessage | null = null;
            const rowCount = groupedVisibleMessages.length;
            const initiallyMountedTailRows = countInitiallyMountedTailRows(
              groupedVisibleMessages,
              Boolean(showThinking),
              window.innerHeight,
            );
            // Safari draws every row as it arrives, so none holds an estimate
            // that is corrected (moving the transcript) when scrolled to. Only a
            // mass arrival (a search jump opening a wide window) starts most as
            // placeholders; older pages arrive one at a time.
            const renderEveryRowFirst = usesScrollAnchorFallback() && (
              rowCount <= MAX_ROWS_RENDERED_BEFORE_MEASURING
              || rowCount - rowCounts.previous <= MAX_ROWS_RENDERED_BEFORE_MEASURING
            );

            return groupedVisibleMessages.map((item, index) => {
              // Rows near the tail mount their content on first commit so the
              // initial scroll-to-bottom measures real heights; older rows
              // start as placeholders and mount when scrolled toward.
              const initiallyNearViewport = renderEveryRowFirst || index >= rowCount - initiallyMountedTailRows;

              if (isToolGroupItem(item)) {
                const groupPrevMessage = prevMessage;
                prevMessage = item.messages[item.messages.length - 1] || prevMessage;

                return (
                  <LazyMessageRow
                    key={`tool-group-${getMessageKey(item.messages[0])}`}
                    lazyRows={lazyRows}
                    timestamp={item.timestamp}
                    initiallyNearViewport={initiallyNearViewport}
                    // Only the tail can be a new arrival; older rows are not asked.
                    getArrivalElapsedMs={index >= rowCount - MAX_ROWS_ENTERING_TOGETHER ? getArrivalElapsedMs : undefined}
                    rowIndex={index >= rowCount - MAX_ROWS_ENTERING_TOGETHER ? index : undefined}
                  >
                    <ToolGroupContainer
                      group={item}
                      prevMessage={groupPrevMessage}
                      createDiff={createDiff}
                      getMessageKey={getGroupedMessageKey}
                      onFileOpen={onFileOpen}
                      onShowSettings={onShowSettings}
                      onGrantToolPermission={onGrantToolPermission}
                      showRawParameters={showRawParameters}
                      showThinking={showThinking}
                      selectedProject={selectedProject}
                      provider={provider}
                    />
                  </LazyMessageRow>
                );
              }

              const messagePrevMessage = prevMessage;
              prevMessage = item;

              return (
                <LazyMessageRow
                  key={getMessageKey(item)}
                  lazyRows={lazyRows}
                  timestamp={item.timestamp}
                  initiallyNearViewport={initiallyNearViewport}
                  getArrivalElapsedMs={index >= rowCount - MAX_ROWS_ENTERING_TOGETHER ? getArrivalElapsedMs : undefined}
                  rowIndex={index >= rowCount - MAX_ROWS_ENTERING_TOGETHER ? index : undefined}
                  // A side question's answer is the bottom half of the aside
                  // its question row starts, so the list's gap goes.
                  className={item.sideQuestion && item.type === 'assistant' ? '!mt-0' : undefined}
                >
                  <MessageComponent
                    message={item}
                    prevMessage={messagePrevMessage}
                    createDiff={createDiff}
                    onFileOpen={onFileOpen}
                    onShowSettings={onShowSettings}
                    onGrantToolPermission={onGrantToolPermission}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    selectedProject={selectedProject}
                    provider={provider}
                    onEditMessage={onEditMessage}
                    onForkFromMessage={onForkFromMessage}
                    onOpenQuoteSource={onOpenQuoteSource}
                  />
                </LazyMessageRow>
              );
            });
          })()}
        </>
      )}
      </div>
      <QuoteSelectionMenu
        containerRef={scrollContainerRef}
        onQuoteInReply={onQuoteInReply}
        onQuoteInNewSession={onQuoteInNewSession}
      />
    </div>
  );
}

export default memo(ChatMessagesPane);
