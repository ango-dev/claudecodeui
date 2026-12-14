import { isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import type { MessageListItem } from '@/modules/chat/utils/toolGrouping';

/**
 * How many of a transcript's newest rows ChatMessagesPane mounts with real
 * content on the first commit; the rest start as LazyMessageRow placeholders
 * and mount once the lazy-row observer reports them near the viewport.
 */

/**
 * The most of the newest rows that mount with real content on the first
 * commit, before the lazy-row observer has had a chance to report what is
 * actually near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;
/**
 * The fewest of them, whatever their estimate: a turn's prompt and reply
 * with a few tool rows.
 */
const MIN_INITIAL_MOUNTED_TAIL_ROWS = 3;
/**
 * How much of the window the rows mounted on the first commit must cover, by
 * the low estimate below. The rest of the observer's band mounts a frame
 * later, above the viewport where nothing is seen to change.
 */
const INITIAL_MOUNT_COVERAGE_SCREENS = 1.5;
/** The least height a row of one line takes (a tool row, a one-line prompt). */
const MIN_ROW_HEIGHT_PX = 28;
/** The least height of each further line of a message's text. */
const MIN_LINE_HEIGHT_PX = 18;
/** More characters than the widest transcript column fits on one line, so lines are undercounted. */
const MAX_CHARS_PER_LINE = 140;

/**
 * A height the row cannot be shorter than once rendered, from its text alone.
 * It deliberately errs low: a low guess mounts one row too many, while a high
 * one would leave a placeholder in view for a frame.
 */
const estimateMinimumRowHeight = (item: MessageListItem, showThinking: boolean): number => {
  if (isToolGroupItem(item)) {
    // A collapsed group is one summary line.
    return MIN_ROW_HEIGHT_PX;
  }
  if (item.isThinking && !showThinking) {
    return 0;
  }
  if (item.isToolUse) {
    return MIN_ROW_HEIGHT_PX;
  }
  const text = typeof item.content === 'string' ? item.content : '';
  let extraLines = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const lineEnd = text.indexOf('\n', lineStart);
    const lineLength = (lineEnd === -1 ? text.length : lineEnd) - lineStart;
    // Blank lines count for nothing: markdown folds runs of them into one gap.
    extraLines += Math.ceil(lineLength / MAX_CHARS_PER_LINE);
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }
  return MIN_ROW_HEIGHT_PX + Math.max(0, extraLines - 1) * MIN_LINE_HEIGHT_PX;
};

/**
 * How many of the newest rows to mount on the first commit: enough, by their
 * low height estimate, to fill the window more than once over, between
 * MIN_INITIAL_MOUNTED_TAIL_ROWS and INITIAL_MOUNTED_TAIL_ROWS. Opening a
 * session whose last replies are long (code, tables) used to render all 30
 * of them, parse and highlight included, only for the observer to unmount
 * most again a frame later as being far above the viewport.
 *
 * Used by ChatMessagesPane to pick which rows start with real content.
 * `viewportHeight` is the window's height, which the transcript never exceeds.
 */
export const countInitiallyMountedTailRows = (
  rows: MessageListItem[],
  showThinking: boolean,
  viewportHeight: number,
): number => {
  const coverageTarget = viewportHeight * INITIAL_MOUNT_COVERAGE_SCREENS;
  let covered = 0;
  let count = 0;
  for (let index = rows.length - 1; index >= 0 && count < INITIAL_MOUNTED_TAIL_ROWS; index -= 1) {
    if (count >= MIN_INITIAL_MOUNTED_TAIL_ROWS && covered >= coverageTarget) {
      break;
    }
    covered += estimateMinimumRowHeight(rows[index], showThinking);
    count += 1;
  }
  return count;
};
