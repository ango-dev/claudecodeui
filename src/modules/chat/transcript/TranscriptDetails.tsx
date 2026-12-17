import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui';
import { cn } from '@/shared/utils';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';

type TranscriptDetailsProps = {
  /** What the closed disclosure says. */
  summary: ReactNode;
  /** Classes for the summary line. */
  summaryClassName?: string;
  /** Classes for the disclosure as a whole. */
  className?: string;
  defaultOpen?: boolean;
  children: ReactNode;
};

/**
 * A `<details>` for the transcript: a summary line that opens to more.
 *
 * On screen it is the shared Collapsible, so it opens and closes with the
 * same motion as every other disclosure in the transcript; a native
 * `<details>` snaps, and its content cannot be faded out before it goes. In
 * an export it is a real `<details>`, as before: the file has no script, and
 * a native one is the only disclosure it can still open.
 *
 * Used by chat's MessageComponent for a compaction's summary, by
 * WorkflowPanel for a run's result and script, and by PermissionRequestsBanner
 * for the input of a tool awaiting approval.
 */
export function TranscriptDetails({ summary, summaryClassName, className, defaultOpen = false, children }: TranscriptDetailsProps) {
  const isExporting = useIsExportingTranscript();

  if (isExporting) {
    return (
      <details open={defaultOpen || undefined} className={className}>
        <summary className={cn('cursor-pointer', summaryClassName)}>{summary}</summary>
        {children}
      </details>
    );
  }

  return (
    <Collapsible defaultOpen={defaultOpen} className={cn('group/details', className)}>
      <CollapsibleTrigger className={cn('flex w-full items-center gap-1 text-left', summaryClassName)}>
        <ChevronRight
          className="h-3 w-3 flex-shrink-0 transition-transform duration-150 group-data-[state=open]/details:rotate-90"
          aria-hidden
        />
        {summary}
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}
