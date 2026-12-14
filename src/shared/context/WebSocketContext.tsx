import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { IS_PLATFORM, createReconnectScheduler, onConnectionResumeSignal } from '@/shared/utils';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import type { ServerEvent } from '@/shared/types';
import type { ReconnectScheduler } from '@/shared/utils';


type ServerEventListener = (event: ServerEvent) => void;

/**
 * Where the chat socket stands. `connecting` covers a handshake the provider
 * started on purpose (after sign-in, or with a refreshed token) and the time
 * signed out; `disconnected` a socket that closed on its own (it dropped, or an
 * attempt failed) until a reconnect opens again.
 */
type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

type WebSocketContextType = {
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  /**
   * Subscribes to every websocket frame. Returns an unsubscribe function.
   *
   * This is the primary consumption API: events are dispatched synchronously
   * to every listener, so rapid back-to-back frames cannot be coalesced or
   * dropped. Frames are deliberately not copied into React state; each
   * listener updates only the state owned by the feature that handles it.
   */
  subscribe: (listener: ServerEventListener) => () => void;
  isConnected: boolean;
  /**
   * Lets the UI tell a lost connection (`disconnected`, reconnecting with
   * backoff) apart from the first handshake (`connecting`), so it can show the
   * former without flashing on every page load. A socket the provider replaces
   * on purpose, such as on a token refresh, reports `connecting` until the new
   * one opens, never `disconnected`.
   */
  connectionStatus: ConnectionStatus;
};

const WebSocketContext = createContext<WebSocketContextType | null>(null);

export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};

/**
 * The page's `chat.presence` frame: whether it is visible and has focus. The
 * server uses the latest one per socket to choose the single page that plays
 * a finished turn's completion sound when the session is open in several
 * places (tabs, windows, devices), preferring the one in front of the user.
 */
const readPagePresenceFrame = () => ({
  type: 'chat.presence',
  visible: document.visibilityState === 'visible',
  focused: document.hasFocus(),
});

/**
 * Liveness checks. A phone that slept, or switched from Wi-Fi to cellular, can
 * leave a socket that still reads as open but will never deliver another
 * frame; the browser may take minutes to notice. The page therefore sends a
 * `chat.ping` (the server answers `pong`) and treats a socket that stays
 * silent past the timeout as dead.
 */
// When the page comes back (shown, focused, online), a socket that delivered
// nothing for this long is checked before it is trusted.
const RESUME_PROBE_IDLE_MS = 2_000;
// Short: the user is looking at the page, and a live server answers within a
// round trip. Too short only costs a needless reconnect, which replays losslessly.
const RESUME_PROBE_TIMEOUT_MS = 2_000;
// While the page is visible, a socket silent for this long is checked too, so
// a dead one is replaced within about HEARTBEAT_IDLE_MS + HEARTBEAT_TIMEOUT_MS.
// A ping is a few bytes; an idle visible page sends about one per 8 s.
const HEARTBEAT_IDLE_MS = 8_000;
const HEARTBEAT_CHECK_INTERVAL_MS = 2_000;
const HEARTBEAT_TIMEOUT_MS = 4_000;

