import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  readCodexToml,
  resolveCodexHome,
  setCodexTomlRootKeys,
  writeCodexToml,
} from '@/modules/providers/list/codex/codex-config.js';
import type { IProviderPermissions } from '@/shared/interfaces.js';
import type {
  AgentExternalRuleSource,
  AgentPermissionRuleList,
  AgentPermissionSettings,
  AgentPermissionSettingsUpdate,
} from '@/shared/types.js';
import { AppError, writeConfigFileAtomically } from '@/shared/utils.js';

/**
 * The rules file CloudCLI owns. Codex loads every `*.rules` file in
 * `$CODEX_HOME/rules/`, so a file of its own keeps CloudCLI's rules apart from
 * `default.rules`, where Codex itself appends the user's "always allow" answers.
 */
const CLOUDCLI_RULES_FILE = 'cloudcli.rules';

/** Codex's `prefix_rule` decision for each of the Permissions tab's lists. */
const DECISION_BY_LIST: Record<AgentPermissionRuleList, string> = {
  allow: 'allow',
  ask: 'prompt',
  deny: 'forbidden',
};
const LIST_BY_DECISION: Record<string, AgentPermissionRuleList> = {
  allow: 'allow',
  prompt: 'ask',
  forbidden: 'deny',
};

/** `config.toml` keys the tab edits, with the values Codex 0.177 accepts (`codex app-server generate-json-schema`). */
export const CODEX_PERMISSION_DEFAULTS: Record<string, string[]> = {
  approval_policy: ['untrusted', 'on-request', 'never'],
  sandbox_mode: ['read-only', 'workspace-write', 'danger-full-access'],
};

const MAX_RULES_PER_LIST = 200;
const MAX_RULE_TOKENS = 32;
const MAX_TOKEN_LENGTH = 256;

/**
 * Splits a typed command prefix (`git status`, `npm run "my script"`) into the
 * tokens of a `prefix_rule` pattern: whitespace separates tokens, and single or
 * double quotes keep spaces inside one. Throws a 400 for anything Codex could
 * not match as written (control characters, unbalanced quotes, empty).
 */
export function parseCodexCommandPrefix(rule: string): string[] {
  if (/[\u0000-\u001f\u007f]/.test(rule)) {
    throw invalidRule(rule, 'it contains a control character');
  }

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: string | null = null;
  const characters = [...rule.trim()];
  for (let index = 0; index < characters.length; index += 1) {
    const char = characters[index];
    if (quote === '"' && char === '\\' && index + 1 < characters.length) {
      // Inside double quotes a backslash escapes the next character, which is
      // how formatCommandPrefix shows a token holding a quote.
      index += 1;
      current += characters[index];
    } else if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
    } else if (char === '"' || char === '\'') {
      quote = char;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }
  }
  if (quote) {
    throw invalidRule(rule, 'a quote is not closed');
  }
  if (hasToken) {
    tokens.push(current);
  }

  if (tokens.length === 0 || tokens.some((token) => !token)) {
    throw invalidRule(rule, 'it names no command');
  }
  if (tokens.length > MAX_RULE_TOKENS || tokens.some((token) => token.length > MAX_TOKEN_LENGTH)) {
    throw invalidRule(rule, 'it is too long');
  }
  return tokens;
}

