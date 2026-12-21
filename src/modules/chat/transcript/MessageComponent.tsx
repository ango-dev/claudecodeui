import { memo, useCallback, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, GitBranchIcon, Hourglass, PencilIcon, RotateCcw, XIcon } from 'lucide-react';
import type { TFunction } from 'i18next';

import type { ChatMessage, ClaudePermissionSuggestion, PermissionGrantResult, LLMProvider,DiffLine,Project,QuoteReference,SessionBackgroundWaitNotice,SessionRestartNotice } from '@/shared/types';
import { formatUsageLimitText, stripProposedPlanEnvelope } from '@/modules/chat/utils/chatFormatting';
import { ToolRenderer, ToolErrorDisplay, SubagentPanel, WorkflowPanel, getToolTimeOffsetClassName, shouldHideToolResult } from '@/modules/chat/tools';
import { ActionMenu, LLMProviderLogo, Shimmer } from '@/shared/ui';
import { convertMarkdownToPlainText, copyTextToClipboard } from '@/shared/utils';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';
import { TranscriptDetails } from '@/modules/chat/transcript/TranscriptDetails';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import { UserMessageText } from '@/modules/chat/transcript/UserMessageText';
import { isStoppedToolResult } from '@/modules/chat/utils/messageTransforms';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import MessageModelLabel from '@/modules/chat/transcript/MessageModelLabel';
import MessageSpeakControl from '@/modules/chat/transcript/MessageSpeakControl';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { MemoryCitations } from '@/modules/chat/transcript/MemoryCitations';
import { MessageTime, RowWithTime } from '@/modules/chat/transcript/MessageTime';
import { useDismissSideQuestion } from '@/modules/chat/hooks/useSideQuestions';

/** The restart notice's sentence: what happened, then whether the session was resumed or why not. */
function describeRestartNotice(t: TFunction, notice: SessionRestartNotice): string {
  if (notice.outcome === 'resumed') {
    return t('chat:misc.restartNotice.resumed', 'CloudCLI restarted while this session was working. It was resumed automatically.');
  }
  const fallbacks: Record<typeof notice.reason, string> = {
    disabled: 'CloudCLI restarted while this session was working. It was not resumed: resuming after a restart is turned off in Settings.',
    crash_loop: 'CloudCLI restarted while this session was working. It was not resumed, because it had been resumed shortly before this restart and may have caused it.',
    unavailable: 'CloudCLI restarted while this session was working. It was not resumed, because its agent is not available.',
    continued: 'CloudCLI restarted while this session was working. A new turn had already started, so it was not resumed separately.',
    failed: 'CloudCLI restarted while this session was working. Resuming it failed; send a message to continue.',
  };
  return t(`chat:misc.restartNotice.notResumed.${notice.reason}`, fallbacks[notice.reason] ?? fallbacks.failed);
}

/**
 * The background-wait notice's sentence: how long the session sat with no
 * activity before CloudCLI stopped waiting, what that means for what it
 * waited for (Claude's monitors and wake-ups, or Codex's subagents), and how
 * to change the limit. The length is in minutes under an hour, else in hours
 * to one decimal, as the server logs it.
 */
function describeBackgroundWaitNotice(t: TFunction, notice: SessionBackgroundWaitNotice): string {
  const minutes = Math.round(notice.silentForMs / 60000);
  const duration = minutes < 60
    ? t('chat:misc.backgroundWaitNotice.minutes', { count: minutes, defaultValue: '{{count}} minutes' })
    : t('chat:misc.backgroundWaitNotice.hours', { count: Math.round((minutes / 60) * 10) / 10, defaultValue: '{{count}} hours' });
  if (notice.waitedFor === 'subagents') {
    return t('chat:misc.backgroundWaitNotice.stoppedWaitingSubagents', {
      duration,
      defaultValue: 'This session stopped waiting for its subagents after {{duration}} with no activity, so any it was still waiting on will not report back. To wait longer, set CODEX_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.',
    });
  }
  return t('chat:misc.backgroundWaitNotice.stoppedWaiting', {
    duration,
    defaultValue: 'This session stopped waiting for its background work after {{duration}} with no activity, so monitors or wake-ups it scheduled will not report back. To wait longer, set CLAUDE_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.',
  });
}

