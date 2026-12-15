import { appConfigDb } from '@/modules/database/index.js';
import type { MemoryWatchdogSettings } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * The memory watchdog's settings. They are server-wide (one server, one
 * machine's memory), so they live in `app_config` like the Browser settings,
 * not in a user's preferences. Each can be pinned by an environment variable,
 * which then wins over the stored value and is shown as such in Settings.
 */

const SETTINGS_KEY = 'memory_watchdog_settings';

const DEFAULT_SETTINGS: MemoryWatchdogSettings = {
  enabled: true,
  warningPercent: 15,
  criticalPercent: 5,
  stopOnCritical: true,
};

/**
 * Whole percentages only. The warning threshold goes up to 90 for machines
 * whose memory normally sits well used, or for users who want an early
 * warning; the critical one stops at 80, so it is never set close to "always
 * critical" by accident, and must also stay below the warning one
 * (`isValidPair`). The minimums leave room for a critical threshold below a
 * warning one.
 */
const MIN_WARNING_PERCENT = 2;
const MAX_WARNING_PERCENT = 90;
const MIN_CRITICAL_PERCENT = 1;
const MAX_CRITICAL_PERCENT = 80;

/** The environment variable that pins each setting. */
const ENVIRONMENT_OVERRIDES: Record<keyof MemoryWatchdogSettings, string> = {
  enabled: 'CLOUDCLI_MEMORY_WATCHDOG',
  warningPercent: 'CLOUDCLI_MEMORY_WARNING_PERCENT',
  criticalPercent: 'CLOUDCLI_MEMORY_CRITICAL_PERCENT',
  stopOnCritical: 'CLOUDCLI_MEMORY_STOP_ON_CRITICAL',
};

function readBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return null;
}

function readPercent(value: unknown, min: number, max: number): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

/** Whether two thresholds can work together: critical strictly below warning. */
function isValidPair(warningPercent: number, criticalPercent: number): boolean {
  return criticalPercent < warningPercent;
}

/**
 * Reads stored or overriding values over `base`, field by field; a value that
 * does not parse keeps the base value. A threshold pair that does not work
 * together falls back to the defaults for both.
 */
function mergeSettings(base: MemoryWatchdogSettings, source: Partial<Record<keyof MemoryWatchdogSettings, unknown>>): {
  settings: MemoryWatchdogSettings;
  applied: Array<keyof MemoryWatchdogSettings>;
} {
  const applied: Array<keyof MemoryWatchdogSettings> = [];
  const pick = <K extends keyof MemoryWatchdogSettings>(key: K, value: MemoryWatchdogSettings[K] | null): MemoryWatchdogSettings[K] => {
    if (value === null) {
      return base[key];
    }
    applied.push(key);
    return value;
  };
  const settings: MemoryWatchdogSettings = {
    enabled: pick('enabled', readBoolean(source.enabled)),
    warningPercent: pick('warningPercent', readPercent(source.warningPercent, MIN_WARNING_PERCENT, MAX_WARNING_PERCENT)),
    criticalPercent: pick('criticalPercent', readPercent(source.criticalPercent, MIN_CRITICAL_PERCENT, MAX_CRITICAL_PERCENT)),
    stopOnCritical: pick('stopOnCritical', readBoolean(source.stopOnCritical)),
  };
  if (!isValidPair(settings.warningPercent, settings.criticalPercent)) {
    settings.warningPercent = DEFAULT_SETTINGS.warningPercent;
    settings.criticalPercent = DEFAULT_SETTINGS.criticalPercent;
  }
  return { settings, applied };
}

/**
 * The settings the watchdog runs with: defaults, then the stored values, then
 * environment overrides. `overridden` lists the settings an environment
 * variable pins, which Settings shows read-only.
 *
 * Exported for the routes, the service and the tests; `env` and `stored` are
 * injectable so tests need neither a database nor a real environment.
 */
export function resolveMemoryWatchdogSettings(
  env: NodeJS.ProcessEnv = process.env,
  stored: string | null = readStoredSettings(),
): { settings: MemoryWatchdogSettings; overridden: Array<keyof MemoryWatchdogSettings> } {
  let parsedStored: Partial<Record<keyof MemoryWatchdogSettings, unknown>> = {};
  if (stored) {
    try {
      const value: unknown = JSON.parse(stored);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsedStored = value as Partial<Record<keyof MemoryWatchdogSettings, unknown>>;
      }
    } catch {
      console.warn('[MemoryWatchdog] Stored settings could not be read; using the defaults.');
    }
  }
  const fromStore = mergeSettings(DEFAULT_SETTINGS, parsedStored).settings;
  const environmentValues = Object.fromEntries(
    (Object.keys(ENVIRONMENT_OVERRIDES) as Array<keyof MemoryWatchdogSettings>)
      .map((key) => [key, env[ENVIRONMENT_OVERRIDES[key]]])
      .filter(([, value]) => typeof value === 'string' && value.trim()),
  ) as Partial<Record<keyof MemoryWatchdogSettings, unknown>>;
  const { settings, applied } = mergeSettings(fromStore, environmentValues);
  return { settings, overridden: applied };
}

function readStoredSettings(): string | null {
  return appConfigDb.get(SETTINGS_KEY);
}

/**
 * Validates a settings update from Settings, merges it over the stored
 * settings and saves it. Rejects (400) values out of range and a critical
 * threshold that is not below the warning one, rather than guessing.
 *
 * Used by the memory-watchdog routes, and by the tests (with `store`).
 */
export function saveMemoryWatchdogSettings(
  input: unknown,
  store: { read(): string | null; write(value: string): void } = {
    read: readStoredSettings,
    write: (value) => appConfigDb.set(SETTINGS_KEY, value),
  },
): MemoryWatchdogSettings {
  const update = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const current = resolveMemoryWatchdogSettings({}, store.read()).settings;
  const next: MemoryWatchdogSettings = { ...current };

  if (update.enabled !== undefined) {
    if (typeof update.enabled !== 'boolean') throw invalid('enabled must be true or false.');
    next.enabled = update.enabled;
  }
  if (update.stopOnCritical !== undefined) {
    if (typeof update.stopOnCritical !== 'boolean') throw invalid('stopOnCritical must be true or false.');
    next.stopOnCritical = update.stopOnCritical;
  }
  if (update.warningPercent !== undefined) {
    const value = readPercent(update.warningPercent, MIN_WARNING_PERCENT, MAX_WARNING_PERCENT);
    if (value === null) throw invalid(`The warning threshold must be a whole number from ${MIN_WARNING_PERCENT} to ${MAX_WARNING_PERCENT}.`);
    next.warningPercent = value;
  }
  if (update.criticalPercent !== undefined) {
    const value = readPercent(update.criticalPercent, MIN_CRITICAL_PERCENT, MAX_CRITICAL_PERCENT);
    if (value === null) throw invalid(`The critical threshold must be a whole number from ${MIN_CRITICAL_PERCENT} to ${MAX_CRITICAL_PERCENT}.`);
    next.criticalPercent = value;
  }
  if (!isValidPair(next.warningPercent, next.criticalPercent)) {
    throw invalid('The critical threshold must be lower than the warning threshold.');
  }

  store.write(JSON.stringify(next));
  console.log('[MemoryWatchdog] Settings saved', next);
  return next;
}

function invalid(message: string): AppError {
  return new AppError(message, { code: 'MEMORY_WATCHDOG_SETTINGS_INVALID', statusCode: 400 });
}
