import path from 'node:path';

import { claudeSettingsPermissionsService } from '@/modules/providers/services/claude-settings-permissions.service.js';
import type { IProviderPermissions } from '@/shared/interfaces.js';
import type { AgentPermissionSettings, AgentPermissionSettingsUpdate } from '@/shared/types.js';
import {
  AppError,
  readJsoncConfig,
  readObjectRecord,
  resolveClaudeUserSettingsPath,
  writeJsoncConfigEdits,
} from '@/shared/utils.js';

/**
 * The values Claude Code accepts for `permissions.defaultMode`
 * (`PermissionMode` in @anthropic-ai/claude-agent-sdk's sdk.d.ts).
 */
export const CLAUDE_DEFAULT_MODE_OPTIONS = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

/**
 * Claude Code's permission settings in its own files. The allowed and blocked
 * tool lists are CloudCLI preferences sent with every run (so `rules` is null
 * here); what lives in Claude's files is `permissions.defaultMode` in the
 * user's `~/.claude/settings.json`, which a chat in the composer's Default mode
 * starts in (the runtime leaves the SDK's mode unset for it), and the read-only
 * allow/ask/deny rules of the user and managed settings files.
 */
export class ClaudePermissionsProvider implements IProviderPermissions {
  async read(): Promise<AgentPermissionSettings> {
    let defaultMode: string | null = null;
    try {
      const { data } = await readJsoncConfig(resolveClaudeUserSettingsPath());
      const value = readObjectRecord(data.permissions)?.defaultMode;
      defaultMode = value === undefined
        ? null
        : typeof value === 'string' && CLAUDE_DEFAULT_MODE_OPTIONS.includes(value) ? value : 'custom';
    } catch {
      // An unreadable file is reported in externalSources below; it sets no default.
    }

    const sources = await claudeSettingsPermissionsService.listRuleSources();
    return {
      rules: null,
      defaults: { defaultMode },
      externalSources: sources.map(({ scope, ...source }) => ({ id: scope, ...source })),
    };
  }

  async write(update: AgentPermissionSettingsUpdate): Promise<AgentPermissionSettings> {
    if (update.rules) {
      throw new AppError('Claude Code\'s tool lists are saved as preferences, not through this endpoint.', {
        code: 'PERMISSION_RULES_NOT_FILE_BACKED',
        statusCode: 400,
      });
    }

    const edits = Object.entries(update.defaults ?? {}).map(([key, value]) => {
      if (key !== 'defaultMode' || (value !== null && !CLAUDE_DEFAULT_MODE_OPTIONS.includes(value))) {
        throw new AppError(`"${String(value)}" is not a value Claude Code accepts for ${key}.`, {
          code: 'INVALID_PERMISSION_DEFAULT',
          statusCode: 400,
        });
      }
      return { path: ['permissions', 'defaultMode'], value: value ?? undefined };
    });

    if (edits.length > 0) {
      const settingsPath = resolveClaudeUserSettingsPath();
      const document = await readJsoncConfig(settingsPath);
      await writeJsoncConfigEdits(settingsPath, document, edits, { allowedRoot: path.dirname(settingsPath) });
    }
    return this.read();
  }
}
