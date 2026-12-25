import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ChatSchedule, ChatScheduleDraft, ServerEvent } from '@/shared/types';

/** The server's reason for refusing a request, or its status. */
async function readFailure(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: { message?: string } | string; message?: string } | null;
  const error = body?.error;
  return (typeof error === 'string' ? error : error?.message) ?? body?.message ?? `HTTP ${response.status}`;
}

/**
 * The user's scheduled chats, across all projects. Read when the chat opens and
 * again whenever the server says they changed: a run starting, or a change made
 * in another tab or on another device. Used by ChatInterface for the schedule
 * dialog and the composer's notice.
 *
 * Every action throws with the server's reason when it is refused.
 */
export function useChatSchedules(subscribe?: (listener: (event: ServerEvent) => void) => () => void) {
  const [schedules, setSchedules] = useState<ChatSchedule[]>([]);
  // Numbers each read so an older answer arriving last is dropped.
  const latestRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latestRequestRef.current;
    try {
      const response = await api.chatSchedules.list();
      if (!response.ok) return;
      const payload = await response.json();
      if (request === latestRequestRef.current && Array.isArray(payload?.data)) {
        setSchedules(payload.data);
      }
    } catch (error) {
      console.error('Failed to load scheduled chats:', error);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(refresh);
  }, [refresh]);

  useEffect(() => subscribe?.((event) => {
    if (event.kind === 'chat_schedules_changed' || event.kind === 'websocket_reconnected') {
      void refresh();
    }
  }), [refresh, subscribe]);

  const change = useCallback(async (request: Promise<Response>) => {
    const response = await request;
    if (!response.ok) {
      throw new Error(await readFailure(response));
    }
    await refresh();
  }, [refresh]);

  /** Creates a schedule, or saves over the one with `id`. Its times of day are in this browser's time zone. */
  const save = useCallback((draft: ChatScheduleDraft, id: string | null) => {
    const body = { ...draft, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    return change(id ? api.chatSchedules.update(id, body) : api.chatSchedules.create(body));
  }, [change]);
  const setPaused = useCallback((id: string, paused: boolean) => change(api.chatSchedules.setPaused(id, paused)), [change]);
  const runNow = useCallback((id: string) => change(api.chatSchedules.run(id)), [change]);
  const remove = useCallback((id: string) => change(api.chatSchedules.remove(id)), [change]);

  return { schedules, save, setPaused, runNow, remove };
}
