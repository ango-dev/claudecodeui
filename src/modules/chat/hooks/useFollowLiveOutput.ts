import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/** Within this distance of the bottom the reader is following the conversation. */
const NEAR_BOTTOM_PX = 50;
/** Resting on the bottom edge: offsets are fractional on scaled displays, so never an exact zero. */
const BOTTOM_REST_TOLERANCE_PX = 2;
/**
 * How long after a turn ends its output may still be growing on screen: the
 * end of a reply is revealed over about a second after it arrives.
 */
const FOLLOW_AFTER_TURN_MS = 2000;

/**
 * Keeps the transcript at the bottom while a reply grows there, for a reader
 * who was at the bottom.
 *
 * Used by ChatMessagesPane. The chat state scrolls down when a row is added,
 * but a reply being written or revealed grows inside its row, many times a
 * second, and nothing followed that: the text ran off under the composer.
 * While a turn is running (and for a moment after), a reader who was within
 * NEAR_BOTTOM_PX of the bottom is put back there whenever the transcript
 * grows.
 *
 * That happens in the same task as the DOM change that grew it (a mutation
 * observer's callback runs before the task ends), not a frame later: a scroll
 * event still queued from the last move is then never handled with new text
 * already laid out below the viewport, which would read as "the reader is no
 * longer at the bottom" to every scroll handler, this one's included, and
 * end the following mid-reply. Growth with no DOM change behind it (an image
 * loading, a font arriving) is caught by a resize observer a frame later.
 *
 * Whether the reader was at the bottom is recorded on every scroll, never
 * worked out after the fact, so growth alone cannot un-pin the transcript.
 * Any move up off the bottom edge ends the following, however small: the
 * transcript is put back many times a second, so a slow drag never gets
 * NEAR_BOTTOM_PX away between two of those. Coming back down resumes it. Nothing is followed while no turn
 * is running: content the reader opens at the bottom (a tool card, a details
 * block) must not pull the page away from where they clicked.
 */
export function useFollowLiveOutput(
  scrollContainerRef: RefObject<HTMLDivElement>,
  contentRef: RefObject<HTMLDivElement>,
  isProcessing: boolean,
) {
  // When following stops: never while a turn runs, a moment after it ends.
  const followUntilRef = useRef(0);
  useEffect(() => {
    followUntilRef.current = isProcessing ? Number.POSITIVE_INFINITY : performance.now() + FOLLOW_AFTER_TURN_MS;
  }, [isProcessing]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    const content = contentRef.current;
    if (!container || !content || typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') {
      return undefined;
    }

    const distanceFromBottom = () => container.scrollHeight - container.scrollTop - container.clientHeight;
    let wasNearBottom = distanceFromBottom() < NEAR_BOTTOM_PX;
    // The transcript's height when the position was last recorded. The rows'
    // own height, not the scroller's: every change of it reaches followGrowth.
    let measuredHeight = content.offsetHeight;
    let recordedTop = container.scrollTop;
    const recordPosition = () => {
      const movedUp = container.scrollTop < recordedTop;
      const movedDown = container.scrollTop > recordedTop;
      // Nothing moved, or only the rows did: the reader's choice stands.
      const mayFollow = movedDown || (wasNearBottom && !movedUp);
      wasNearBottom = distanceFromBottom() < (mayFollow ? NEAR_BOTTOM_PX : BOTTOM_REST_TOLERANCE_PX);
      recordedTop = container.scrollTop;
      measuredHeight = content.offsetHeight;
    };
    const handleScroll = () => {
      // A scroll reported after the transcript grew, but before that growth
      // was followed, says nothing about where the reader chose to be.
      if (content.offsetHeight === measuredHeight) {
        recordPosition();
      }
    };

    const followGrowth = () => {
      const height = content.offsetHeight;
      // A hidden Chat tab measures as zero; that says nothing about the rows.
      if (container.clientHeight === 0 || height === measuredHeight) {
        return;
      }
      if (height > measuredHeight && wasNearBottom && performance.now() <= followUntilRef.current) {
        container.scrollTop = container.scrollHeight;
        recordedTop = container.scrollTop;
        measuredHeight = height;
        return;
      }
      recordPosition();
    };

    const mutationObserver = new MutationObserver(followGrowth);
    const resizeObserver = new ResizeObserver(followGrowth);

    container.addEventListener('scroll', handleScroll, { passive: true });
    mutationObserver.observe(content, { childList: true, subtree: true, characterData: true });
    resizeObserver.observe(content);
    return () => {
      container.removeEventListener('scroll', handleScroll);
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
  }, [scrollContainerRef, contentRef]);
}
