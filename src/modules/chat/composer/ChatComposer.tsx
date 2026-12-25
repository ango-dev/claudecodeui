import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  TouchEvent,
} from 'react';
import { EraserIcon, PlusIcon, Loader2, ArrowUpIcon, PencilIcon } from 'lucide-react';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useVoiceAvailable } from '@/modules/chat/hooks/useVoiceAvailable';
import { isPhoneSizedScreen } from '@/shared/hooks/useDeviceSettings';
import { PopoverSurface } from '@/shared/ui';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import type { AttachmentRejection, AttachmentUploadState, BackgroundStopReason, PastedText, PendingSteer, QueuedDraft, ScheduledMessage, SlashCommand,SessionActivity,PendingPermissionRequest,PermissionMode,ProviderModelOption, LLMProvider } from '@/shared/types';
import { formatShortcut, isQueuedDraftSentAlone, pastedTextFileName } from '@/shared/utils';
import {
  PromptInput,
  PromptInputHeader,
  PromptInputBody,
  PromptInputTextarea,
  PromptInputFooter,
  PromptInputTools,
  PromptInputButton,
  PromptInputSubmit,
} from '@/modules/chat/composer/PromptInput';
import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import AttachmentRejectionNotice from '@/modules/chat/composer/AttachmentRejectionNotice';
import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import QueuedMessageRow from '@/modules/chat/composer/QueuedMessageRow';
import SteeredMessageCard from '@/modules/chat/composer/SteeredMessageCard';
import PastedTextAttachment from '@/modules/chat/composer/PastedTextAttachment';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import PromptPresetMenu from '@/modules/chat/composer/PromptPresetMenu';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';

type MentionableFile = {
  name: string;
  path: string;
};

// A stable empty default, so a composer with no steered messages (every
// caller but the chat tab) does not get a new array each render.
const NO_PENDING_STEERS: PendingSteer[] = [];

type ChatComposerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  activity: SessionActivity | null;
  isLoading: boolean;
  onAbortSession: () => void;
  /** Ends the session's background work, from the activity tab shown while only that runs. */
  onStopBackgroundWork?: () => void;
  /** Whether the viewed session can currently be interrupted; threaded to the send menu's Stop row, which otherwise looks actionable while `onAbortSession` already no-ops. Defaults to true so existing callers and tests, which never had a non-interruptible turn, keep working. */
  canAbortSession?: boolean;
  permissionMode: PermissionMode;
  availablePermissionModes: PermissionMode[];
  onSelectPermissionMode: (mode: PermissionMode) => void;
  /** The agent the next message goes to; its logo marks the model button. Optional so tests that render the composer alone need not pass it. */
  provider?: LLMProvider;
  providerLabel: string;
  effort: string;
  availableEffortOptions: NonNullable<ProviderModelOption['effort']>['values'];
  onSelectEffort: (effort: string) => void;
  model: string;
  availableModelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  slashCommandsCount: number;
  onSubmit: (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => void;
  isDragActive: boolean;
  /** Why a message sent now would stop the session's background work (null when it would not, or there is none): Enter and the button then queue it, and the send menu offers Send anyway; `edit` asks for the edit banner's explicit "Save & stop" instead. Optional so callers without background work need not pass it. */
  backgroundSendStopReason?: BackgroundStopReason | null;
  /** A send (or the edit being written) would start a new process and lose Codex subagents' results the main agent has not read yet: the session's process is kept idle for them. Only a warning, shown before the send; nothing is queued or held. Optional so callers without it need not pass it. */
  sendLosesUnreadResults?: boolean;
  /** An Enter (or send-button press) on an edit was held back because saving it would stop the background work; the edit banner says so louder. */
  editStopConfirmRequested?: boolean;
  /** Messages queued behind the running turn, oldest (sent next) first. */
  queuedDrafts: QueuedDraft[];
  /** Set while the composer is replacing an already-sent message. */
  isEditingSentMessage: boolean;
  onCancelEditMessage: () => void;
  /** Messages waiting to be sent to this session later. */
  scheduledMessages: ScheduledMessage[];
  onScheduleMessage: (scheduledFor: Date) => void;
  onCancelScheduledMessage: (id: string) => void;
  /** The scheduled chats of the user, for the clock menu; and what is still to run here, shown above the box. */
  scheduleCount?: number;
  scheduleNotice?: ReactNode;
  isNewChat?: boolean;
  onScheduleRepeat?: () => void;
  onShowSchedules?: () => void;
  onEditQueuedDraft: (id: string) => void;
  onDeleteQueuedDraft: (id: string) => void;
  /** Queued follow-ups are sent together as one message, shown as one card, rather than one turn each. */
  combineQueuedMessages: boolean;
  onEditAllQueuedDrafts: () => void;
  onDeleteAllQueuedDrafts: () => void;
  /** The composer holds a message pulled back from one queued separately, so Enter queues it separately again; changes the Enter hint while combining. */
  requeuesSeparately?: boolean;
  /** Handle send menu choices (queue, queue separately, steer, side question, send anyway); the edit banner's "Save & stop" is its `send`. */
  onSendMenuChoice?: (choice: 'queue' | 'queueSeparately' | 'steer' | 'sideQuestion' | 'send') => void;
  /** False until the capability matrix has loaded, or for a provider it does not list; passed through to the send menu so it does not offer a side question that would be refused. */
  supportsSideQuestions?: boolean;
  /** Whether the provider can take a message into a running turn; gates the send menu's Steer row the same way `supportsSideQuestions` gates its row. */
  supportsSteering?: boolean;
  /** Messages sent into the running turn that the agent has not read yet, each shown on top of the message box until its echo lands in the transcript. */
  pendingSteers?: PendingSteer[];
  /** Takes such a message back before the agent reads it; left out when the provider cannot. */
  onTakeBackSteer?: (messageId: string, intent: 'edit' | 'delete') => void;
  attachedFiles: File[];
  onRemoveAttachment: (index: number) => void;
  /** Long pastes shown as cards; sent ahead of the typed text. */
  pastedTexts: PastedText[];
  onChangePastedText: (id: string, text: string) => void;
  onRemovePastedText: (id: string) => void;
  /** Each attachment's upload while a send uploads it, keyed by its File (attached files) or the pasted card's id; drawn as a ring on its chip. */
  attachmentUploads?: ReadonlyMap<File | string, AttachmentUploadState>;
  /** Sends the message again after an attachment upload failed (the failed chip's retry button). */
  onRetryAttachmentUpload?: () => void;
  /** Files the latest attach or send attempt refused (too large, or past the count limit, pasted texts included), listed in a notice above the chips. */
  attachmentRejections: AttachmentRejection[];
  onDismissAttachmentRejections: () => void;
  showFileDropdown: boolean;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  onSelectFile: (file: MentionableFile) => void;
  filteredCommands: SlashCommand[];
  selectedCommandIndex: number;
  onCommandSelect: (command: SlashCommand, index: number, isHover: boolean) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  getInputProps: (...args: unknown[]) => Record<string, unknown>;
  openAttachmentPicker: () => void;
  inputHighlightRef: RefObject<HTMLDivElement>;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  input: string;
  onVoiceTranscript?: (text: string, send?: boolean) => void;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  isInputFocused?: boolean;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  isTextareaExpanded: boolean;
  sendByCtrlEnter?: boolean;
  /** The transcript download menu, shown in the toolbar under the input box. */
  exportControl?: ReactNode;
  /** The open project, whose preset prompts the toolbar offers; none hides that menu. */
  projectId?: string | null;
  /** Puts text in the message box at the caret, replacing any selection; used for a picked preset. */
  onInsertText?: (text: string) => void;
};

/**
 * Rendered by chat's ChatInterface as the whole input area: textarea, pending
 * attachments, steered and queued messages, permission banner, voice input,
 * the send menu and the model/permission popovers that drive the next turn.
 */
