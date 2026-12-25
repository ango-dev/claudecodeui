import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronUpIcon } from 'lucide-react';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import { Button } from '@/shared/ui/Button';
import { cn } from '@/shared/utils';
import {
  ComposerMenuItem,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/modules/chat/composer/ComposerMenuPrimitives';

const isApplePlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

// Same symbol the OS shows on its own menus; no textual word to translate, so
// this stays out of i18n (unlike the row's label and description).
const SIDE_QUESTION_SHORTCUT = isApplePlatform ? '⌥↵' : 'Alt+↵';

export type ComposerSendMenuState = 'responding' | 'background';
export type ComposerSendMenuChoice = 'queue' | 'queueSeparately' | 'steer' | 'sideQuestion' | 'stop' | 'send';

type ComposerSendMenuProps = {
  /** Whether a turn is still being written, or only background work runs that sending now would stop. */
  state: ComposerSendMenuState;
  /** Queue and Send anyway need text or an attachment; Stop never does. */
  hasInput: boolean;
  /** Side question cannot carry attachments, so it needs non-whitespace text on its own; defaults to `hasInput` so existing callers and tests, which never had attachment-only input, keep working. */
  hasText?: boolean;
  /** Whether the viewed session can currently be interrupted. Only gates the Stop row (`state === 'responding'`); "Send anyway" interrupts no turn (it stops background work, which needs no interruptible turn), so it keeps the background-state rule regardless. Defaults to true so existing callers and tests, which never had a non-interruptible turn, keep working. */
  canAbortSession?: boolean;
  /** Why Stop is unavailable while `canAbortSession` is false, shown as the Stop row's description in place of what Stop does. */
  stopUnavailableLabel?: string | null;
  /** False until the capability matrix has loaded, or for a provider it does not list; the side-question row is left out rather than offered and then refused. */
  supportsSideQuestions?: boolean;
  /** Same gate for queueing into the turn being written, which the provider's agent then reads at its next step. Only `responding` has such a turn, so it never shows for background work. */
  supportsSteering?: boolean;
  /** Whether Enter hands the message to the running turn right now, which puts the Enter hint on that row. */
  enterReachesRunningTurn?: boolean;
  /** The provider's display name, e.g. "Claude". */
  providerLabel?: string;
  /** Whether to offer "Queue separately" beside Queue: only while queued messages are combined, since with combining off Queue already sends each message as its own turn. Defaults to false so callers that never combine are unchanged. */
  offersQueueSeparately?: boolean;
  /** The composer holds a message pulled back from one queued separately, so Enter queues it separately: the Enter hint moves from Queue to Queue separately. */
  enterQueuesSeparately?: boolean;
  /** Mirrors the composer's "send with Ctrl+Enter" setting, so Queue's hint names the key that actually sends; defaults to false, Enter-to-send, like the composer's own default. */
  sendByCtrlEnter?: boolean;
  /** Placement of the trigger; the composer sets it beside the send button inside the message box. */
  className?: string;
  onSelect: (choice: ComposerSendMenuChoice) => void;
};

/**
 * One `<kbd>` styling, shared by every row's hint instead of repeated three
 * times: hidden unless the pointer is fine and can hover, same as the
 * side-question hint had before the other rows got one.
 */
function ShortcutHint({ children }: { children: string }) {
  return (
    <kbd className="hidden rounded border border-border/60 px-1 text-[10px] text-muted-foreground/70 [@media(hover:hover)_and_(pointer:fine)]:inline-block">
      {children}
    </kbd>
  );
}

/**
 * Rendered by chat's ChatComposer as a caret beside the send button while
 * there is something to send and the button and Enter queue it: while a turn
 * is written (`responding`; the agent reads it at its next step when the
 * provider supports that, else when the turn ends), or while the session's background work runs and
 * sending now would stop it (`background`). The caret offers the other ways
 * to send — among them, while queued messages are combined, queueing this one
 * as a message of its own. The destructive choice (Stop, or Send anyway, which
 * sends now and stops the background work) is last and red, so a tap on the
 * first row can never stop or override anything.
 */
export default function ComposerSendMenu({ state, hasInput, hasText = hasInput, supportsSideQuestions = false, supportsSteering = false, enterReachesRunningTurn = false, providerLabel = 'The agent', offersQueueSeparately = false, enterQueuesSeparately = false, canAbortSession = true, stopUnavailableLabel = null, sendByCtrlEnter = false, className, onSelect }: ComposerSendMenuProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  const triggerLabel = t('sendMenu.trigger', { defaultValue: 'Send options' });
  const select = (choice: ComposerSendMenuChoice) => {
    setIsOpen(false);
    onSelect(choice);
  };

  const lastLabel = state === 'responding'
    ? t('sendMenu.stop.label', { defaultValue: 'Stop' })
    : t('sendMenu.sendAnyway.label', { defaultValue: 'Send anyway' });
  const lastDescription = state === 'responding'
    ? (!canAbortSession && stopUnavailableLabel) || t('sendMenu.stop.description', { defaultValue: 'End the response being written' })
    : t('sendMenu.sendAnyway.description', { defaultValue: 'Send now; this stops the background work' });
  const lastChoice: ComposerSendMenuChoice = state === 'responding' ? 'stop' : 'send';
  const queueDescription = state === 'responding'
    ? t('sendMenu.queue.descriptionResponding', { defaultValue: 'Send when this turn ends' })
    : t('sendMenu.queue.descriptionBackground', { defaultValue: 'Send when the background work ends' });
  const queueSeparatelyDescription = state === 'responding'
    ? t('sendMenu.queueSeparately.description', { defaultValue: 'Send as its own message when this turn ends' })
    : t('sendMenu.queueSeparately.descriptionBackground', { defaultValue: 'Send as its own message when the background work ends' });
  // Enter queues in both states (the menu is only shown while it does).
  const enterShortcut = sendByCtrlEnter ? (isApplePlatform ? '⌘↵' : 'Ctrl+↵') : '↵';
  // The hint goes on whichever queue row Enter does right now.
  const separateShortcutShown = offersQueueSeparately && enterQueuesSeparately;
  const queueShortcut = separateShortcutShown || enterReachesRunningTurn ? null : enterShortcut;
  // With a turn to read it, "Queue" is the row the agent picks up at its next
  // step, and waiting for the turn's end is a row of its own.
  const queuesIntoTurn = state === 'responding' && supportsSteering;
  const queueSeparatelyShortcut = separateShortcutShown ? enterShortcut : null;
  // Esc stops a running turn; Send anyway has no key, on purpose.
  const lastShortcut = state === 'responding' ? 'esc' : null;

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={triggerLabel}
        title={triggerLabel}
        // The send button's quiet look: no fill, a round hover, muted until used.
        className={cn(
          'h-8 w-8 shrink-0 rounded-full bg-transparent text-muted-foreground shadow-none hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground',
          className,
        )}
      >
        <ChevronUpIcon className="h-4 w-4" />
      </Button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={triggerLabel}>
          {queuesIntoTurn && (
            <ComposerMenuItem
              disabled={!hasInput}
              isSelected={false}
              role="menuitem"
              label={t('sendMenu.queue.label', { defaultValue: 'Queue' })}
              description={t('sendMenu.queue.descriptionIntoTurn', { provider: providerLabel, defaultValue: '{{provider}} reads it at its next step' })}
              trailing={enterReachesRunningTurn ? <ShortcutHint>{enterShortcut}</ShortcutHint> : undefined}
              onSelect={() => select('steer')}
            />
          )}
          <ComposerMenuItem
            disabled={!hasInput}
            isSelected={false}
            role="menuitem"
            label={queuesIntoTurn
              ? t('sendMenu.afterTurn.label', { defaultValue: 'After this turn' })
              : t('sendMenu.queue.label', { defaultValue: 'Queue' })}
            description={queueDescription}
            trailing={queueShortcut ? <ShortcutHint>{queueShortcut}</ShortcutHint> : undefined}
            onSelect={() => select('queue')}
          />
          {offersQueueSeparately && (
            // Right under Queue, which it differs from only in that this
            // message is never merged with the queued messages around it.
            <ComposerMenuItem
              disabled={!hasInput}
              isSelected={false}
              role="menuitem"
              label={t('sendMenu.queueSeparately.label', { defaultValue: 'Queue separately' })}
              description={queueSeparatelyDescription}
              trailing={queueSeparatelyShortcut ? <ShortcutHint>{queueSeparatelyShortcut}</ShortcutHint> : undefined}
              onSelect={() => select('queueSeparately')}
            />
          )}
          {supportsSideQuestions && (
            <ComposerMenuItem
              disabled={!hasText}
              isSelected={false}
              role="menuitem"
              label={t('sendMenu.sideQuestion.label', { defaultValue: 'Side question' })}
              description={t('sendMenu.sideQuestion.description', { defaultValue: 'Ask on the side now; the session never sees it' })}
              trailing={<ShortcutHint>{SIDE_QUESTION_SHORTCUT}</ShortcutHint>}
              onSelect={() => select('sideQuestion')}
            />
          )}
          <ComposerMenuSeparator />
          <ComposerMenuItem
            // Background state keeps its own input-only rule: "Send anyway"
            // interrupts no turn. Only Stop (`responding`) depends on
            // whether the session can actually be interrupted — matching the
            // activity indicator's own Stop button, which hides for the same
            // `canInterrupt: false` case.
            disabled={state === 'background' ? !hasInput : !canAbortSession}
            isSelected={false}
            role="menuitem"
            label={lastLabel}
            description={lastDescription}
            trailing={lastShortcut ? <ShortcutHint>{lastShortcut}</ShortcutHint> : undefined}
            onSelect={() => select(lastChoice)}
            destructive
          />
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}
