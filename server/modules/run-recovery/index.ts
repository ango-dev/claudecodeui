// The server composition root wires this module up: it reads the runs a
// restart interrupted (collectInterruptedRuns) right after the database is
// ready, starts recording every chat turn in flight
// (initializeInFlightRunTracking), resumes the interrupted ones once it is
// listening (recoverInterruptedRuns), and marks its own shutdown first thing
// in its signal handler (markServerShuttingDown) so the runs that shutdown
// cuts off keep their rows for the next boot.
export {
  initializeInFlightRunTracking,
  markServerShuttingDown,
} from '@/modules/run-recovery/services/in-flight-run-tracker.service.js';
export {
  collectInterruptedRuns,
  recoverInterruptedRuns,
} from '@/modules/run-recovery/services/interrupted-run-recovery.service.js';
