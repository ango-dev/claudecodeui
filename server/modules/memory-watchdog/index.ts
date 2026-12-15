// initializeMemoryWatchdog / closeMemoryWatchdog: used by the server entrypoint
// to start the watchdog once it listens and to stop it on shutdown.
// memoryWatchdogRoutes: used by the server entrypoint to mount the watchdog's
// Settings endpoints under /api/memory-watchdog.
export {
  closeMemoryWatchdog,
  initializeMemoryWatchdog,
  memoryWatchdogRoutes,
} from '@/modules/memory-watchdog/memory-watchdog.module.js';
// scanProcesses / readProcessStartTime: used by the run-recovery module to
// find, at boot, the agent processes the previous server left running for the
// sessions it interrupted (by their CLOUDCLI_SESSION_ID tag) and to make sure a
// pid it signals is still the process it found.
export {
  readProcessStartTime,
  scanProcesses,
} from '@/modules/memory-watchdog/memory-watchdog.proc.js';