/** Shows pattern tokens the way a user types them, quoting tokens with spaces. */
const formatCommandPrefix = (tokens: string[]): string => tokens
  .map((token) => (/[\s"']/.test(token) ? JSON.stringify(token) : token))
  .join(' ');

function invalidRule(rule: string, why: string): AppError {
  return new AppError(`"${rule}" is not a valid Codex command prefix: ${why}.`, {
    code: 'INVALID_PERMISSION_RULE',
    statusCode: 400,
  });
}

/**
 * Prints CloudCLI's rules file. Each token is a JSON string, which is also a
 * valid Starlark string: parsing rejects control characters, so only `\"` and
 * `\\` escapes can appear. Verified with `codex execpolicy check` (0.177.4).
 */
export function printCodexRulesFile(rules: Record<AgentPermissionRuleList, string[]>): string {
  const lines = [
    '# Managed by CloudCLI: Settings -> Agents -> Codex -> Permissions.',
    '# CloudCLI rewrites this file; add rules of your own in another .rules file.',
  ];
  for (const list of ['allow', 'ask', 'deny'] as const) {
    for (const rule of rules[list]) {
      const pattern = parseCodexCommandPrefix(rule).map((token) => JSON.stringify(token)).join(', ');
      lines.push(`prefix_rule(pattern = [${pattern}], decision = "${DECISION_BY_LIST[list]}")`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Reads the `prefix_rule(...)` calls of a rules file. Exact for the file
 * CloudCLI prints; for files written by hand or by Codex it is best effort and
 * shows a rule whose pattern it cannot read as its raw source.
 */
export function readCodexRules(content: string): Record<AgentPermissionRuleList, string[]> {
  const rules: Record<AgentPermissionRuleList, string[]> = { allow: [], ask: [], deny: [] };
  const callPattern = /prefix_rule\s*\(([\s\S]*?)\)\s*(?:\n|$)/g;
  for (const match of content.matchAll(callPattern)) {
    const body = match[1];
    const decision = /decision\s*=\s*["'](\w+)["']/.exec(body)?.[1] ?? 'allow';
    const list = LIST_BY_DECISION[decision];
    if (!list) {
      continue;
    }
    const patternSource = /pattern\s*=\s*(\[[\s\S]*\])/.exec(body)?.[1];
    let shown = patternSource ?? body.trim();
    try {
      const tokens = JSON.parse(patternSource ?? '') as unknown;
      if (Array.isArray(tokens) && tokens.every((token) => typeof token === 'string')) {
        shown = formatCommandPrefix(tokens as string[]);
      }
    } catch {
      // Alternatives or single-quoted strings: shown as written.
    }
    rules[list].push(shown);
  }
  return rules;
}

/** Trims, drops empties and duplicates, validates and caps one list. */
function normalizeRuleList(value: unknown): string[] {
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
  rules.forEach(parseCodexCommandPrefix);
  return rules;
}

/**
 * Codex's permission settings: command prefix rules in
 * `$CODEX_HOME/rules/cloudcli.rules` (allow / prompt / forbidden), which apply
 * to every thread Codex runs, CloudCLI's included; and the `approval_policy`
 * and `sandbox_mode` defaults in `config.toml`, which apply where Codex is
 * started without them (its CLI and IDE extension). CloudCLI's own chats pass
 * both per turn from the composer's permission mode.
 */
export class CodexPermissionsProvider implements IProviderPermissions {
  private rulesDirectory(): string {
    return path.join(resolveCodexHome(), 'rules');
  }

  async read(): Promise<AgentPermissionSettings> {
    const codexHome = resolveCodexHome();
    const { data } = await readCodexToml(path.join(codexHome, 'config.toml'));
    const defaults: Record<string, string | null> = {};
    for (const [key, options] of Object.entries(CODEX_PERMISSION_DEFAULTS)) {
      const value = data[key];
      defaults[key] = value === undefined
        ? null
        : typeof value === 'string' && options.includes(value) ? value : 'custom';
    }

    let ruleFiles: string[] = [];
    try {
      ruleFiles = (await readdir(this.rulesDirectory())).filter((name) => name.endsWith('.rules')).sort();
    } catch {
      // No rules folder yet: no rules.
    }

    let rules: Record<AgentPermissionRuleList, string[]> = { allow: [], ask: [], deny: [] };
    const externalSources: AgentExternalRuleSource[] = [];
    for (const fileName of ruleFiles) {
      const filePath = path.join(this.rulesDirectory(), fileName);
      let content: string;
      try {
        content = await readFile(filePath, 'utf8');
      } catch {
        externalSources.push({ id: fileName, path: filePath, status: 'invalid', allow: [], ask: [], deny: [] });
        continue;
      }
      if (fileName === CLOUDCLI_RULES_FILE) {
        rules = readCodexRules(content);
      } else {
        externalSources.push({ id: fileName, path: filePath, status: 'ok', ...readCodexRules(content) });
      }
    }

    return { rules, defaults, externalSources };
  }

  async write(update: AgentPermissionSettingsUpdate): Promise<AgentPermissionSettings> {
    const codexHome = resolveCodexHome();
    // Everything is validated before the first write, so a bad value changes nothing.
    const defaults = Object.entries(update.defaults ?? {}).map(([key, value]) => {
      const options = CODEX_PERMISSION_DEFAULTS[key];
      if (!options || (value !== null && !options.includes(value))) {
        throw new AppError(`"${String(value)}" is not a value Codex accepts for ${key}.`, {
          code: 'INVALID_PERMISSION_DEFAULT',
          statusCode: 400,
        });
      }
      return [key, value ?? undefined] as const;
    });

    let nextRules: Record<AgentPermissionRuleList, string[]> | null = null;
    if (update.rules) {
      const current = (await this.read()).rules ?? { allow: [], ask: [], deny: [] };
      nextRules = {
        allow: update.rules.allow ? normalizeRuleList(update.rules.allow) : current.allow,
        ask: update.rules.ask ? normalizeRuleList(update.rules.ask) : current.ask,
        deny: update.rules.deny ? normalizeRuleList(update.rules.deny) : current.deny,
      };
    }

    if (defaults.length > 0) {
      const configPath = path.join(codexHome, 'config.toml');
      const document = await readCodexToml(configPath);
      await writeCodexToml(configPath, setCodexTomlRootKeys(document, Object.fromEntries(defaults)), codexHome);
    }
    if (nextRules) {
      await writeConfigFileAtomically(
        path.join(this.rulesDirectory(), CLOUDCLI_RULES_FILE),
        printCodexRulesFile(nextRules),
        { allowedRoot: codexHome },
      );
    }
    return this.read();
  }
}
