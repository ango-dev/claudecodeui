import { useEffect, useLayoutEffect, useMemo, useState } from 'react';

import type { ChatMessage, RevealStep } from '@/shared/types';
import { isLiveTextArrival } from '@/modules/chat/utils/liveTextArrivals';
import { closeOpenInlineMarkdown, listRevealStops } from '@/modules/chat/utils/streamingMarkdown';

/**
 * The pace a reply is revealed at when nothing presses: about fifty words a
 * second, faster than reading but slow enough to be seen arriving.
 */
const REVEAL_CHARS_PER_SECOND = 300;
/** The shortest a newly arrived piece of text takes to appear, however small. */
const MIN_REVEAL_MS = 200;
/**
 * The longest text that has arrived waits to be fully shown. A reply that
 * lands whole, or a stream running ahead, is revealed faster rather than later:
 * what is on screen is never more than this far behind what has arrived.
 */
const MAX_REVEAL_MS = 1200;
/**
 * The least time between two steps of the reveal. A step is a render: it adds
 * the text the reveal will pass over before the next step, and each word of it
 * is given the delay after which the reveal reaches it (see RevealStep), so
 * the words still appear one after another, on time, between renders. Steps
 * are therefore about how often the reply's height grows and its open block
 * is parsed again, not about how smooth the text looks.
 */
const MIN_STEP_INTERVAL_MS = 90;
/**
 * A step may not come sooner than this many times what the last one cost to
 * render, so the reveal never takes more than a fraction of the main thread:
 * on a slow device, or in a reply whose open block is large, it takes fewer,
 * larger steps instead of queueing renders. Bounded so it still moves.
 */
const STEP_INTERVAL_PER_RENDER_COST = 3;
const MAX_STEP_INTERVAL_MS = 240;

/** What useTextReveal hands StreamingMarkdown to draw. */
type TextReveal = {
  /** The markdown to draw now: the reply so far, cut where it still renders properly. */
  visibleContent: string;
  /**
   * The offset in the reply from which text is new since this row mounted and
   * fades in as it appears; null for a row that reveals nothing (history, an
   * export, reduced motion).
   */
  fadeFrom: number | null;
  /** The steps the reply was revealed in so far, in order; they time each word's fade. */
  steps: readonly RevealStep[];
  /** True for a reply written or revealed while this row was mounted. */
  isLive: boolean;
};

const prefersReducedMotion = (): boolean =>
  typeof window === 'undefined'
  || typeof window.requestAnimationFrame !== 'function'
  || Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/** The last stop at or before `position`, or 0. */
