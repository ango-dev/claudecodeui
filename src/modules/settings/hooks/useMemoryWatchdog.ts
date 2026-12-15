import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { MemoryWatchdogSettings, MemoryWatchdogState } from '@/shared/types';

type MemoryWatchdogResponse = { data: MemoryWatchdogState };

/** The thresholds are typed as text so a half-typed number is not rejected mid-edit. */
type MemoryWatchdogDraft = {
  enabled: boolean;
  warningPercent: string;
  criticalPercent: string;
  stopOnCritical: boolean;
};

/**
 * The thresholds the server accepts (memory-watchdog.settings.ts on the
 * server enforces the same), so the card can limit its inputs and explain
 * them, and save() can refuse a value before sending it. The critical one
 * must also stay below the warning one.
 *
 * Used by MemoryWatchdogCard for its inputs' limits, hints and error text.
 */
export const MEMORY_WATCHDOG_THRESHOLD_LIMITS = {
  warningPercent: { min: 2, max: 90 },
  criticalPercent: { min: 1, max: 80 },
} as const;

const draftFrom = (settings: MemoryWatchdogSettings): MemoryWatchdogDraft => ({
  enabled: settings.enabled,
  warningPercent: String(settings.warningPercent),
  criticalPercent: String(settings.criticalPercent),
  stopOnCritical: settings.stopOnCritical,
});

const readPercent = (value: string): number | null => {
  const parsed = Number(value.trim());
  return value.trim() && Number.isInteger(parsed) ? parsed : null;
};

/**
 * Used by MemoryWatchdogCard to load the server's memory watchdog settings
 * and status, edit the settings as a draft, and save them.
 */
export function useMemoryWatchdog() {
  // The server's copy (settings, pinned settings, status); null until the first load.
  const [state, setState] = useState<MemoryWatchdogState | null>(null);
  // Unsaved edits, so changing a threshold sends nothing until Save.
  const [draft, setDraft] = useState<MemoryWatchdogDraft | null>(null);
  // While a save is in flight, to disable the form.
  const [saving, setSaving] = useState(false);
  // Message key (`notifications.memoryWatchdog.errors.*`) of the last failure, shown until the next edit.
  const [errorMessageKey, setErrorMessageKey] = useState<string | null>(null);
  // Set after a successful save and cleared by the next edit, to confirm it.
  const [saved, setSaved] = useState(false);

  const applyState = useCallback((next: MemoryWatchdogState) => {
    setState(next);
    setDraft(draftFrom(next.settings));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await readApiJson<MemoryWatchdogResponse>(await api.settings.memoryWatchdog.get());
        if (!cancelled) {
          applyState(response.data);
        }
      } catch {
        if (!cancelled) {
          setErrorMessageKey('loadFailed');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyState]);

  const updateDraft = useCallback((patch: Partial<MemoryWatchdogDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setSaved(false);
    setErrorMessageKey(null);
  }, []);

  const save = useCallback(async () => {
    if (!draft) {
      return;
    }
    const warningPercent = readPercent(draft.warningPercent);
    const criticalPercent = readPercent(draft.criticalPercent);
    const { warningPercent: warningLimits, criticalPercent: criticalLimits } = MEMORY_WATCHDOG_THRESHOLD_LIMITS;
    if (
      warningPercent === null || criticalPercent === null || criticalPercent >= warningPercent
      || warningPercent < warningLimits.min || warningPercent > warningLimits.max
      || criticalPercent < criticalLimits.min || criticalPercent > criticalLimits.max
    ) {
      setErrorMessageKey('invalidThresholds');
      return;
    }
    setSaving(true);
    setErrorMessageKey(null);
    try {
      const response = await readApiJson<MemoryWatchdogResponse>(await api.settings.memoryWatchdog.save({
        enabled: draft.enabled,
        warningPercent,
        criticalPercent,
        stopOnCritical: draft.stopOnCritical,
      }));
      applyState(response.data);
      setSaved(true);
    } catch {
      setErrorMessageKey('saveFailed');
    } finally {
      setSaving(false);
    }
  }, [applyState, draft]);

  const isDirty = state !== null && draft !== null
    && JSON.stringify(draftFrom(state.settings)) !== JSON.stringify(draft);

  return { state, draft, isDirty, saving, saved, errorMessageKey, updateDraft, save };
}
