// The server composition root wires this module up: it reads the runs a
// restart interrupted (collectInterruptedRuns) right after the database is
// ready, starts recording every chat turn in flight
// (initializeInFlightRunTracking), resumes the interrupted ones once it is
// listening (recoverInterruptedRuns) and the network is up
// (waitForAgentNetwork), and marks its own shutdown first thing
// in its signal handler (markServerShuttingDown) so the runs that shutdown
// cuts off keep their rows for the next boot.
export {
  initializeInFlightRunTracking,
  isServerShuttingDown,
  markServerShuttingDown,
} from '@/modules/run-recovery/services/in-flight-run-tracker.service.js';
export { waitForAgentNetwork } from '@/modules/run-recovery/services/agent-network.service.js';
export {
  collectInterruptedRuns,
  // For the scheduled-message dispatcher: which sessions' queues must wait.
  isAwaitingResume,
  recoverInterruptedRuns,
} from '@/modules/run-recovery/services/interrupted-run-recovery.service.js';