function lastStopUpTo(stops: number[], position: number): number {
  let low = 0;
  let high = stops.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (stops[middle] <= position) {
      found = stops[middle];
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/**
 * One row's reveal: how far into its reply the reveal has got, and the frame
 * loop that moves it. It lives outside React state on purpose — the position
 * changes every frame, and only a step that shows more text is worth a render
 * (`onStep`).
 */
function createRevealProgress(initialContent: string, startsHidden: boolean, onStep: () => void) {
  /** The reply as of the last render. */
  let content = initialContent;
  /** How much of it the reveal has reached, in characters; moves every frame. */
  let shown = startsHidden ? 0 : initialContent.length;
  /** How much of it is drawn: the last stop `shown` passed that a render was asked for. */
  let committed = shown;
  /** True once the reply has streamed or arrived while this row was mounted. */
  let isLive = startsHidden;
  /** When everything that has arrived is due to be shown. */
  let deadline = 0;
  let lastFrameAt = 0;
  let lastStepAt = 0;
  /** When the render of the step being drawn was asked for; null between steps. */
  let stepRenderStartedAt: number | null = null;
  /** How long the last step took to render, which paces the next. */
  let stepRenderCost = 0;
  let frame: number | null = null;
  let stops: number[] = [];
  /** Every step taken, in order. A new array per step, so a render can tell. */
  let steps: readonly RevealStep[] = [];

  const advance = (frameAt: number) => {
    frame = null;
    const end = stops[stops.length - 1] ?? 0;
    const sinceLastFrame = Math.max(0, frameAt - lastFrameAt);
    const untilDeadline = deadline - frameAt;
    lastFrameAt = frameAt;
    // Even pace to the deadline; a tab that was hidden wakes up past it.
    shown = untilDeadline <= 0
      ? end
      : Math.min(end, shown + (end - shown) * (sinceLastFrame / (untilDeadline + sinceLastFrame)));

    const stepInterval = Math.min(
      MAX_STEP_INTERVAL_MS,
      Math.max(MIN_STEP_INTERVAL_MS, stepRenderCost * STEP_INTERVAL_PER_RENDER_COST),
    );
    if (frameAt - lastStepAt >= stepInterval && committed < end) {
      // Draw now what the reveal passes before the next step is due, and let
      // each word of it wait its turn.
      const reachedByNextStep = untilDeadline <= stepInterval
        ? end
        : shown + (end - shown) * (stepInterval / untilDeadline);
      const stop = lastStopUpTo(stops, reachedByNextStep + 0.5);
      if (stop > committed) {
        steps = [...steps, { from: committed, to: stop, durationMs: Math.max(0, Math.min(stepInterval, untilDeadline)) }];
        committed = stop;
        lastStepAt = frameAt;
        // Timed from here to the commit: the render is asked for in this
        // frame and is the next thing React does.
        stepRenderStartedAt = performance.now();
        onStep();
      }
    }
    if (committed < end) {
      frame = requestAnimationFrame(advance);
    }
  };

  return {
    /**
     * Takes the reply as of this render and answers how much of it to draw.
     * Text added to what is shown is left for the reveal; text that replaces
     * it, or any change to a reply that is not being revealed, shows at once.
     */
    accept(nextContent: string, isStreaming: boolean, animates: boolean): { committed: number; isLive: boolean; steps: readonly RevealStep[] } {
      // Live from its first streamed text on: the reply keeps the
      // block-by-block rendering it was revealed in when it completes.
      if (isStreaming) {
        isLive = true;
      }
      if (nextContent !== content) {
        const continuesShownText = nextContent.startsWith(content.slice(0, committed));
        if (!animates || !isLive || !continuesShownText) {
          shown = nextContent.length;
          committed = nextContent.length;
        }
        content = nextContent;
      }
      return { committed: Math.min(committed, content.length), isLive, steps };
    },
    /** Reveals up to the last of `nextStops`, starting the frame loop if it is not running. */
    revealTo(nextStops: number[]) {
      stops = nextStops;
      const target = stops[stops.length - 1] ?? 0;
      if (target <= committed) {
        return;
      }
      if (frame === null) {
        // Idle since its last step, whose words have had their time.
        shown = Math.max(shown, committed);
      }
      const now = performance.now();
      const backlog = target - shown;
      deadline = now + Math.min(MAX_REVEAL_MS, Math.max(MIN_REVEAL_MS, (backlog / REVEAL_CHARS_PER_SECOND) * 1000));
      if (frame === null) {
        lastFrameAt = now;
        frame = requestAnimationFrame(advance);
      }
    },
    /** Called as a render commits: what a step cost is what the next one waits in proportion to. */
    noteRendered() {
      if (stepRenderStartedAt !== null) {
        stepRenderCost = performance.now() - stepRenderStartedAt;
        stepRenderStartedAt = null;
      }
    },
    stop() {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    },
  };
}

/**
 * Reveals an assistant reply progressively instead of all at once: text that
 * arrives while its row is on screen flows in a word at a time (a line at a
 * time in code and tables), at a pace that keeps up with whatever arrives.
 *
 * Used by chat's StreamingMarkdown. Only live text is revealed: what a stream
 * adds while the row is mounted, and a whole reply that arrived over the live
 * connection a moment before the row mounted (`arrivalStamp`, see
 * liveTextArrivals). A row mounting with text already there — history, an older
 * page, a search jump, another session being opened, a row scrolled back into
 * view — shows it at once. Without `arrivalStamp` (an exported transcript) and
 * under reduced motion nothing is revealed at all.
 *
 * The position advances in a frame loop that touches no React state. A render
 * is asked for at most every MIN_STEP_INTERVAL_MS (less often when renders are
 * slow): it draws the text the reveal will pass before the next one, cut at a
 * stop the reply can be cut at, and CSS brings each of its words in at its
 * moment. The loop runs only while there is text left to draw.
 */
export function useTextReveal(
  content: string,
  isStreaming: boolean,
  arrivalStamp: ChatMessage['timestamp'] | undefined,
): TextReveal {
  // Decided once, as the row mounts: whether its text was there already.
  const [mountedWith] = useState(() => {
    const animates = arrivalStamp !== undefined && !prefersReducedMotion();
    const isArrival = animates && isLiveTextArrival(arrivalStamp);
    return { animates, isArrival, fadeFrom: isArrival ? 0 : content.length };
  });
  // Asks for a render when the reveal reaches a new stop; the value is unused.
  const [, setStep] = useState(0);
  // The reveal's position and frame loop; see createRevealProgress.
  const [progress] = useState(() => createRevealProgress(
    content,
    mountedWith.isArrival,
    () => setStep((step) => step + 1),
  ));

  const { committed, isLive, steps } = progress.accept(content, isStreaming, mountedWith.animates);
  const reveals = mountedWith.animates && isLive;
  // Once everything is shown there is nothing to step through.
  const hasMoreToShow = committed < content.length;

  const stops = useMemo(
    () => (reveals && hasMoreToShow ? listRevealStops(content, !isStreaming) : null),
    [content, isStreaming, reveals, hasMoreToShow],
  );

  useEffect(() => {
    if (stops) {
      progress.revealTo(stops);
    }
  }, [stops, progress]);

  // Runs as each render commits, with the blocks below this hook rendered.
  useLayoutEffect(() => {
    progress.noteRendered();
  });

  useEffect(() => () => progress.stop(), [progress]);

  const visibleContent = useMemo(
    () => (committed >= content.length ? content : closeOpenInlineMarkdown(content.slice(0, committed))),
    [content, committed],
  );

  return {
    visibleContent,
    fadeFrom: mountedWith.animates && isLive ? mountedWith.fadeFrom : null,
    steps,
    isLive,
  };
}
