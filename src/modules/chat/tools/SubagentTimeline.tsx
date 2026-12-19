import { memo, useState } from 'react';
import { Brain, MessageSquareText } from 'lucide-react';

import type { DiffLine, Project, SubagentActivity } from '@/shared/types';
import { cn } from '@/shared/utils';
import { DisclosureBody } from '@/shared/ui';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { getToolTimeOffsetClassName } from '@/modules/chat/tools/configs/toolConfigs';
import { RowWithTime } from '@/modules/chat/transcript/MessageTime';

type SubagentTimelineProps = {
  activity: SubagentActivity[];
  /** Total entries the agent recorded, which exceeds `activity` when a long run was truncated for transport. */
  activityCount?: number;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

/**
 * How many timeline entries are drawn before the "show more" step. A single
 * entry can expand into a diff viewer, so an agent with a long run would
 * otherwise mount hundreds of tool renderers the moment it is opened.
 */
const INITIALLY_RENDERED_ACTIVITIES = 25;

/** How many more entries each "show more" step draws. */
const SHOW_MORE_STEP = INITIALLY_RENDERED_ACTIVITIES * 4;

/** One prose or reasoning entry from the agent's own narration. */
const SubagentNote = memo(({ activity }: { activity: SubagentActivity }) => {
  const isThinking = activity.kind === 'thinking';
  const Icon = isThinking ? Brain : MessageSquareText;

  return (
    <div className="flex gap-2 py-1">
      <Icon className={cn('mt-0.5 h-3 w-3 flex-shrink-0', isThinking ? 'text-muted-foreground/50' : 'text-muted-foreground/70')} />
      <div
        className={cn(
          'min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed',
          isThinking ? 'italic text-muted-foreground/70' : 'text-muted-foreground',
        )}
      >
        {activity.content}
      </div>
    </div>
  );
});
SubagentNote.displayName = 'SubagentNote';

/**
 * Rendered by SubagentPanel and WorkflowPanel for an agent's recorded
 * timeline — tool calls through the same router the main thread uses, prose
 * and reasoning as notes — with a "show more" step for long runs and a note
 * for the entries the backend left out of a truncated one.
 *
 * Only mount it while its panel is open: a run of a hundred tools is a
 * hundred tool renderers.
 */
export const SubagentTimeline = memo(({ activity, activityCount, onFileOpen, createDiff, selectedProject }: SubagentTimelineProps) => {
  const isExporting = useIsExportingTranscript();
  // Raised by the "show more" step so a long run can be inspected in full
  // without paying for it up front.
  const [renderLimit, setRenderLimit] = useState(INITIALLY_RENDERED_ACTIVITIES);
  const effectiveRenderLimit = isExporting ? Number.POSITIVE_INFINITY : renderLimit;

  // The backend truncates very long timelines for transport; say so rather
  // than implying the agent stopped where the list does.
  const untransmittedCount = Math.max(0, (activityCount ?? activity.length) - activity.length);
  const visibleEntries = activity.slice(0, effectiveRenderLimit);
  const hiddenCount = activity.length - visibleEntries.length;

  // Each step carries its time beside it, as the session's own rows do; a
  // step the provider recorded no time for (agy's replay) shows none.
  const renderEntry = (entry: SubagentActivity, index: number) => (
    entry.kind === 'tool' ? (
      <RowWithTime
        key={entry.toolId ?? `activity-${index}`}
        timestamp={entry.timestamp}
        offsetClassName={getToolTimeOffsetClassName(entry.toolName)}
      >
        {/* Rendered through the same router the main thread uses, so a
            subagent's shell command or diff looks exactly like one the
            top-level agent ran. */}
        <ToolRenderer
          toolName={entry.toolName || 'UnknownTool'}
          toolInput={entry.toolInput}
          toolResult={entry.toolResult}
          toolId={entry.toolId}
          mode="input"
          onFileOpen={onFileOpen}
          createDiff={createDiff}
          selectedProject={selectedProject}
        />
      </RowWithTime>
    ) : (
      <RowWithTime key={`activity-${index}`} timestamp={entry.timestamp} offsetClassName="mt-1.5">
        <SubagentNote activity={entry} />
      </RowWithTime>
    )
  );

  // The entries each "show more" step revealed, batch by batch: a batch
  // arrives with the transcript's disclosure motion when the step mounts it,
  // as a group of commands does when it is opened. An export has no steps.
  const revealedBatchStarts: number[] = [];
  if (!isExporting) {
    for (let start = INITIALLY_RENDERED_ACTIVITIES; start < visibleEntries.length; start += SHOW_MORE_STEP) {
      revealedBatchStarts.push(start);
    }
  }
  const firstBatchEnd = revealedBatchStarts[0] ?? visibleEntries.length;

  return (
    <>
      {visibleEntries.length > 0 && (
        <div className="border-l border-border/60 pl-2">
          {visibleEntries.slice(0, firstBatchEnd).map(renderEntry)}
          {revealedBatchStarts.map((start) => (
            <DisclosureBody key={start} open appear>
              {visibleEntries.slice(start, start + SHOW_MORE_STEP).map((entry, offset) => renderEntry(entry, start + offset))}
            </DisclosureBody>
          ))}
        </div>
      )}

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setRenderLimit((previous) => previous + SHOW_MORE_STEP)}
          className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          Show {hiddenCount} more {hiddenCount === 1 ? 'step' : 'steps'}
        </button>
      )}

      {untransmittedCount > 0 && hiddenCount === 0 && (
        <div className="text-[11px] text-muted-foreground/60">
          {untransmittedCount} earlier {untransmittedCount === 1 ? 'step is' : 'steps are'} not included
        </div>
      )}
    </>
  );
});
SubagentTimeline.displayName = 'SubagentTimeline';