type MessageComponentProps = {
  message: ChatMessage;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  /**
   * Loads this message back into the composer to be replaced. Absent when the
   * provider cannot re-run a conversation from a chosen point, which is what
   * hides the affordance rather than showing one that would fail.
   */
  onEditMessage?: (message: ChatMessage) => void;
  /**
   * Branches the conversation into a new session ending at this message.
   * Absent when the provider cannot copy a transcript prefix.
   */
  onForkFromMessage?: (message: ChatMessage) => void;
  /**
   * Goes to the reply a quote in this turn was taken from. The message comes
   * along because the source is looked for among the replies before it.
   */
  onOpenQuoteSource?: (reference: QuoteReference, message: ChatMessage) => void;
};

const COPY_HIDDEN_TOOL_NAMES = new Set(['Bash', 'Edit', 'Write', 'ApplyPatch']);

/** Where a card row's time sits beside its header; see getToolTimeOffsetClassName. */
function getCardTimeOffsetClassName(message: ChatMessage): string {
  if (message.isThinking) {
    return 'mt-0.5';
  }
  return message.isSubagentContainer ? 'mt-2' : getToolTimeOffsetClassName(message.toolName);
}

/** Used by MessageComponent's side-question header, to dismiss the whole question/answer pair. */
function SideQuestionDismissButton({ label, onDismiss }: { label: string; onDismiss: () => void }) {
  return (
    <button
      type="button"
      onClick={onDismiss}
      title={label}
      aria-label={label}
      className="rounded p-1 text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:opacity-100"
    >
      <XIcon className="h-3.5 w-3.5" />
    </button>
  );
}

/**
 * Rendered by chat's ChatMessagesPane and ToolGroupContainer to draw one
 * transcript entry — user turn, assistant turn, or a tool call and its result.
 */
