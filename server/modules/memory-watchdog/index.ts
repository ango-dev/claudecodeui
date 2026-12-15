// initializeMemoryWatchdog / closeMemoryWatchdog: used by the server entrypoint
// to start the watchdog once it listens and to stop it on shutdown.
// memoryWatchdogRoutes: used by the server entrypoint to mount the watchdog's
// Settings endpoints under /api/memory-watchdog.
export {
  closeMemoryWatchdog,
  initializeMemoryWatchdog,
  memoryWatchdogRoutes,
} from '@/modules/memory-watchdog/memory-watchdog.module.js';
