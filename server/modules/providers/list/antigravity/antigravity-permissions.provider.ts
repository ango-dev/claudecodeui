import os from 'node:os';
import path from 'node:path';

import type { IProviderPermissions } from '@/shared/interfaces.js';
import type {
  AgentPermissionRuleList,
  AgentPermissionSettings,
  AgentPermissionSettingsUpdate,
} from '@/shared/types.js';
import { AppError, readJsoncConfig, readObjectRecord, writeJsoncConfigEdits } from '@/shared/utils.js';

/** agy's `toolPermission` values (its `/config` "Tool Permission" setting, 1.5.x). */
export const ANTIGRAVITY_TOOL_PERMISSION_OPTIONS = ['always-proceed', 'request-review', 'strict', 'proceed-in-sandbox'];

/**
 * The grant kinds agy's permission rules take (its built-in guide, 1.5.30):
 * `command(<prefix>)`, `read_file(<path>)`, `write_file(<path>)`,
 * `mcp(<server>/<tool>)`, `read_url(<domain>)` and `execute_url(<domain>)`.
 * agy reports any other kind as an invalid rule, so CloudCLI does not write one.
 */
const RULE_PATTERN = /^(command|read_file|write_file|mcp|read_url|execute_url)\((.+)\)$/s;

const MAX_RULES_PER_LIST = 200;
const MAX_RULE_LENGTH = 1024;
const LISTS: AgentPermissionRuleList[] = ['allow', 'ask', 'deny'];

/** The CLI's settings file. agy keeps it in its own app-data folder, apart from the Antigravity app's. */
function antigravitySettingsDirectory(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/** Trims, drops empties and duplicates, and validates one rule list; throws a 400 on a bad rule. */
export function normalizeAntigravityRuleList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new AppError('Permission rule lists must be arrays of strings.', {
      code: 'INVALID_PERMISSION_RULES',
      statusCode: 400,
    });
  }
  const rules = [...new Set((value as string[]).map((rule) => rule.trim()).filter(Boolean))];
  if (rules.length > MAX_RULES_PER_LIST) {
    throw new AppError(`At most ${MAX_RULES_PER_LIST} rules fit one list.`, {
      code: 'INVALID_PERMISSION_RULES',
      statusCode: 400,
    });
  }
  for (const rule of rules) {
    const match = RULE_PATTERN.exec(rule);
    if (!match || !match[2].trim() || rule.length > MAX_RULE_LENGTH || /[\u0000-\u001f\u007f]/.test(rule)) {
      throw new AppError(
        `"${rule}" is not an Antigravity permission rule. Use command(git status), read_file(/path), write_file(/path), mcp(server/tool), read_url(example.com) or execute_url(example.com).`,
        { code: 'INVALID_PERMISSION_RULE', statusCode: 400 },
      );
    }
  }
  return rules;
}

const readRuleList = (value: unknown): string[] => (
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
);

/**
 * Antigravity's permission settings, in the CLI's own
 * `~/.gemini/antigravity-cli/settings.json`: `permissions.allow/ask/deny`
 * grant lists, which `agy acp` honours (fixed in its 1.5.2x changelog), and
 * `toolPermission`, its tool execution policy. Only those keys are touched;
 * everything else in the file, comments included, is left as it is. A file agy
 * could not parse either is refused rather than overwritten.
 */
export class AntigravityPermissionsProvider implements IProviderPermissions {
  private settingsPath(): string {
    return path.join(antigravitySettingsDirectory(), 'settings.json');
  }

  async read(): Promise<AgentPermissionSettings> {
    const { data } = await readJsoncConfig(this.settingsPath());
    const permissions = readObjectRecord(data.permissions) ?? {};
    const toolPermission = data.toolPermission;
    return {
      rules: {
        allow: readRuleList(permissions.allow),
        ask: readRuleList(permissions.ask),
        deny: readRuleList(permissions.deny),
      },
      defaults: {
        toolPermission: toolPermission === undefined
          ? null
          : typeof toolPermission === 'string' && ANTIGRAVITY_TOOL_PERMISSION_OPTIONS.includes(toolPermission)
            ? toolPermission
            : 'custom',
      },
      externalSources: [],
    };
  }

  async write(update: AgentPermissionSettingsUpdate): Promise<AgentPermissionSettings> {
    const edits: Array<{ path: string[]; value: unknown }> = [];
    for (const [key, value] of Object.entries(update.defaults ?? {})) {
      if (key !== 'toolPermission' || (value !== null && !ANTIGRAVITY_TOOL_PERMISSION_OPTIONS.includes(value))) {
        throw new AppError(`"${String(value)}" is not a value Antigravity accepts for ${key}.`, {
          code: 'INVALID_PERMISSION_DEFAULT',
          statusCode: 400,
        });
      }
      edits.push({ path: ['toolPermission'], value: value ?? undefined });
    }
    for (const list of LISTS) {
      const rules = update.rules?.[list];
      if (rules !== undefined) {
        edits.push({ path: ['permissions', list], value: normalizeAntigravityRuleList(rules) });
      }
    }

    if (edits.length > 0) {
      const document = await readJsoncConfig(this.settingsPath());
      // agy's own settings writer keeps the file owner-only.
      await writeJsoncConfigEdits(this.settingsPath(), document, edits, {
        allowedRoot: antigravitySettingsDirectory(),
        mode: 0o600,
      });
    }
    return this.read();
  }
}
