/**
 * Which assistant text has only just arrived over the live connection, so the
 * row that draws it may reveal it progressively instead of showing it at once.
 *
 * The realtime handler records an arrival as it routes the frame; the row asks
 * once, as it mounts. Nothing else can tell the two apart at that point: a row
 * mounting with a full reply is as likely history, an older page, a search
 * jump or a session being opened, and none of those may animate. Rows are
 * named by their timestamp, the one identity a live frame and the row drawn
 * for it share.
 */

/** How long after it arrived a reply may still start its reveal; a row mounts within a frame or two. */
const LIVE_ARRIVAL_WINDOW_MS = 1000;
/** After a subscribe, frames may be a replay of the run so far, which is not new. */
const REPLAY_QUIET_MS = 500;

const arrivedAtByTimestamp = new Map<string, number>();
const quietUntilBySession = new Map<string, number>();

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Used by useChatRealtimeHandlers when a session is (re)subscribed: what follows may be replayed. */
export function expectReplayedText(sessionId: string) {
  quietUntilBySession.set(sessionId, now() + REPLAY_QUIET_MS);
}

/** Used by useChatRealtimeHandlers for assistant text arriving live in the session on screen. */
export function markLiveTextArrival(sessionId: string, timestamp: string | null | undefined) {
  const at = now();
  if (!timestamp || (quietUntilBySession.get(sessionId) ?? 0) > at) {
    return;
  }
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return;
  }
  for (const [key, arrivedAt] of arrivedAtByTimestamp) {
    if (at - arrivedAt > LIVE_ARRIVAL_WINDOW_MS) arrivedAtByTimestamp.delete(key);
  }
  arrivedAtByTimestamp.set(timestamp, at);
}

/** Used by useTextReveal as a reply's row mounts: true for text that arrived live a moment ago. */
export function isLiveTextArrival(timestamp: string | number | Date | null | undefined): boolean {
  if (typeof timestamp !== 'string') {
    return false;
  }
  const arrivedAt = arrivedAtByTimestamp.get(timestamp);
  return arrivedAt !== undefined && now() - arrivedAt <= LIVE_ARRIVAL_WINDOW_MS;
}
