import { memo, useMemo } from 'react';
import type { ReactNode } from 'react';

import type { ChatMessage } from '@/shared/types';
import { cn } from '@/shared/utils';

type MessageTimestamp = ChatMessage['timestamp'] | null | undefined;

type MessageTimeProps = {
  /** When the row happened: a reply's or notice's own time, a tool call's start. */
  timestamp: MessageTimestamp;
  /**
   * The time of the last of several rows this one stands for (a collapsed
   * group of commands). Only the tooltip uses it, to give the whole span.
   */
  endTimestamp?: MessageTimestamp;
  className?: string;
};

type FormattedMessageTime = {
  /** The time as the user's bubble has always shown it, seconds included. */
  full: string;
  /** Hours and minutes, for phone widths where the seconds cost a row its room. */
  short: string;
  /** Date and time, for the tooltip: the transcript itself never says which day. */
  tooltip: string;
  iso: string;
};

/**
 * A row's time in milliseconds, or null when it has none to show. A missing
 * or unreadable stamp must draw nothing rather than "Invalid Date" or the
 * epoch (`new Date(null)`), and is never replaced by the time of rendering.
 */
function readTimestamp(timestamp: MessageTimestamp): number | null {
  if (timestamp === null || timestamp === undefined || timestamp === '') {
    return null;
  }
  const time = timestamp instanceof Date
    ? timestamp.getTime()
    : typeof timestamp === 'number'
      ? timestamp
      : Date.parse(timestamp);
  return Number.isFinite(time) && time > 0 ? time : null;
}

function formatTooltip(time: number): string {
  return new Date(time).toLocaleString([], { dateStyle: 'full', timeStyle: 'medium' });
}

function formatMessageTime(time: number, endTime: number | null): FormattedMessageTime {
  const date = new Date(time);
  const tooltip = endTime !== null && endTime !== time
    ? `${formatTooltip(time)} – ${formatTooltip(endTime)}`
    : formatTooltip(time);
  return {
    full: date.toLocaleTimeString(),
    short: date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
    tooltip,
    iso: date.toISOString(),
  };
}

/**
 * Used by chat's MessageComponent (user bubbles, agent replies, tool and
 * thinking rows, notices), ToolGroupContainer (a command group's header) and,
 * through RowWithTime, SubagentTimeline (each step of an agent's card), so every transcript row states when it happened in one muted style, with
 * the full date and time on hover.
 *
 * Formatted once per timestamp and memoized, so a stream tick that re-renders
 * a row does not format its time again; nothing here ticks on its own.
 */
export const MessageTime = memo(function MessageTime({ timestamp, endTimestamp, className }: MessageTimeProps) {
  const time = readTimestamp(timestamp);
  const endTime = readTimestamp(endTimestamp);
  const formatted = useMemo(
    () => (time === null ? null : formatMessageTime(time, endTime)),
    [time, endTime],
  );

  if (!formatted) {
    return null;
  }

  return (
    <time
      dateTime={formatted.iso}
      title={formatted.tooltip}
      className={cn('whitespace-nowrap text-xs tabular-nums text-muted-foreground', className)}
    >
      <span className="sm:hidden">{formatted.short}</span>
      <span className="hidden sm:inline">{formatted.full}</span>
    </time>
  );
});

/**
 * Used by chat's MessageComponent (tool calls, subagent and workflow cards,
 * thinking, CloudCLI's notices) and SubagentTimeline (an agent's steps) to put
 * a row's time beside the row's first line, where it adds no height: a footer
 * line under every tool row would double a command list's length.
 */
export function RowWithTime({ timestamp, offsetClassName, children }: {
  timestamp: MessageTimestamp;
  /** Top margin that lines the time up with the row's header (see getToolTimeOffsetClassName). */
  offsetClassName: string;
  children: ReactNode;
}) {
  return (
    <div className="flex w-full items-start gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      <MessageTime timestamp={timestamp} className={cn('flex-shrink-0', offsetClassName)} />
    </div>
  );
}
