import { useEffect } from 'react';

/** How long after mount the page waits before fetching, so the first paint and the first requests go first. */
const IDLE_PREFETCH_DELAY_MS = 2_500;
/** The longest the fetch then waits for the browser to be idle. */
const IDLE_PREFETCH_TIMEOUT_MS = 5_000;

type NetworkInformationLike = {
  saveData?: boolean;
  effectiveType?: string;
};

/**
 * Used by the project-workspace and sidebar modules to download the chunks of
 * the panels they load on demand (the Files, Shell and Git tabs, Settings)
 * once the page has settled. Their first open then shows the panel at once
 * instead of a blank pane for a round trip and a parse. Nothing is fetched
 * when the browser asks to save data or reports a 2G-class connection, and a
 * failed fetch is left for the panel's own load to retry and report.
 *
 * `loaders` must keep its identity (a module-level array): a new one starts
 * the wait over.
 */
export function useIdlePrefetch(loaders: ReadonlyArray<() => Promise<unknown>>): void {
  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? '')) {
      return undefined;
    }

    // One chunk per idle period: each is downloaded, parsed and run as its
    // module loads, and the shell's terminal alone is a long task on a phone,
    // so taking them together would make one long stall out of several short ones.
    let cancelled = false;
    let idleHandle: number | null = null;
    let timer: number | null = null;
    const whenIdle = (callback: () => void) => {
      // Safari has no requestIdleCallback; there a short timer stands in.
      if (typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(callback, { timeout: IDLE_PREFETCH_TIMEOUT_MS });
      } else {
        timer = window.setTimeout(callback, 0);
      }
    };
    const prefetchFrom = (index: number) => {
      idleHandle = null;
      timer = null;
      if (cancelled || index >= loaders.length) {
        return;
      }
      loaders[index]()
        .catch(() => undefined)
        .then(() => {
          if (!cancelled) {
            whenIdle(() => prefetchFrom(index + 1));
          }
        });
    };
    timer = window.setTimeout(() => whenIdle(() => prefetchFrom(0)), IDLE_PREFETCH_DELAY_MS);

    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      if (idleHandle !== null) {
        window.cancelIdleCallback(idleHandle);
      }
    };
  }, [loaders]);
}
