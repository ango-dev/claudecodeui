// commandsRoutes: used by the server entrypoint to mount protected slash-command endpoints.
export { commandsRoutes } from './commands.module.js';
// customCommandsService: used by the scheduled-messages dispatcher to expand a
// scheduled custom command at send time, as the composer's send does.
export { customCommandsService } from './commands.module.js';
// isBuiltInCommandName: used by the scheduled-messages service to refuse
// scheduling a command the app runs itself.
export { isBuiltInCommandName } from './services/built-in-commands.service.js';