export default function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  activity,
  isLoading,
  onAbortSession,
  onStopBackgroundWork,
  canAbortSession = true,
  permissionMode,
  availablePermissionModes,
  onSelectPermissionMode,
  provider,
  providerLabel,
  effort,
  availableEffortOptions,
  onSelectEffort,
  model,
  availableModelOptions,
  onSelectModel,
  modelsLoading,
  tokenBudget,
  onClearContext,
  onShowTokenUsage,
  onSubmit,
  isDragActive,
  backgroundSendStopReason = null,
  sendLosesUnreadResults = false,
  editStopConfirmRequested = false,
  queuedDrafts,
  isEditingSentMessage,
  onCancelEditMessage,
  scheduledMessages,
  onScheduleMessage,
  onCancelScheduledMessage,
  scheduleCount = 0,
  scheduleNotice = null,
  isNewChat = false,
  onScheduleRepeat = () => undefined,
  onShowSchedules = () => undefined,
  onEditQueuedDraft,
  onDeleteQueuedDraft,
  combineQueuedMessages,
  onEditAllQueuedDrafts,
  onDeleteAllQueuedDrafts,
  requeuesSeparately = false,
  onSendMenuChoice,
  supportsSideQuestions,
  supportsSteering = false,
  pendingSteers = NO_PENDING_STEERS,
  onTakeBackSteer,
  attachedFiles,
  pastedTexts,
  onChangePastedText,
  onRemovePastedText,
  onRemoveAttachment,
  attachmentUploads,
  onRetryAttachmentUpload,
  attachmentRejections,
  onDismissAttachmentRejections,
  showFileDropdown,
  filteredFiles,
  selectedFileIndex,
  onSelectFile,
  filteredCommands,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  getRootProps,
  getInputProps,
  openAttachmentPicker,
  inputHighlightRef,
  renderInputWithMentions,
  textareaRef,
  input,
  onVoiceTranscript,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  isInputFocused = false,
  onInputFocusChange,
  placeholder,
  isTextareaExpanded,
  sendByCtrlEnter,
  exportControl,
  projectId,
  onInsertText,
}: ChatComposerProps) {
  const { t } = useTranslation('chat');
  const fileDropdownRef = useRef<HTMLDivElement | null>(null);
  const selectedFileRef = useRef<HTMLDivElement | null>(null);
  const commandMenuPosition = useMemo(() => {
    if (!isCommandMenuOpen) {
      return { top: 0, left: 16, bottom: 90 };
    }
    const textareaRect = textareaRef.current?.getBoundingClientRect();
    return {
      top: textareaRect ? Math.max(16, textareaRect.top - 316) : 0,
      left: textareaRect ? textareaRect.left : 16,
      bottom: textareaRect ? window.innerHeight - textareaRect.top + 8 : 90,
    };
  }, [isCommandMenuOpen, textareaRef]);

  useEffect(() => {
    const dropdown = fileDropdownRef.current;
    const selectedFile = selectedFileRef.current;
    if (!showFileDropdown || !dropdown || !selectedFile) {
      return;
    }

    const itemTop = selectedFile.offsetTop;
    const itemBottom = itemTop + selectedFile.offsetHeight;
    const visibleTop = dropdown.scrollTop;
    const visibleBottom = visibleTop + dropdown.clientHeight;

    if (itemTop < visibleTop) {
      dropdown.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      dropdown.scrollTop = itemBottom - dropdown.clientHeight;
    }
  }, [selectedFileIndex, showFileDropdown]);

  // Voice state is hosted here (not in the mic button) so the main Send button can stop
  // recording and send the transcript in one tap, the way the mic button drops it in the box.
  const voiceAvailable = useVoiceAvailable();
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleVoiceError = useCallback((msg: string) => {
    setVoiceError(msg);
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
    voiceErrorTimer.current = setTimeout(() => setVoiceError(null), 4000);
  }, []);
  useEffect(() => () => {
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
  }, []);
  const noopTranscript = useCallback(() => {}, []);
  const { state: voiceState, toggle: voiceToggle, stop: voiceStop } = useVoiceInput(
    onVoiceTranscript ?? noopTranscript,
    handleVoiceError,
  );
  // A getter for "Save message as preset", so the memoized menu is not
  // re-rendered on every keystroke by a prop holding the text. The textarea is
  // controlled, so its value is the message.
  const readComposerMessage = useCallback(() => textareaRef.current?.value ?? '', [textareaRef]);
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';

  // Detect if an interactive panel that takes the person's answer is active:
  // a question from the agent, or an MCP server's request for input.
  const hasQuestionPanel = pendingPermissionRequests.some(
    (r) => r.toolName === 'AskUserQuestion' || r.toolName === MCP_ELICITATION_TOOL_NAME
  );

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const hasActivityIndicator = Boolean(activity && !hasPendingPermissions);
  // Steered messages and the combined queue card are drawn as one block on
  // top of the message box, so the box's top corners go square under it, and
  // the block's do under the activity tab when nothing else sits between them.
  const hasAttachedQueue = combineQueuedMessages && queuedDrafts.length > 0;
  const hasAttachedStack = pendingSteers.length > 0 || hasAttachedQueue;
  const hasQueuedStrip = !combineQueuedMessages && queuedDrafts.length > 0;
  const stackTouchesActivityTab = hasActivityIndicator && scheduledMessages.length === 0 && !scheduleNotice && !isEditingSentMessage && !hasQueuedStrip;

  // Enter while a reply is running always adds another message to the queue;
  // combined, it joins the message already waiting there. It queues the same
  // way over background work that sending now would stop (the process holding
  // it cannot take the message): the server sends it once the work ends.
  // Anything to send besides the typed text: attached files or pasted texts.
  const hasAttachments = attachedFiles.length > 0 || pastedTexts.length > 0;
  const hasAnyInput = Boolean(input.trim() || hasAttachments);
  // An edit cannot be queued: it has its own "Save & stop" in the edit banner.
  const queuesBehindBackgroundWork = !isLoading
    && !isEditingSentMessage
    && backgroundSendStopReason !== null
    && backgroundSendStopReason !== 'edit';
  const editStopsBackgroundWork = isEditingSentMessage && backgroundSendStopReason === 'edit';
  const canQueueDraft = (isLoading || queuesBehindBackgroundWork) && hasAnyInput;
  // While a reply is running, or Enter queues behind background work, a caret
  // beside the queue button opens the other ways to send: steer it into the
  // turn, ask it on the side, or (last, red) stop the turn or send anyway.
  // Enter and the button itself keep queueing.
  const showsSendMenu = canQueueDraft && !isRecording && !isTranscribing;
  // Why Enter queues while the session looks idle is not obvious when the
  // cause is the effort (Claude) or permission mode (Codex: plan mode or
  // Bypass need another sandbox) the user just picked, so a line by the
  // chips says so, once there is something it applies to.
  const effortNeedsNewProcess = queuesBehindBackgroundWork && backgroundSendStopReason === 'effort';
  const permissionModeNeedsNewProcess = queuesBehindBackgroundWork && backgroundSendStopReason === 'permissionMode';
  const effortQueueNote = !effortNeedsNewProcess
    ? null
    : queuedDrafts.length > 0
      ? t('input.backgroundWork.effortQueued', {
        defaultValue: 'Queued: the new effort needs a new session process; it will start when the background work ends',
      })
      : hasAnyInput
        ? t('input.backgroundWork.effortQueues', {
          defaultValue: 'The new effort needs a new session process, so Enter queues until the background work ends',
        })
        : null;
  const permissionModeQueueNote = !permissionModeNeedsNewProcess
    ? null
    : queuedDrafts.length > 0
      ? t('input.backgroundWork.permissionModeQueued', {
        defaultValue: 'Queued: the new permission mode needs a new session process; it will start when the background work ends',
      })
      : hasAnyInput
        ? t('input.backgroundWork.permissionModeQueues', {
          defaultValue: 'The new permission mode needs a new session process, so Enter queues until the background work ends',
        })
        : null;
  // Nothing runs over an idle process, so a send is never held for it; the
  // line only says what a new process costs, while the settings can still
  // be changed back. An edit says it in its banner instead.
  const unreadResultsNote = sendLosesUnreadResults && !isEditingSentMessage
    ? t('input.unreadResults.warning', {
      defaultValue: 'Codex hasn\'t read its subagents\' results yet; starting a new process loses them',
    })
    : null;
  // Only while combining does Enter's queueing differ from Queue separately:
  // with combining off every queued message is already its own turn.
  const enterQueuesSeparately = combineQueuedMessages && requeuesSeparately;
  // Enter hands the message to the running turn (see `steersIntoTurn` in
  // useChatComposerState, which decides the same way) unless it is a slash
  // command, which waits for the turn's end.
  const enterReachesRunningTurn = isLoading
    && supportsSteering
    && canAbortSession
    && !isEditingSentMessage
    && !requeuesSeparately
    && !input.trimStart().startsWith('/');
  // Enter joins the queued message only when the newest queued message is one
  // that merges: nothing can join a command or a separately queued message.
  const lastQueuedDraft = queuedDrafts.length > 0 ? queuedDrafts[queuedDrafts.length - 1] : null;
  const addsToQueuedMessage = combineQueuedMessages
    && !enterReachesRunningTurn
    && !enterQueuesSeparately
    && lastQueuedDraft !== null
    && !isQueuedDraftSentAlone(lastQueuedDraft);
  const submitHint = canQueueDraft
    ? enterQueuesSeparately
      ? t('input.hintText.queueSeparately', { defaultValue: 'Enter to queue it again as its own message' })
      : enterReachesRunningTurn
        ? t('input.hintText.queueIntoTurn', { provider: providerLabel, defaultValue: 'Enter to queue; {{provider}} reads it at its next step' })
      : addsToQueuedMessage
        ? t('input.hintText.appendQueued', { defaultValue: 'Enter to add to the queued message' })
        : t('input.hintText.queue', { defaultValue: 'Enter to queue your next message' })
    : sendByCtrlEnter
      ? t('input.hintText.ctrlEnter', { send: formatShortcut('Mod', 'Enter'), newLine: formatShortcut('Shift', 'Enter') })
      : t('input.hintText.enter', { newLine: formatShortcut('Shift', 'Enter') });
  // The one turn Stop cannot end is one the server lists as running in a
  // Claude CLI CloudCLI does not own: there is no run here to stop. Its Stop
  // says so rather than being a silent greyed-out button.
  const stopUnavailableLabel = isLoading && !canAbortSession
    ? t('input.stopUnavailable', { defaultValue: 'This turn is running in a Claude CLI, not in this chat, so it cannot be stopped here' })
    : null;
  // Transcribing shows a disabled spinner, which neither queues nor stops.
  const submitAriaLabel = canQueueDraft && !isTranscribing
    ? enterQueuesSeparately
      ? t('input.queue.sendSeparately', { defaultValue: 'Queue as its own message' })
      : addsToQueuedMessage
        ? t('input.queue.append', { defaultValue: 'Add to queued message' })
        : t('input.queue.sendNext', { defaultValue: 'Queue next message' })
    // With an empty composer during a turn the button is the one-tap Stop.
    : isLoading && !isRecording && !isTranscribing
      ? stopUnavailableLabel ?? t('input.stop')
      : t('input.send');

  // With nothing typed yet, the placeholder is where Enter's queueing shows.
  // A phone's one-line box (where the button, not Enter, sends) gets the short form.
  const composerPlaceholder = !queuesBehindBackgroundWork
    ? placeholder
    : isPhoneSizedScreen()
      ? t('input.backgroundWork.placeholderShort', { defaultValue: 'Queues until background work ends' })
      : t('input.backgroundWork.placeholder', { defaultValue: 'Enter to queue until the background work ends' });

  const queuedMessages = (
    <QueuedMessageRow
      queuedDrafts={queuedDrafts}
      combined={combineQueuedMessages}
      onEdit={onEditQueuedDraft}
      onDelete={onDeleteQueuedDraft}
      onEditAll={onEditAllQueuedDrafts}
      onDeleteAll={onDeleteAllQueuedDrafts}
    />
  );

  return (
    // The shell's side padding is its gutter (`--chat-shell-gutter` in index.css),
    // which the pieces' `chat-composer-width` adds back to match the transcript.
    <div className="chat-composer-shell relative flex-shrink-0 pt-0">
      {!hasPendingPermissions && (
        // Positioned against the shell's padding box, the whole pane width, so
        // it takes the transcript's width class rather than the composer's.
        <div className="chat-content-width pointer-events-none absolute bottom-full left-1/2 z-10 w-[calc(100%-2*var(--chat-shell-gutter))] -translate-x-1/2 translate-y-px bg-transparent">
          <ActivityIndicator activity={activity} onAbort={onAbortSession} onStopBackground={onStopBackgroundWork} isInputFocused={isInputFocused} />
        </div>
      )}

      {pendingPermissionRequests.length > 0 && (
        <div className="chat-composer-width mx-auto mb-3">
          <PermissionRequestsBanner
            pendingPermissionRequests={pendingPermissionRequests}
            providerLabel={providerLabel}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
          />
        </div>
      )}

      <ScheduledMessageList
        scheduledMessages={scheduledMessages}
        onCancel={onCancelScheduledMessage}
      />
      {scheduleNotice}

      {isEditingSentMessage && (
        <div
          data-testid="composer-edit-banner"
          className="chat-composer-width mx-auto mb-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          <div className="flex items-center gap-2">
            <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 flex-1">
              {t('composer.editing.title')}
              {' — '}
              <span className="text-muted-foreground">{t('composer.editing.filesNotReverted')}</span>
            </span>
            <button
              type="button"
              onClick={onCancelEditMessage}
              className="shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t('composer.editing.cancel')}
            </button>
          </div>
          {/* Saving an edit restarts the session, which stops its background
              work. Enter and the send button never do that: only this red
              button sends the edit, and the note says why they did nothing
              when they were tried. */}
          {/* An edit over an idle Codex process saves on Enter as usual; it
              only says what the new process costs. */}
          {sendLosesUnreadResults && !editStopsBackgroundWork && (
            <div className="mt-1.5 pl-[1.375rem]">
              <span role="status" data-testid="composer-edit-unread-results" className="text-muted-foreground">
                {t('composer.editing.losesUnreadResults', {
                  defaultValue: 'Saving restarts the session, and Codex loses its subagents\' results it hasn\'t read yet.',
                })}
              </span>
            </div>
          )}
          {editStopsBackgroundWork && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-[1.375rem]">
              <span
                role="status"
                className={`min-w-0 flex-1 basis-48 ${editStopConfirmRequested ? 'font-medium text-destructive' : 'text-muted-foreground'}`}
              >
                {editStopConfirmRequested
                  ? t('composer.editing.stopsBackgroundWorkBlocked', {
                    defaultValue: 'Not saved yet: saving this edit restarts the session, which stops its background work.',
                  })
                  : t('composer.editing.stopsBackgroundWork', {
                    defaultValue: 'Saving restarts the session, which stops its background work.',
                  })}
              </span>
              <button
                type="button"
                disabled={!hasAnyInput}
                onClick={() => onSendMenuChoice?.('send')}
                className="shrink-0 rounded-md bg-destructive px-2 py-1 font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:pointer-events-none disabled:opacity-50"
              >
                {t('composer.editing.saveAndStop', { defaultValue: 'Save & stop background work' })}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Separate-turns mode: the queued strip stands on its own above the box. */}
      {!combineQueuedMessages && queuedMessages}

      {hasAttachedStack && (
        <div
          // Drawn as the top of the message box it sits on: the same surface
          // and border (see `queued-attached` in index.css), joined flush to
          // it. Steered messages come first, as the agent reads them before
          // the queued follow-ups are sent. Under the activity tab the top is
          // square in effect: the half-pixel radius is there because WebKit
          // pixel-snaps the borders of a box with a rounded corner but draws
          // an all-square one a fraction off, so its side borders would blur
          // and miss the message box's at the join.
          data-slot="queued-attached"
          data-testid="composer-attached-stack"
          className={`chat-composer-width settings-content-enter mx-auto divide-y divide-primary/15 border border-b-0 ${stackTouchesActivityTab ? 'rounded-t-[0.5px]' : 'rounded-t-lg'}`}
        >
          {pendingSteers.map((steer) => (
            <SteeredMessageCard key={steer.messageId} steer={steer} providerLabel={providerLabel} onTakeBack={onTakeBackSteer} />
          ))}
          {combineQueuedMessages && queuedMessages}
        </div>
      )}

      {/* The question panel replaces the input, but how to answer often depends on
          how much context is left, so the token usage stays reachable below it. */}
      {hasQuestionPanel && (
        <div className="chat-composer-width mx-auto flex justify-end">
          <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />
        </div>
      )}

      {!hasQuestionPanel && <div className="chat-composer-width relative mx-auto">
        {showFileDropdown && filteredFiles.length > 0 && (
          // Opaque, with no backdrop blur: the transcript scrolls behind it.
          <PopoverSurface
            ref={fileDropdownRef}
            side="top"
            align="start"
            // It closes as the user types on; see PopoverSurface.
            animatesOut={false}
            className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-48 overflow-y-auto rounded-xl border border-border bg-popover shadow-lg"
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                ref={index === selectedFileIndex ? selectedFileRef : undefined}
                className={`cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground hover:bg-accent/50'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectFile(file);
                }}
              >
                <div className="text-sm font-medium">{file.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            ))}
          </PopoverSurface>
        )}

        <CommandMenu
          commands={filteredCommands}
          selectedIndex={selectedCommandIndex}
          onSelect={onCommandSelect}
          onClose={onCloseCommandMenu}
          position={commandMenuPosition}
          isOpen={isCommandMenuOpen}
          frequentCommands={frequentCommands}
        />

        {/* Layout after Claude Code: the bordered box holds only the input and the
            send button; the toolbar sits underneath it, still inside the form. */}
        <PromptInput
          onSubmit={onSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={isLoading ? 'streaming' : 'ready'}
          // `transition-none`: this form draws nothing itself, yet the shell's
          // focus transition still ran (its ring colour changes under a ring of
          // no width) and repainted the composer on every frame of it, which is
          // every time focus moved between the composer and one of its menus.
          className="overflow-visible rounded-none border-0 bg-transparent shadow-none backdrop-blur-none transition-none focus-within:border-transparent focus-within:shadow-none focus-within:ring-0"
          {...getRootProps()}
        >
          <div
            data-slot="prompt-input-box"
            // Read by a pending plan's ⌘↩ / Ctrl+Enter: with nothing to send here, the keys build the plan.
            data-composer-empty={!hasAnyInput ? 'true' : 'false'}
            className={[
              'relative rounded-[var(--radius)] border',
              isTextareaExpanded ? 'chat-input-expanded' : '',
              hasActivityIndicator || hasAttachedStack ? 'rounded-t-none' : '',
            ].filter(Boolean).join(' ')}
          >
          {isDragActive && (
            <div className="motion-fade absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-primary/15">
              <div className="rounded-xl border border-border/30 bg-card p-4 shadow-lg">
                <svg className="mx-auto mb-2 h-8 w-8 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                  />
                </svg>
                <p className="text-sm font-medium">Drop files here</p>
              </div>
            </div>
          )}

          {(attachmentRejections.length > 0 || hasAttachments) && (
            <PromptInputHeader className="flex flex-col gap-2">
              <AttachmentRejectionNotice
                rejections={attachmentRejections}
                onDismiss={onDismissAttachmentRejections}
              />
              {hasAttachments && (
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="flex flex-wrap gap-2">
                    {pastedTexts.map((pasted, index) => (
                      <PastedTextAttachment
                        key={pasted.id}
                        text={pasted.text}
                        fileName={pastedTextFileName(index)}
                        onChange={(text) => onChangePastedText(pasted.id, text)}
                        onRemove={() => onRemovePastedText(pasted.id)}
                        upload={attachmentUploads?.get(pasted.id)}
                        onRetryUpload={onRetryAttachmentUpload}
                      />
                    ))}
                    {attachedFiles.map((file, index) => (
                      <ComposerAttachment
                        key={`${file.name}-${file.lastModified}-${index}`}
                        file={file}
                        onRemove={() => onRemoveAttachment(index)}
                        upload={attachmentUploads?.get(file)}
                        onRetryUpload={onRetryAttachmentUpload}
                      />
                    ))}
                  </div>
                </div>
              )}
            </PromptInputHeader>
          )}

          <input {...getInputProps()} />

          <PromptInputBody>
            <div ref={inputHighlightRef} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
              <div className={`chat-input-placeholder block w-full whitespace-pre-wrap break-words py-2 pl-4 ${showsSendMenu ? 'pr-20' : 'pr-12'} text-sm leading-6 text-transparent`}>
                {renderInputWithMentions(input)}
              </div>
            </div>

            <PromptInputTextarea
              ref={textareaRef}
              dir="auto"
              value={input}
              onChange={onInputChange}
              onClick={onTextareaClick}
              onKeyDown={onTextareaKeyDown}
              onPaste={onTextareaPaste}
              onScroll={(event) => onTextareaScrollSync(event.target as HTMLTextAreaElement)}
              onFocus={() => onInputFocusChange?.(true)}
              onBlur={() => onInputFocusChange?.(false)}
              onInput={onTextareaInput}
              placeholder={composerPlaceholder}
              // One line when empty, like Claude Code; it still grows as you type.
              rows={1}
              // Room for the send button, and the send-options caret beside it while a reply runs.
              className={showsSendMenu ? 'pr-20' : 'pr-12'}
            />
        </PromptInputBody>

            {showsSendMenu && (
              <ComposerSendMenu
                state={isLoading ? 'responding' : 'background'}
                hasInput={hasAnyInput}
                hasText={Boolean(input.trim())}
                canAbortSession={canAbortSession}
                stopUnavailableLabel={stopUnavailableLabel}
                supportsSideQuestions={supportsSideQuestions}
                supportsSteering={supportsSteering}
                enterReachesRunningTurn={enterReachesRunningTurn}
                providerLabel={providerLabel}
                // With combining off, Queue already sends each message as its own turn.
                offersQueueSeparately={combineQueuedMessages}
                enterQueuesSeparately={enterQueuesSeparately}
                sendByCtrlEnter={sendByCtrlEnter}
                className="absolute bottom-1 right-10"
                onSelect={(choice) => {
                  if (choice === 'stop') {
                    onAbortSession();
                    return;
                  }
                  onSendMenuChoice?.(choice);
                }}
              />
            )}

            <PromptInputSubmit
              onClick={
                isTranscribing
                  ? undefined
                  : canQueueDraft
                    ? (e: MouseEvent<HTMLButtonElement>) => {
                        e.preventDefault();
                        onSubmit(e);
                      }
                    : isLoading && !isRecording
                      ? onAbortSession
                      : isRecording
                        ? (e: MouseEvent<HTMLButtonElement>) => {
                            e.preventDefault();
                            voiceStop({ send: true });
                          }
                        : undefined
              }
              disabled={
                // Transcribing shows a spinner, but it is not a turn: disable
                // the button so a tap cannot reach `onAbortSession` and end an
                // unrelated in-flight turn.
                isTranscribing
                  ? true
                  : isLoading
                    // With an empty composer this button is the one-tap Stop,
                    // so it disables on `canAbortSession` like the send menu's
                    // Stop row does; queueing and voice-stop always work.
                    ? !canQueueDraft && !isRecording && !canAbortSession
                    : isRecording
                      ? false
                      : !hasAnyInput
              }
              aria-label={submitAriaLabel}
              title={submitAriaLabel}
              className="absolute bottom-1 right-1.5 h-8 w-8 rounded-full bg-transparent text-foreground shadow-none hover:bg-accent disabled:text-muted-foreground"
            >
              {isTranscribing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : canQueueDraft ? (
                <ArrowUpIcon className="motion-chip h-4 w-4" />
              ) : undefined}
            </PromptInputSubmit>
          </div>

        <PromptInputFooter className="flex-wrap gap-y-1 border-t-0 px-1 pb-0 pt-1.5">
          <PromptInputTools className="min-w-0">
            <PromptInputButton
              tooltip={{ content: t('input.attachFiles') }}
              onClick={openAttachmentPicker}
              aria-label={t('input.attachFiles')}
            >
              <PlusIcon />
            </PromptInputButton>

            {onVoiceTranscript && voiceAvailable && (
              <VoiceInputButton state={voiceState} onToggle={voiceToggle} errorMsg={voiceError} />
            )}

            {projectId && onInsertText && (
              <PromptPresetMenu
                projectId={projectId}
                hasMessage={Boolean(input.trim())}
                readMessage={readComposerMessage}
                onInsert={onInsertText}
              />
            )}

            <ComposerPermissionMenu
              permissionMode={permissionMode}
              permissionModes={availablePermissionModes}
              onSelectPermissionMode={onSelectPermissionMode}
              provider={provider}
              providerLabel={providerLabel}
            />


          </PromptInputTools>

          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
            {exportControl}

            <ScheduleMessagePopover
              hasMessage={Boolean(input.trim()) || pastedTexts.length > 0}
              isNewChat={isNewChat}
              onSchedule={onScheduleMessage}
              onScheduleRepeat={onScheduleRepeat}
              onShowSchedules={onShowSchedules}
              scheduleCount={scheduleCount}
            />

            <ComposerModelMenu
              provider={provider}
              providerLabel={providerLabel}
              effort={effort}
              effortOptions={availableEffortOptions}
              onSelectEffort={onSelectEffort}
              model={model}
              modelOptions={availableModelOptions}
              onSelectModel={onSelectModel}
              modelsLoading={modelsLoading}
            />

            {/* Clearing sits beside the context ring it empties. */}
            {onClearContext && (
              <PromptInputButton
                tooltip={{ content: t('misc.clearContext') }}
                onClick={onClearContext}
                // A running turn is still writing to the context being cleared.
                disabled={isLoading}
                aria-label={t('misc.clearContext')}
              >
                <EraserIcon />
              </PromptInputButton>
            )}

            {/* Context use, after the model as in Claude Code. */}
            <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />


          </div>

          {effortQueueNote && (
            // By the effort chip, on every screen size: the reason Enter
            // queues, which the session itself does not show.
            <div
              data-testid="composer-effort-queue-note"
              className="order-last basis-full px-2 text-right text-[11px] leading-4 text-muted-foreground"
            >
              {effortQueueNote}
            </div>
          )}
          {permissionModeQueueNote && (
            <div
              data-testid="composer-permission-mode-queue-note"
              className="order-last basis-full px-2 text-right text-[11px] leading-4 text-muted-foreground"
            >
              {permissionModeQueueNote}
            </div>
          )}
          {unreadResultsNote && (
            <div
              role="status"
              data-testid="composer-unread-results-note"
              className="order-last basis-full px-2 text-right text-[11px] leading-4 text-muted-foreground"
            >
              {unreadResultsNote}
            </div>
          )}

          {/* The keyboard-help line is hidden in this fork; only the queue
              hint shown while a reply is running, or while Enter queues
              behind background work, remains. */}
          {canQueueDraft && (
            <div className="order-last hidden basis-full px-2 text-center text-xs leading-4 text-muted-foreground/50 touch:!hidden lg:block">
              {submitHint}
            </div>
          )}
        </PromptInputFooter>
      </PromptInput>
      </div>}
    </div>
  );
}