const buildWebSocketUrl = (token: string | null) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return `${protocol}//${window.location.host}/ws`; // Platform mode: Use same domain as the page (goes through proxy)
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`; // OSS mode: Use same host:port that served the page
};

const useWebSocketProviderState = (): WebSocketContextType => {
  const wsRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef(false); // Track if component is unmounted
  const hasConnectedRef = useRef(false); // Track if we've ever connected (to detect reconnects)
  /**
   * Listener registry for the subscribe API. A ref (not state) because the
   * set must be readable synchronously inside `onmessage` and never trigger
   * re-renders of the provider tree.
   */
  const listenersRef = useRef(new Set<ServerEventListener>());
  // Drives `isConnected` and the workspace header's "Reconnecting" indicator.
  // Three values rather than a boolean: a first handshake still in flight must
  // not read as a lost connection, or every page load would flash the indicator.
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  // The socket while it is open, else null; exposed as `ws`. State rather than
  // the ref so every new socket yields a new context value even if React
  // batches a drop and the reopen into one render: the chat module
  // re-subscribes its session whenever `ws` changes.
  const [openSocket, setOpenSocket] = useState<WebSocket | null>(null);
  // When the open socket last delivered a frame; read by the liveness checks.
  const lastFrameAtRef = useRef(0);
  // The timer of the liveness check in flight, if any; any frame clears it.
  const probeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { isLoading: isAuthLoading, token, user } = useAuth();
  // Always the latest `connect`, so the scheduler (created once) opens sockets
  // with the current credentials.
  const connectRef = useRef<() => void>(() => undefined);
  // One scheduler for the provider's lifetime: it keeps the backoff across
  // sockets. Created on first use, outside render.
  const schedulerRef = useRef<ReconnectScheduler | null>(null);
  const getScheduler = useCallback(() => {
    if (!schedulerRef.current) {
      schedulerRef.current = createReconnectScheduler({ reconnect: () => connectRef.current() });
    }
    return schedulerRef.current;
  }, []);

  const dispatch = useCallback((event: ServerEvent) => {
    for (const listener of listenersRef.current) {
      try {
        listener(event);
      } catch (error) {
        console.error('WebSocket listener error:', error);
      }
    }
  }, []);

  const clearProbe = useCallback(() => {
    if (probeTimeoutRef.current) {
      clearTimeout(probeTimeoutRef.current);
      probeTimeoutRef.current = null;
    }
  }, []);

  /**
   * The socket ended on its own, or a liveness check gave up on it: report the
   * lost connection and plan the reconnect. A socket the provider replaces on
   * purpose never gets here (its handlers are detached first).
   */
  const handleSocketLost = useCallback((socket: WebSocket) => {
    if (wsRef.current !== socket) {
      return;
    }
    clearProbe();
    setConnectionStatus('disconnected');
    setOpenSocket(null);
    wsRef.current = null;
    if (!unmountedRef.current) {
      getScheduler().scheduleRetry();
    }
  }, [clearProbe, getScheduler]);

  /**
   * Sends a `chat.ping` and gives up on the socket if nothing at all arrives
   * within `timeoutMs`: its handlers are detached, it is closed, and a new one
   * is opened at once instead of waiting for the browser to time it out.
   */
  const probeSocket = useCallback((timeoutMs: number) => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || probeTimeoutRef.current) {
      return;
    }
    try {
      socket.send(JSON.stringify({ type: 'chat.ping' }));
    } catch {
      // A send that throws means the socket is already gone; the check below ends it.
    }
    probeTimeoutRef.current = setTimeout(() => {
      probeTimeoutRef.current = null;
      if (wsRef.current !== socket) {
        return;
      }
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        // Closing a dead socket may throw in some browsers; it is abandoned either way.
      }
      handleSocketLost(socket);
    }, timeoutMs);
  }, [handleSocketLost]);

  // Opens one socket with the current credentials. Reconnects reach it through
  // `connectRef`, so a retry planned before a token refresh uses the new token.
  const connect = useCallback(function connect() {
    if (unmountedRef.current) return; // Prevent connection if unmounted
    if (!IS_PLATFORM && (isAuthLoading || !user)) return;
    try {
      // Construct WebSocket URL
      const wsUrl = buildWebSocketUrl(token);

      if (!wsUrl) return console.warn('No authentication token found for WebSocket connection');

      const websocket = new WebSocket(wsUrl);
      // Store connecting sockets too, so a token refresh can close them before
      // their handshake completes with stale credentials.
      wsRef.current = websocket;

      websocket.onopen = () => {
        getScheduler().reset();
        lastFrameAtRef.current = Date.now();
        setConnectionStatus('connected');
        setOpenSocket(websocket);
        // A new socket starts with no presence on the server; report it first.
        websocket.send(JSON.stringify(readPagePresenceFrame()));
        if (hasConnectedRef.current) {
          // This is a reconnect — signal so components can catch up on missed messages
          dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
        }
        hasConnectedRef.current = true;
      };

      websocket.onmessage = (event) => {
        lastFrameAtRef.current = Date.now();
        clearProbe();
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          // Liveness answers are this provider's business only. A server
          // from before `chat.ping` refuses it instead, which answers too.
          if (
            data.kind === 'pong'
            || (data.kind === 'protocol_error' && data.code === 'UNKNOWN_MESSAGE_TYPE' && String(data.error).includes('chat.ping'))
          ) {
            return;
          }
          dispatch(data);
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      // Also reached when the very first attempt fails, which is a lost
      // connection too. The effect cleanup detaches this handler before
      // closing a socket on purpose, so a token refresh never gets here.
      websocket.onclose = () => handleSocketLost(websocket);

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

    } catch (error) {
      console.error('Error creating WebSocket connection:', error);
    }
  }, [clearProbe, dispatch, handleSocketLost, isAuthLoading, getScheduler, token, user]); // reconnect with current authentication state
  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // Declared after `connect` so the effect body does not reference it before
  // initialization. `connect` is memoized on the auth state (the other
  // dependencies are stable), so depending on it reconnects on exactly the
  // transitions of the auth state: sign-in, sign-out and token refresh.
  useEffect(() => {
    // The cleanup below sets unmountedRef = true. Without this reset, every
    // re-run of the effect (e.g. on token refresh) would short-circuit connect()
    // at its unmounted guard and leave the socket permanently disconnected.
    unmountedRef.current = false;
    if (!IS_PLATFORM && (isAuthLoading || !user)) {
      return undefined;
    }
    getScheduler().reset();
    connect();

    return () => {
      unmountedRef.current = true;
      getScheduler().cancel();
      clearProbe();
      const activeSocket = wsRef.current;
      if (activeSocket) {
        // Prevent the intentionally closed, old-token socket from scheduling
        // a reconnect after the refreshed-token effect has already started.
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onclose = null;
        activeSocket.onerror = null;
        activeSocket.close();
        wsRef.current = null;
      }
      // What comes next is a socket with a refreshed token, or none after a
      // sign-out or session expiry. Either way it starts from a fresh
      // handshake: the socket closed here is no longer live, and a drop seen
      // before must not show as "Reconnecting" after the next sign-in.
      setConnectionStatus('connecting');
      setOpenSocket(null);
    };
  }, [clearProbe, connect, isAuthLoading, getScheduler, user]); // reconnect after authentication or token refresh

  // Recover as soon as the page has reason to: back online, shown again
  // (including an iOS home-screen app resuming, which fires `pageshow`), or
  // focused. With no socket, the planned reconnect runs now instead of after
  // its backoff; an open socket that has been quiet is checked, since after
  // sleep or a network switch it may be dead while still reading as open.
  useEffect(() => onConnectionResumeSignal(() => {
    const socket = wsRef.current;
    if (!socket) {
      getScheduler().retryNow();
      return;
    }
    if (socket.readyState === WebSocket.OPEN && Date.now() - lastFrameAtRef.current > RESUME_PROBE_IDLE_MS) {
      probeSocket(RESUME_PROBE_TIMEOUT_MS);
    }
  }), [probeSocket, getScheduler]);

  // While the page is visible, check a socket that has gone quiet, so a dead
  // connection is replaced within seconds rather than when the browser gives
  // up on it (minutes, on mobile). A hidden page is checked when it returns.
  useEffect(() => {
    const interval = setInterval(() => {
      const socket = wsRef.current;
      if (
        document.visibilityState === 'visible'
        && socket?.readyState === WebSocket.OPEN
        && Date.now() - lastFrameAtRef.current >= HEARTBEAT_IDLE_MS
      ) {
        probeSocket(HEARTBEAT_TIMEOUT_MS);
      }
    }, HEARTBEAT_CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [probeSocket]);

  // Keep the server's view of this page current as the user switches tabs,
  // windows or apps, so a finished turn dings where they are looking. Only an
  // open socket is told; one that opens later reports on `onopen` instead.
  useEffect(() => {
    const reportPresence = () => {
      const socket = wsRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(readPagePresenceFrame()));
      }
    };
    document.addEventListener('visibilitychange', reportPresence);
    window.addEventListener('focus', reportPresence);
    window.addEventListener('blur', reportPresence);
    return () => {
      document.removeEventListener('visibilitychange', reportPresence);
      window.removeEventListener('focus', reportPresence);
      window.removeEventListener('blur', reportPresence);
    };
  }, []);

  const sendMessage = useCallback((message: unknown) => {
    const socket = wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    } else {
      console.warn('WebSocket not connected');
    }
  }, []);

  const subscribe = useCallback((listener: ServerEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value: WebSocketContextType = useMemo(() =>
  ({
    ws: openSocket,
    sendMessage,
    subscribe,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
  }), [sendMessage, subscribe, connectionStatus, openSocket]);

  return value;
};

/** Mounted once by App; owns the single chat websocket that the chat, project-workspace and task-master modules subscribe to. */
export const WebSocketProvider = ({ children }: { children: React.ReactNode }) => {
  const webSocketData = useWebSocketProviderState();

  return (
    <WebSocketContext.Provider value={webSocketData}>
      {children}
    </WebSocketContext.Provider>
  );
};

export default WebSocketContext;
