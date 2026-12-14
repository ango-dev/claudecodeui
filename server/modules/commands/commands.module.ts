import * as fs from 'node:fs/promises';
import os from 'node:os';

import { listClaudeCodeCommands, providerModelsService } from '@/modules/providers/index.js';
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import { createCommandsRouter } from './commands.routes.js';
import { createCustomCommandsService } from './services/custom-commands.service.js';

/** Commands router assembled for the authenticated server mount. */
export const commandsRoutes = createCommandsRouter({
  fileSystem: fs,
  homeDirectory: os.homedir,
  appRoot: findApplicationRoot(getModuleDirectory(import.meta.url)),
  models: providerModelsService,
  claudeCodeCommands: listClaudeCodeCommands,
  runtime: {
    uptime: process.uptime,
    memoryUsage: process.memoryUsage,
    version: process.version,
    platform: process.platform,
    pid: process.pid,
  },
});

/**
 * Custom commands on the real disk, the user's home folder read at each call.
 * Used by the scheduled-messages dispatcher to expand a scheduled custom
 * command when it is sent, exactly as the commands router expands one for the
 * composer.
 */
export const customCommandsService = createCustomCommandsService({
  fileSystem: fs,
  homeDirectory: os.homedir,
});
