import {
  managedClaudeSettingsPath,
  readClaudeSettingsFile,
} from '@/modules/providers/services/claude-settings-file.service.js';
import { readObjectRecord, readStringArray, resolveClaudeUserSettingsPath } from '@/shared/utils.js';

/**
 * The permission rules one Claude settings file contributes.
 *
 * `status` says whether the rules could be read at all: `missing` means there
 * is no such file, `invalid` means it exists but the CLI would not load it
 * either (unreadable, over its size cap, or not a JSON object). Both report
 * empty rule lists rather than failing the request, so one bad file never hides
 * the others.
 */
type ClaudeSettingsPermissionSource = {
  scope: 'user' | 'managed';
  path: string;
  status: 'ok' | 'missing' | 'invalid';
  allow: string[];
  deny: string[];
  ask: string[];
};

/** Keeps non-empty string rules only, without duplicates, in file order. */
const readRuleList = (value: unknown): string[] => [
  ...new Set((readStringArray(value) ?? []).map((rule) => rule.trim()).filter(Boolean)),
];

async function readPermissionSource(
  scope: ClaudeSettingsPermissionSource['scope'],
  filePath: string,
): Promise<ClaudeSettingsPermissionSource> {
  const empty = { scope, path: filePath, allow: [], deny: [], ask: [] };

  const { status, settings } = await readClaudeSettingsFile(filePath);
  if (status !== 'ok') {
    return { ...empty, status };
  }

  // A file without a `permissions` block is perfectly valid; it just adds no rules.
  const permissions = readObjectRecord(settings.permissions) ?? {};
  return {
    ...empty,
    status: 'ok',
    allow: readRuleList(permissions.allow),
    deny: readRuleList(permissions.deny),
    ask: readRuleList(permissions.ask),
  };
}

/**
 * Read-only view of the permission rules the Claude CLI applies from its own
 * settings files, on top of the allowed/blocked lists CloudCLI passes it.
 *
 * Used by the Claude permissions provider (claude-permissions.provider.ts),
 * which serves these as the read-only rule files of the Permissions tab.
 * Project-level files are left out on purpose: the panel has no project, and
 * those files only apply to chats started inside their project. CloudCLI's only
 * write to the user's file is `permissions.defaultMode`, through that provider.
 */
export const claudeSettingsPermissionsService = {
  /** `managedPath` is only overridden by tests, which cannot write to the system path. */
  async listRuleSources(managedPath: string = managedClaudeSettingsPath()): Promise<ClaudeSettingsPermissionSource[]> {
    return Promise.all([
      readPermissionSource('user', resolveClaudeUserSettingsPath()),
      readPermissionSource('managed', managedPath),
    ]);
  },
};
