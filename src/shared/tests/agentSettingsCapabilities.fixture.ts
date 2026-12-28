import type { AgentSettingsCapabilities, LLMProvider } from '@/shared/types';

/**
 * The `settings` rows of the server's capability matrix
 * (server/modules/providers/services/provider-capabilities.service.ts), as the
 * settings and MCP module tests feed them to the client. Keep in step with the
 * server; its own test pins the same shape.
 */
const SUPPORTED = { supported: true } as const;
const no = (reason: string) => ({ supported: false as const, reason });
const TABS: AgentSettingsCapabilities['tabs'] = ['account', 'model', 'permissions', 'mcp', 'skills', 'sessions'];

export const AGENT_SETTINGS_CAPABILITIES: Partial<Record<LLMProvider, AgentSettingsCapabilities>> = {
  claude: {
    tabs: TABS,
    permissions: {
      skipPrompts: SUPPORTED,
      ruleStorage: { kind: 'preferences' },
      ruleLists: { allow: SUPPORTED, ask: no('claudeNoAskList'), deny: SUPPORTED },
      ruleSyntax: 'claude-tool',
      quickAddRules: ['Bash(git log:*)', 'Write', 'Read'],
      defaults: [{ key: 'defaultMode', file: '~/.claude/settings.json', options: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] }],
      externalRules: SUPPORTED,
    },
    mcp: {
      scopes: { user: SUPPORTED, project: SUPPORTED, local: SUPPORTED },
      transports: { stdio: SUPPORTED, http: SUPPORTED, sse: SUPPORTED },
      fields: {
        cwd: no('claudeNoMcpCwd'),
        env: SUPPORTED,
        headers: SUPPORTED,
        envVarNames: no('mcpNoEnvVarNames'),
        bearerTokenEnvVar: no('mcpNoBearerTokenEnvVar'),
      },
      configPaths: { user: '~/.claude.json', project: '<project>/.mcp.json', local: '~/.claude.json (projects.<project>)' },
    },
    skills: { support: SUPPORTED, installPath: '~/.claude/skills', commandPrefix: '/' },
    sessions: { ideListing: { mode: 'configurable', ide: 'VS Code' } },
  },
  codex: {
    tabs: TABS,
    permissions: {
      skipPrompts: SUPPORTED,
      ruleStorage: { kind: 'file', path: '~/.codex/rules/cloudcli.rules' },
      ruleLists: { allow: SUPPORTED, ask: SUPPORTED, deny: SUPPORTED },
      ruleSyntax: 'codex-prefix',
      quickAddRules: ['git status', 'npm test'],
      defaults: [
        { key: 'approval_policy', file: '~/.codex/config.toml', options: ['untrusted', 'on-request', 'never'] },
        { key: 'sandbox_mode', file: '~/.codex/config.toml', options: ['read-only', 'workspace-write', 'danger-full-access'] },
      ],
      externalRules: SUPPORTED,
    },
    mcp: {
      scopes: { user: SUPPORTED, project: SUPPORTED, local: no('mcpNoLocalScope') },
      transports: { stdio: SUPPORTED, http: SUPPORTED, sse: no('codexNoSse') },
      fields: { cwd: SUPPORTED, env: SUPPORTED, headers: SUPPORTED, envVarNames: SUPPORTED, bearerTokenEnvVar: SUPPORTED },
      configPaths: { user: '~/.codex/config.toml', project: '<project>/.codex/config.toml' },
    },
    skills: { support: SUPPORTED, installPath: '~/.agents/skills', commandPrefix: '$' },
    sessions: { ideListing: { mode: 'always', ide: 'VS Code', reason: 'codexIdeListingAlways' } },
  },
  antigravity: {
    tabs: TABS,
    permissions: {
      skipPrompts: SUPPORTED,
      ruleStorage: { kind: 'file', path: '~/.gemini/antigravity-cli/settings.json' },
      ruleLists: { allow: SUPPORTED, ask: SUPPORTED, deny: SUPPORTED },
      ruleSyntax: 'antigravity-grant',
      quickAddRules: ['command(git status)'],
      defaults: [{ key: 'toolPermission', file: '~/.gemini/antigravity-cli/settings.json', options: ['always-proceed', 'request-review', 'strict', 'proceed-in-sandbox'] }],
      externalRules: no('antigravityNoOtherRuleFiles'),
    },
    mcp: {
      scopes: { user: SUPPORTED, project: SUPPORTED, local: no('mcpNoLocalScope') },
      transports: { stdio: SUPPORTED, http: SUPPORTED, sse: no('antigravityNoSse') },
      fields: {
        cwd: SUPPORTED,
        env: SUPPORTED,
        headers: SUPPORTED,
        envVarNames: no('mcpNoEnvVarNames'),
        bearerTokenEnvVar: no('mcpNoBearerTokenEnvVar'),
      },
      configPaths: { user: '~/.gemini/config/mcp_config.json', project: '<project>/.agents/mcp_config.json' },
    },
    skills: { support: SUPPORTED, installPath: '~/.gemini/config/skills', commandPrefix: '/' },
    sessions: { ideListing: { mode: 'unsupported', ide: 'Antigravity', reason: 'antigravityIdeListingUnsupported' } },
  },
};

/** The capabilities endpoint's response for the fixture above. */
export const capabilitiesResponse = (): Response => new Response(JSON.stringify({
  success: true,
  data: {
    providers: Object.entries(AGENT_SETTINGS_CAPABILITIES).map(([provider, settings]) => ({ provider, settings })),
  },
}), { status: 200 });
