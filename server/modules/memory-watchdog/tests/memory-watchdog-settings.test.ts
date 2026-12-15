import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveMemoryWatchdogSettings,
  saveMemoryWatchdogSettings,
} from '@/modules/memory-watchdog/memory-watchdog.settings.js';
import { AppError } from '@/shared/utils.js';

const DEFAULTS = { enabled: true, warningPercent: 15, criticalPercent: 5, stopOnCritical: true };

test('defaults: on, 15% and 5%, stopping on', () => {
  assert.deepEqual(resolveMemoryWatchdogSettings({}, null), { settings: DEFAULTS, overridden: [] });
});

test('stored values apply; unreadable or out-of-range ones keep the default', () => {
  assert.deepEqual(
    resolveMemoryWatchdogSettings({}, JSON.stringify({ enabled: false, warningPercent: 20, criticalPercent: 8, stopOnCritical: false })).settings,
    { enabled: false, warningPercent: 20, criticalPercent: 8, stopOnCritical: false },
  );
  assert.deepEqual(resolveMemoryWatchdogSettings({}, JSON.stringify({ warningPercent: 99, criticalPercent: 'x' })).settings, DEFAULTS);
  assert.deepEqual(resolveMemoryWatchdogSettings({}, '{not json').settings, DEFAULTS);
  // A pair that cannot work together falls back to the default pair.
  assert.deepEqual(resolveMemoryWatchdogSettings({}, JSON.stringify({ warningPercent: 4, criticalPercent: 10 })).settings, DEFAULTS);
});

test('environment variables win over stored values and are reported as pinned', () => {
  const { settings, overridden } = resolveMemoryWatchdogSettings({
    CLOUDCLI_MEMORY_WATCHDOG: 'off',
    CLOUDCLI_MEMORY_CRITICAL_PERCENT: '3',
    CLOUDCLI_MEMORY_STOP_ON_CRITICAL: 'false',
    CLOUDCLI_MEMORY_WARNING_PERCENT: 'nonsense',
  }, JSON.stringify({ enabled: true, warningPercent: 12 }));
  assert.deepEqual(settings, { enabled: false, warningPercent: 12, criticalPercent: 3, stopOnCritical: false });
  assert.deepEqual(overridden.sort(), ['criticalPercent', 'enabled', 'stopOnCritical']);
});

test('saving merges a partial update over the stored settings and validates it', () => {
  let stored: string | null = null;
  const store = { read: () => stored, write: (value: string) => { stored = value; } };

  assert.deepEqual(saveMemoryWatchdogSettings({ warningPercent: 20 }, store), { ...DEFAULTS, warningPercent: 20 });
  assert.deepEqual(saveMemoryWatchdogSettings({ stopOnCritical: false }, store), { ...DEFAULTS, warningPercent: 20, stopOnCritical: false });

  const refused = (input: unknown) => assert.throws(
    () => saveMemoryWatchdogSettings(input, store),
    (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'MEMORY_WATCHDOG_SETTINGS_INVALID',
  );
  refused({ criticalPercent: 20 });
  refused({ warningPercent: 0 });
  refused({ warningPercent: 12.5 });
  refused({ enabled: 'yes' });
  // Nothing refused was written.
  assert.deepEqual(JSON.parse(stored ?? '{}'), { ...DEFAULTS, warningPercent: 20, stopOnCritical: false });
});
