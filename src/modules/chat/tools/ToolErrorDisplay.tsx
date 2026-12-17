import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';

import { cn } from '@/shared/utils';
import { DisclosureBody } from '@/shared/ui';
import { Markdown } from '@/modules/chat/transcript/Markdown';

type ToolErrorDisplayProps = {
  /** Full error text; rendered as markdown when expanded. */
  content: string;
  /** Localized "Error" label shown in the header. */
  label: string;
  /**
   * The call was stopped by the user rather than failing: the row keeps its
   * shape but drops the red, as nothing went wrong.
   */
  stopped?: boolean;
};

/**
 * Collapsed-by-default error row for non-Bash tool results, matching the
 * command-row (`BashCommandDisplay`) look: a compact header with a chevron
 * and a one-line preview that expands to the full error content. Errors are
 * signalled by the red styling — the details stay one click away.
 *
 * Rendered by chat's MessageComponent for failed tool results, and for the
 * result of a call the user stopped (neutral rather than red).
 */
export const ToolErrorDisplay: React.FC<ToolErrorDisplayProps> = ({ content, label, stopped = false }) => {
  const trimmedContent = content.trim();
  const hasContent = trimmedContent.length > 0;
  const [open, setOpen] = useState(false);

  const toggle = () => {
    if (hasContent) {
      setOpen((prev) => !prev);
    }
  };

  return (
    <div
      className={cn(
        'mt-2 overflow-hidden rounded-lg border transition-all duration-200',
        stopped ? 'border-border/60 bg-muted/30' : 'border-red-500/30 bg-red-50/50 dark:bg-red-950/10',
        open && 'shadow-sm',
      )}
    >
      <div
        role={hasContent ? 'button' : undefined}
        tabIndex={hasContent ? 0 : undefined}
        aria-expanded={hasContent ? open : undefined}
        onClick={toggle}
        onKeyDown={(event) => {
          if (hasContent && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            toggle();
          }
        }}
        className={cn(
          'flex items-center gap-2 px-2.5 py-1.5 outline-none',
          hasContent && 'cursor-pointer focus-visible:ring-1 focus-visible:ring-ring',
        )}
      >
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 flex-shrink-0 transition-transform duration-200',
            stopped ? 'text-muted-foreground' : 'text-red-500/70 dark:text-red-400/70',
            open && 'rotate-90',
            !hasContent && 'opacity-0',
          )}
        />
        <svg
          className={cn('h-3.5 w-3.5 flex-shrink-0', stopped ? 'text-muted-foreground' : 'text-red-500 dark:text-red-400')}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
        <span className={cn('flex-shrink-0 text-xs font-medium', stopped ? 'text-muted-foreground' : 'text-red-700 dark:text-red-300')}>{label}</span>
        {!open && hasContent && (
          /* Not a <code>/<pre> tag: the global `.chat-message code` rule forces
             `white-space: pre-wrap !important`, which would defeat `truncate`. */
          <span className={cn('min-w-0 flex-1 truncate text-xs', stopped ? 'text-muted-foreground' : 'text-red-900/70 dark:text-red-100/70')}>
            {trimmedContent}
          </span>
        )}
      </div>

      <DisclosureBody
        open={open && hasContent}
        className={cn('border-t px-3 py-2 text-sm', stopped ? 'border-border/60 text-foreground' : 'border-red-500/20 text-red-900 dark:text-red-100')}
      >
        <Markdown className={cn('prose prose-sm max-w-none font-serif dark:prose-invert', !stopped && 'prose-red')}>
          {trimmedContent}
        </Markdown>
      </DisclosureBody>
    </div>
  );
};
