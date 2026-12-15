import express from 'express';

import type { MemoryWatchdogSettings } from '@/shared/types.js';

/** What the routes need from the module: its status, its settings, and saving them. */
type MemoryWatchdogRouteService = {
  getState(): {
    settings: MemoryWatchdogSettings;
    overridden: Array<keyof MemoryWatchdogSettings>;
    status: unknown;
  };
  saveSettings(input: unknown): void;
};

/**
 * The memory watchdog's Settings endpoints:
 * - `GET /` returns the settings, which of them an environment variable pins,
 *   and the watchdog's current status (memory left, level, last action).
 * - `PUT /settings` saves a partial update and returns the same view;
 *   invalid values are refused with 400.
 *
 * Used by memory-watchdog.module.ts, which mounts it with the real service.
 */
export function createMemoryWatchdogRouter(service: MemoryWatchdogRouteService): express.Router {
  const router = express.Router();

  router.get('/', (_req, res, next) => {
    try {
      res.json({ success: true, data: service.getState() });
    } catch (error) {
      next(error);
    }
  });

  router.put('/settings', (req, res, next) => {
    try {
      service.saveSettings(req.body ?? {});
      res.json({ success: true, data: service.getState() });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
