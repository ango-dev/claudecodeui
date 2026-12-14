import path from 'node:path';

import {
  parseCodexToml,
  readCodexToml,
  replaceCodexTomlTable,
  resolveCodexHome,
  writeCodexToml,
} from '@/modules/providers/list/codex/codex-config.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  isDeepEqualJson,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

/** The keys a Codex `mcp_servers` entry gets from CloudCLI's form; any other key is the user's own. */
const FORM_KEYS = [
  'command', 'args', 'env', 'env_vars', 'cwd',
  'url', 'bearer_token_env_var', 'http_headers', 'env_http_headers',
];

/** Drops empty optional values, so an entry carries only what was filled in. */
const withoutEmptyValues = (entry: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(
  Object.entries(entry).filter(([, value]) => {
    if (value === undefined || value === null || value === '') {
      return false;
    }
    if (Array.isArray(value)) {
      return value.length > 0;
    }
    return typeof value !== 'object' || Object.keys(value).length > 0;
  }),
);

/**
 * Codex MCP servers, in `config.toml`'s `[mcp_servers.<name>]` tables:
 *
 * - user scope: `$CODEX_HOME/config.toml` (`~/.codex/config.toml`);
 * - project scope: `<workspace>/.codex/config.toml`, which Codex reads for
 *   trusted projects.
 *
 * Codex speaks stdio and Streamable HTTP (`url`); it has no legacy SSE
 * transport and no per-user `local` scope. Each edit rewrites only that
 * server's table (see codex-config.ts), so the rest of the file, comments
 * included, stays as it was, and keys the form does not show (`enabled`,
 * `startup_timeout_sec`, `enabled_tools`, ...) survive an edit of the entry.
 */
export class CodexMcpProvider extends McpProvider {
  constructor() {
    super('codex', ['user', 'project'], ['stdio', 'http']);
  }

  private resolveConfig(scope: McpScope, workspacePath: string): { filePath: string; allowedRoot: string } {
    if (scope === 'user') {
      const codexHome = resolveCodexHome();
      return { filePath: path.join(codexHome, 'config.toml'), allowedRoot: codexHome };
    }
    return { filePath: path.join(workspacePath, '.codex', 'config.toml'), allowedRoot: workspacePath };
  }

  protected async readScopedServers(scope: McpScope, workspacePath: string): Promise<Record<string, unknown>> {
    const { data } = await readCodexToml(this.resolveConfig(scope, workspacePath).filePath);
    return readObjectRecord(data.mcp_servers) ?? {};
  }

  protected async writeScopedServers(
    scope: McpScope,
    workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const { filePath, allowedRoot } = this.resolveConfig(scope, workspacePath);
    let document = await readCodexToml(filePath);
    const previous = readObjectRecord(document.data.mcp_servers) ?? {};

    let changed = false;
    for (const name of new Set([...Object.keys(previous), ...Object.keys(servers)])) {
      const before = readObjectRecord(previous[name]);
      const next = readObjectRecord(servers[name]);
      if (before === next || (before && next && isDeepEqualJson(before, next))) {
        continue;
      }

      let entry: Record<string, unknown> | undefined;
      if (next) {
        const kept = { ...(before ?? {}) };
        for (const key of FORM_KEYS) {
          delete kept[key];
        }
        entry = { ...kept, ...withoutEmptyValues(next) };
      }
      const text = replaceCodexTomlTable(document, ['mcp_servers', name], entry);
      document = parseCodexToml(text);
      changed = true;
    }

    if (changed) {
      await writeCodexToml(filePath, document.text, allowedRoot);
    }
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }

      return {
        command: input.command,
        args: input.args ?? [],
        env: input.env ?? {},
        env_vars: input.envVars ?? [],
        cwd: input.cwd,
      };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }

    return {
      url: input.url,
      bearer_token_env_var: input.bearerTokenEnvVar,
      http_headers: input.headers ?? {},
      env_http_headers: input.envHttpHeaders ?? {},
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    if (!rawConfig || typeof rawConfig !== 'object') {
      return null;
    }

    const config = rawConfig as Record<string, unknown>;
    if (typeof config.command === 'string') {
      return {
        provider: 'codex',
        name,
        scope,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
        cwd: readOptionalString(config.cwd),
        envVars: readStringArray(config.env_vars),
      };
    }

    if (typeof config.url === 'string') {
      return {
        provider: 'codex',
        name,
        scope,
        transport: 'http',
        url: config.url,
        headers: readStringRecord(config.http_headers),
        bearerTokenEnvVar: readOptionalString(config.bearer_token_env_var),
        envHttpHeaders: readStringRecord(config.env_http_headers),
      };
    }

    return null;
  }
}

