import { WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useWebSocket } from '@/shared/context/WebSocketContext';

/**
 * How long a drop must last before it is shown. The provider reconnects at
 * once, so most drops (a server restart, a recycled connection) are over in
 * well under this; showing them would only flash the pill.
 */
const LOST_CONNECTION_GRACE_MS = 1_000;

/**
 * Rendered by WorkspaceHeader so that a lost chat connection is visible on
 * every tab: while the socket is down nothing typed into the chat can reach the
 * server. Shows nothing while connected, during the first handshake, or for a
 * drop the provider repairs within the grace period.
 */
export default function WorkspaceConnectionStatus() {
  const { t } = useTranslation();
  const { connectionStatus } = useWebSocket();
  const isDropped = connectionStatus === 'disconnected';
  // Whether the current drop has outlasted the grace period. Kept as state
  // because it changes on a timer, not on any prop.
  const [hasOutlastedGrace, setHasOutlastedGrace] = useState(false);
  useEffect(() => {
    if (!isDropped) {
      return undefined;
    }
    const timer = setTimeout(() => setHasOutlastedGrace(true), LOST_CONNECTION_GRACE_MS);
    // The drop is over: the next one gets its own grace period.
    return () => {
      clearTimeout(timer);
      setHasOutlastedGrace(false);
    };
  }, [isDropped]);
  const isDisconnected = isDropped && hasOutlastedGrace;
  // Names the chat connection, since the Shell tab shows its own socket's state.
  const description = t('status.chatConnectionLost');

  return (
    <>
      {/* Always mounted so screen readers announce the text when it appears (a
          region inserted together with its text is not reliably announced).
          Visually hidden and absolutely positioned, so while connected it takes
          no room and no flex gap from the title. */}
      <div role="status" aria-live="polite" className="sr-only">
        {isDisconnected ? description : null}
      </div>
      {isDisconnected && (
        // Hidden from screen readers, which get the live region above instead.
        // Between sm and xl the title box is capped at a third of a narrow
        // header, so the pill drops its label there and keeps the tooltip.
        <span
          aria-hidden="true"
          title={description}
          className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300"
        >
          <WifiOff className="h-3.5 w-3.5 flex-shrink-0" />
          <span className="sm:hidden xl:inline">{t('status.reconnecting')}</span>
        </span>
      )}
    </>
  );
}
