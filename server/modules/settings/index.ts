// settingsRoutes: used by the server entrypoint to mount protected application-settings endpoints.
// isVsCodeSessionListingEnabled: used by the providers module's Claude runtime to read "Show these sessions in VS Code".
// isQueuedMessageCombiningEnabled: used by the scheduled-messages dispatcher to read "Combine queued messages".
// isInterruptedSessionResumeEnabled: used by the run-recovery module to read "Resume interrupted sessions after a restart".
export {
  isInterruptedSessionResumeEnabled,
  isQueuedMessageCombiningEnabled,
  isVsCodeSessionListingEnabled,
  settingsRoutes,
} from './settings.module.js';