const MessageComponent = memo(({ message, prevMessage, createDiff, onFileOpen, showRawParameters, showThinking, selectedProject, provider, onEditMessage, onForkFromMessage, onOpenQuoteSource }: MessageComponentProps) => {
  const { t } = useTranslation('chat');
  // A side question never groups with its neighbours: it is drawn as its own
  // tinted aside regardless of what came before or after it.
  const isGrouped = Boolean(prevMessage) && !message.sideQuestion && !prevMessage?.sideQuestion && prevMessage?.type === message.type &&
    ((prevMessage?.type === 'assistant') ||
      (prevMessage?.type === 'user') ||
      (prevMessage?.type === 'tool') ||
      (prevMessage?.type === 'error'));
  const messageRef = useRef<HTMLDivElement | null>(null);
  const dismissSideQuestion = useDismissSideQuestion();
  const handleDismissSideQuestion = useCallback(() => {
    if (!message.sideQuestion) {
      return;
    }
    dismissSideQuestion(message.sideQuestion.sessionId, message.sideQuestion.sideQuestionId).catch((error: unknown) => {
      console.error('Failed to dismiss side question:', error);
    });
  }, [dismissSideQuestion, message.sideQuestion]);
  const userCopyContent = String(message.content || '');
  const formattedMessageContent = useMemo(
    () => {
      const content = formatUsageLimitText(String(message.content || ''));
      return provider === 'codex' && message.type === 'assistant' && !message.isThinking
        ? stripProposedPlanEnvelope(content)
        : content;
    },
    [message.content, message.isThinking, message.type, provider]
  );
  const assistantCopyContent = message.isToolUse
    ? String(message.displayText || message.content || '')
    : formattedMessageContent;
  const isCommandOrFileEditToolResponse = Boolean(
    message.isToolUse && COPY_HIDDEN_TOOL_NAMES.has(String(message.toolName || ''))
  );
  // Copy and speak are affordances for a live conversation. In an exported
  // document there is nothing to click, and rendering them statically would
  // also pull in browser-only voice state that a document render has no
  // provider for.
  const isExporting = useIsExportingTranscript();
  // Stable across stream ticks, since it is part of what the memoized markdown
  // render is keyed on. An exported document has no transcript to scroll.
  const handleQuoteClick = useMemo(
    () => (onOpenQuoteSource && !isExporting
      ? (reference: QuoteReference) => onOpenQuoteSource(reference, message)
      : undefined),
    [isExporting, message, onOpenQuoteSource],
  );
  const shouldShowUserCopyControl = !isExporting && message.type === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantCopyControl = !isExporting &&
    message.type === 'assistant' &&
    assistantCopyContent.trim().length > 0 &&
    !isCommandOrFileEditToolResponse &&
    !message.isThinking;

  // Tool calls, agent cards and thinking carry their time beside the card's
  // header; replies and errors carry it in the footer under the text.
  const isCardRow = Boolean(message.isToolUse || message.isSubagentContainer || message.isThinking);
  const shouldHideThinkingMessage = Boolean(message.isThinking && !showThinking);

  // Right-click menu, as in Claude Code: where the message was last
  // right-clicked; a new point opens the menu there.
  const [contextMenuAt, setContextMenuAt] = useState<{ x: number; y: number } | null>(null);
  const contextMenuContent = message.type === 'user'
    ? userCopyContent
    : message.type === 'assistant' && !message.isToolUse && !message.isThinking
      ? assistantCopyContent
      : '';
  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    // A text selection keeps the browser's own menu, so a fragment can be copied.
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    if (isExporting || hasSelection || !contextMenuContent.trim()) {
      return;
    }
    event.preventDefault();
    setContextMenuAt({ x: event.clientX, y: event.clientY });
  };

  if (shouldHideThinkingMessage) {
    return null;
  }

  if (message.sideQuestion) {
    // A side question is one aside drawn as two rows: the question row is its
    // top half, the answer row its bottom half, joined by the subagent rail
    // and tint (the pane drops the gap between them). Who said what is told
    // apart the way the session's own turns are: the asker's bubble on the
    // right, the agent's plain text on the left. It never had edit, fork or
    // grouping affordances, because the session itself never saw it.
    const isAnswerRow = message.type === 'assistant';
    const isPendingAnswer = isAnswerRow && message.sideQuestion.status === 'running' && !String(message.content || '').trim();
    const railClassName = 'border-l-2 border-l-purple-500 bg-purple-500/5 px-3 dark:border-l-purple-400 dark:bg-purple-400/10';
    return (
      <div
        ref={messageRef}
        data-message-timestamp={message.timestamp || undefined}
        className="chat-message side-question w-full px-3 sm:px-0"
      >
        {isAnswerRow ? (
          <div className={`${railClassName} rounded-b-lg pb-2 pt-1.5`}>
            <div dir="auto" className="text-sm">
              {isPendingAnswer ? (
                <Shimmer>{t('sideQuestion.pending')}</Shimmer>
              ) : (
                <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                  {formattedMessageContent}
                </Markdown>
              )}
            </div>
            <MessageTime timestamp={message.timestamp} className="mt-1 block" />
          </div>
        ) : (
          <div className={`${railClassName} rounded-t-lg pb-1.5 pt-2`}>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
              <span className="min-w-0 flex-1 truncate">{t('sideQuestion.label')}</span>
              {!isExporting && (
                <SideQuestionDismissButton label={t('sideQuestion.dismiss')} onDismiss={handleDismissSideQuestion} />
              )}
            </div>
            <div className="mt-1.5 flex justify-end">
              {/* The user's own bubble, in the sans of the session's own turns rather than the
                  serif of replies; opaque, unlike theirs, so the aside's tint does not show through. */}
              <div
                dir="auto"
                className="max-w-[85%] break-words rounded-2xl rounded-br-md border border-border bg-muted px-3 py-2 font-chat-own text-sm text-foreground shadow-sm dark:bg-gray-800"
              >
                <UserMessageText content={String(message.content ?? '')} />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={messageRef}
      onContextMenu={handleContextMenu}
      data-message-timestamp={message.timestamp || undefined}
      className={`chat-message ${message.type} ${isGrouped ? 'grouped' : ''} ${message.type === 'user' ? 'flex justify-end px-3 sm:px-0' : 'px-3 sm:px-0'}`}
    >
      {contextMenuAt && (
        <ActionMenu
          label={t('message.actions', { defaultValue: 'Message actions' })}
          hideTrigger
          portal
          openAt={contextMenuAt}
          menuClassName="w-[240px] rounded-xl p-1.5 shadow-xl"
          items={[
            {
              key: 'copy',
              label: t('message.copyMessage', { defaultValue: 'Copy message' }),
              // A user's message is copied as typed: it is shown as typed, not as Markdown.
              onSelect: () => {
                void copyTextToClipboard(message.type === 'user' ? contextMenuContent : convertMarkdownToPlainText(contextMenuContent));
              },
            },
            {
              key: 'copy-markdown',
              label: t('message.copyMessageAsMarkdown', { defaultValue: 'Copy message as Markdown' }),
              onSelect: () => { void copyTextToClipboard(contextMenuContent); },
            },
            ...(message.type === 'user' && onEditMessage && message.transcriptAnchorId ? [{
              key: 'edit',
              label: t('message.editAndResend'),
              showDividerBefore: true,
              onSelect: () => onEditMessage(message),
            }] : []),
            ...(message.type === 'user' && onForkFromMessage && message.transcriptAnchorId ? [{
              key: 'fork',
              label: t('message.forkFromHere'),
              showDividerBefore: !(onEditMessage && message.transcriptAnchorId),
              onSelect: () => onForkFromMessage(message),
            }] : []),
          ]}
        />
      )}
      {message.type === 'user' ? (
        /* User turn on the right: claude.ai-style attachment cards above the bubble */
        <div className="flex w-full items-end space-x-0 sm:w-auto sm:max-w-[85%] sm:space-x-3 md:max-w-md lg:max-w-lg xl:max-w-xl">
          <div className="flex min-w-0 flex-1 flex-col items-end gap-2 sm:flex-initial">
            {message.images && message.images.length > 0 && (
              <ChatMessageImages
                images={message.images}
                projectId={selectedProject?.projectId}
              />
            )}
            {message.files && message.files.length > 0 && (
              <ChatMessageFiles files={message.files} />
            )}
            {userCopyContent.trim().length > 0 || (!message.images?.length && !message.files?.length) ? (
              <div className="group max-w-full rounded-2xl rounded-br-md border border-border/60 bg-muted/60 px-3 py-2 text-foreground shadow-sm dark:bg-gray-800/60 sm:px-4">
                <div dir="auto" className="break-words font-chat-own text-sm">
                  <UserMessageText content={String(message.content ?? '')} onQuoteClick={handleQuoteClick} />
                </div>
                <div className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
                  {/* With a mouse the right-click menu offers edit and fork;
                      touch screens have no right click, so they keep the
                      buttons. Copy, used far more, is always in sight. */}
                  <span className="hidden items-center gap-1 touch:flex">
                    {onEditMessage && message.transcriptAnchorId && (
                      <button
                        type="button"
                        onClick={() => onEditMessage(message)}
                        title={t('message.editAndResend')}
                        aria-label={t('message.editAndResend')}
                        className="rounded p-1 hover:bg-muted"
                      >
                        <PencilIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {onForkFromMessage && message.transcriptAnchorId && (
                      <button
                        type="button"
                        onClick={() => onForkFromMessage(message)}
                        title={t('message.forkFromHere')}
                        aria-label={t('message.forkFromHere')}
                        className="rounded p-1 hover:bg-muted"
                      >
                        <GitBranchIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </span>
                  {shouldShowUserCopyControl && (
                    <MessageCopyControl content={userCopyContent} messageType="user" />
                  )}
                  <MessageTime timestamp={message.timestamp} />
                </div>
              </div>
            ) : (
              /* Attachment-only turn: no text bubble, but the timestamp still shows */
              <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
                <MessageTime timestamp={message.timestamp} />
              </div>
            )}
          </div>
        </div>
      ) : message.contextCleared ? (
        /* Where the context was cleared: the model remembers nothing above this line */
        <div className="flex w-full items-center gap-3 py-1" role="separator">
          <span className="h-px flex-1 bg-border" />
          <span className="text-xs text-muted-foreground">
            {t('chat:misc.contextCleared', 'Context cleared')}
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : message.restartNotice ? (
        /* Said by CloudCLI, not the agent: a restart cut this session off */
        <RowWithTime timestamp={message.timestamp} offsetClassName="mt-[9px]">
          <div
            className="flex w-full items-start gap-2 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"
            role="note"
          >
            <RotateCcw className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span>{describeRestartNotice(t, message.restartNotice)}</span>
          </div>
        </RowWithTime>
      ) : message.backgroundWaitNotice ? (
        /* Said by CloudCLI, not the agent: it stopped waiting for this session's background work */
        <RowWithTime timestamp={message.timestamp} offsetClassName="mt-[9px]">
          <div
            className="flex w-full items-start gap-2 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"
            role="note"
          >
            <Hourglass className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span>{describeBackgroundWaitNotice(t, message.backgroundWaitNotice)}</span>
          </div>
        </RowWithTime>
      ) : message.compact ? (
        /* A compaction: one row, its numbers, and its summary folded into it */
        <RowWithTime timestamp={message.timestamp} offsetClassName="mt-0.5">
          <div className="flex items-center gap-2 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                message.compact.phase === 'running'
                  ? 'animate-pulse bg-amber-400 dark:bg-amber-500'
                  : message.compact.phase === 'failed'
                    ? 'bg-red-400 dark:bg-red-500'
                    : 'bg-gray-400 dark:bg-gray-500'
              }`}
            />
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {message.content || t('chat:misc.compacted', 'Compacted')}
            </span>
          </div>
          {message.compactSummary && (
            <TranscriptDetails
              className="ml-3.5 mt-0.5"
              summaryClassName="text-xs text-gray-500 hover:text-foreground dark:text-gray-400"
              summary={t('chat:misc.compactionSummary', 'full summary')}
            >
              <div className="mt-1">
                <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                  {message.compactSummary}
                </Markdown>
              </div>
            </TranscriptDetails>
          )}
        </RowWithTime>
      ) : message.isTaskNotification ? (
        /* Compact task notification on the left */
        <RowWithTime timestamp={message.timestamp} offsetClassName="mt-0.5">
          <div className="flex items-center gap-2 py-0.5">
            <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${message.taskNotificationStatus === 'completed' ? 'bg-green-400 dark:bg-green-500' : 'bg-amber-400 dark:bg-amber-500'}`} />
            <span className="text-xs text-gray-500 dark:text-gray-400">{message.content}</span>
          </div>
        </RowWithTime>
      ) : (
        /* Claude/Error/Tool messages on the left */
        <div className="w-full">
          {!isGrouped && (
            <div className="mb-2 flex items-center space-x-3">
              {message.type === 'error' ? (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-red-600 text-sm text-white">
                  !
                </div>
              ) : message.type === 'tool' ? (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-gray-600 text-sm text-white dark:bg-gray-700">
                  🔧
                </div>
              ) : (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
                  <LLMProviderLogo provider={provider} className="h-full w-full" />
                </div>
              )}
              <div className="text-sm font-medium text-gray-900 dark:text-white">
                {message.type === 'error'
                  ? t('messageTypes.error')
                  : message.type === 'tool'
                    ? t('messageTypes.tool')
                    : (provider === 'cursor'
                        ? t('messageTypes.cursor')
                        : provider === 'codex'
                          ? t('messageTypes.codex')
                          : provider === 'opencode'
                              ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
                              : provider === 'antigravity'
                                ? t('messageTypes.antigravity', { defaultValue: 'Antigravity' })
                                : t('messageTypes.claude'))}
              </div>
            </div>
          )}

          <div className="w-full">

            {isCardRow ? (
              <RowWithTime timestamp={message.timestamp} offsetClassName={getCardTimeOffsetClassName(message)}>
            {message.isToolUse && message.toolName === 'Workflow' ? (
              /* A workflow launch owns its whole card too. The anchor is what
                 the background-tasks strip scrolls to. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <WorkflowPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  workflow={message.workflow}
                  taskStatus={message.taskStatus}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isSubagentContainer ? (
              /* A spawned agent owns its whole card — header, timeline and
                 result — so it never goes through the tool input/result pair. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <SubagentPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  subagent={message.subagent}
                  taskStatus={message.taskStatus}
                  activity={message.subagentActivity}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isToolUse ? (
              <>
                <div className="flex flex-col">
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none font-chat dark:prose-invert">
                      {String(message.displayText || '')}
                    </Markdown>
                  </div>
                </div>

                {message.toolInput && (
                  // Bash draws its output inside this row rather than in the
                  // result section below, so for a backgrounded command this is
                  // the row the background-tasks strip scrolls to.
                  <div id={message.toolName === 'Bash' ? `tool-result-${message.toolId}` : undefined} className="scroll-mt-4">
                    <ToolRenderer
                      toolName={message.toolName || 'UnknownTool'}
                      toolInput={message.toolInput}
                      toolResult={message.toolResult}
                      toolId={message.toolId}
                      mode="input"
                      onFileOpen={onFileOpen}
                      createDiff={createDiff}
                      selectedProject={selectedProject}
                      showRawParameters={showRawParameters}
                      rawToolInput={typeof message.toolInput === 'string' ? message.toolInput : undefined}
                      toolStatus={message.toolStatus}
                    />
                  </div>
                )}

                {/* Tool Result Section — Bash renders its output inside the command row above. */}
                {message.toolResult && message.toolName !== 'Bash' && !shouldHideToolResult(message.toolName || 'UnknownTool', message.toolResult) && (
                  message.toolResult.isError ? (
                    // Error results — collapsed red row that expands to the content
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolErrorDisplay
                        label={isStoppedToolResult(message.toolResult)
                          ? t('tools.stopped', { defaultValue: 'Stopped' })
                          : t('messageTypes.error')}
                        content={String(message.toolResult.content || '')}
                        stopped={isStoppedToolResult(message.toolResult)}
                      />
                    </div>
                  ) : (
                    // Non-error results - route through ToolRenderer (single source of truth)
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                        toolName={message.toolName || 'UnknownTool'}
                        toolInput={message.toolInput}
                        toolResult={message.toolResult}
                        toolId={message.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                      />
                    </div>
                  )
                )}
              </>
            ) : (
              /* Thinking messages — Reasoning component (ai-elements pattern) */
              <Reasoning defaultOpen={isExporting}>
                <ReasoningTrigger />
                <ReasoningContent>
                  <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                    {message.content}
                  </Markdown>
                  {!isExporting && (
                    <div className="mt-3 flex items-center text-[11px]">
                      <MessageCopyControl content={String(message.content || '')} messageType="assistant" />
                    </div>
                  )}
                </ReasoningContent>
              </Reasoning>
            )}
              </RowWithTime>
            ) : (
              <div dir="auto" className="text-sm text-gray-700 dark:text-gray-300">
                {/* Reasoning accordion */}
                {showThinking && message.reasoning && (
                  <Reasoning className="mb-3" defaultOpen={false}>
                    <ReasoningTrigger />
                    <ReasoningContent>
                      <div className="whitespace-pre-wrap">
                        {message.reasoning}
                      </div>
                    </ReasoningContent>
                  </Reasoning>
                )}

                {(() => {
                  const content = formattedMessageContent;

                  // Detect if content is pure JSON (starts with { or [)
                  const trimmedContent = content.trim();
                  if ((trimmedContent.startsWith('{') || trimmedContent.startsWith('[')) &&
                    (trimmedContent.endsWith('}') || trimmedContent.endsWith(']'))) {
                    try {
                      const parsed = JSON.parse(trimmedContent);
                      const formatted = JSON.stringify(parsed, null, 2);

                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-border bg-muted">
                            <pre className="overflow-x-auto p-4">
                              <code className="block whitespace-pre font-mono text-sm text-foreground">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON, fall through to normal rendering
                    }
                  }

                  // Normal rendering for non-JSON content
                  // One component for both states on purpose: swapping element
                  // types here remounted the whole reply the instant it finished.
                  return message.type === 'assistant' ? (
                    <StreamingMarkdown
                      content={content}
                      isStreaming={Boolean(message.isStreaming)}
                      // Live text is revealed as it arrives; a document render shows it whole.
                      arrivalStamp={isExporting ? undefined : message.timestamp}
                      className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert"
                    />
                  ) : (
                    <div className="whitespace-pre-wrap">
                      {content}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Outside the branches on purpose: a provider can cite memory on a
                plain reply or on the plan card it turned that reply into. */}
            {Array.isArray(message.memoryCitations) && message.memoryCitations.length > 0 && (
              <MemoryCitations citations={message.memoryCitations} />
            )}

            {/* A card row's time is beside its header, so its footer is only
                for what it has to say besides (a reply's copy, a model). */}
            {(shouldShowAssistantCopyControl || !isCardRow || (!isGrouped && Boolean(message.model))) && (
              <div className="mt-1 flex w-full items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
                {/* The span keeps the control to its own width; on a narrow
                    screen it would otherwise grow to fill the row. */}
                {shouldShowAssistantCopyControl && (
                  <span className="inline-flex">
                    <MessageCopyControl content={assistantCopyContent} messageType="assistant" />
                  </span>
                )}
                {shouldShowAssistantCopyControl && (
                  <MessageSpeakControl content={assistantCopyContent} />
                )}
                {/* Which model actually answered, as the provider recorded it
                    on this row. Provenance rather than an affordance, so unlike
                    copy and speak it is not gated on the copy control, and an
                    exported transcript keeps it wherever the footer renders. */}
                <MessageModelLabel model={message.model} />
                {!isCardRow && <MessageTime timestamp={message.timestamp} />}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;

