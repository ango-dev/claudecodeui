import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import '@/modules/i18n';
import PermissionsContent from '@/modules/settings/tabs/agents-settings/sections/content/PermissionsContent';
import { AGENT_SETTINGS_CAPABILITIES } from '@/shared/tests/agentSettingsCapabilities.fixture';
import type { AgentExternalRuleSource, AgentPermissionSettings, AgentProvider } from '@/shared/types';

// The Permissions tab is one component for every agent. Claude's tool lists
// are CloudCLI preferences; Codex's and Antigravity's lists and every agent's
// config defaults are read from and written to the agent's own files through
// the permissions endpoint.

const permissions = vi.fn<(agent: string) => Promise<Response>>();
const savePermissions = vi.fn<(agent: string, update: unknown) => Promise<Response>>();

// Only the endpoints are stubbed; `readApiJson` stays real so the panel parses
// the same envelope the server sends.
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: {
    providers: {
      permissions: (agent: string) => permissions(agent),
      savePermissions: (agent: string, update: unknown) => savePermissions(agent, update),
    },
  },
}));

const ok = (data: AgentPermissionSettings) => new Response(JSON.stringify({ success: true, data }), { status: 200 });

const source = (overrides: Partial<AgentExternalRuleSource>): AgentExternalRuleSource => ({
  id: 'user',
  path: '/home/me/.claude/settings.json',
  status: 'ok',
  allow: [],
  deny: [],
  ask: [],
  ...overrides,
});

const claudeSettings = (externalSources: AgentExternalRuleSource[]): AgentPermissionSettings => ({
  rules: null,
  defaults: { defaultMode: null },
  externalSources,
});

const renderPermissions = (agent: AgentProvider, onPreferencesChange = vi.fn()) => {
  render(
    <PermissionsContent
      agent={agent}
      capabilities={AGENT_SETTINGS_CAPABILITIES[agent]!.permissions}
      preferences={{ skipPermissions: false, allow: agent === 'claude' ? ['Bash(make:*)'] : [], deny: [] }}
      onPreferencesChange={onPreferencesChange}
    />,
  );
  return { onPreferencesChange };
};

// The label and the rules of one Allow/Ask/Deny group, so a rule shown under
// the wrong label (a deny rule presented as allowed) fails the test.
const ruleGroup = (id: string, key: 'allow' | 'ask' | 'deny') => {
  const group = screen.getByTestId(`external-rule-source-${id}-${key}`);
  return {
    label: group.firstElementChild?.textContent,
    rules: within(group).getAllByRole('listitem').map((item) => item.textContent),
  };
};

beforeEach(() => {
  permissions.mockReset();
  savePermissions.mockReset();
});

describe('Claude permissions: rules from the Claude settings files', () => {
  it('lists the user file rules grouped by allow, ask and deny, with the file path and the read-only note', async () => {
    permissions.mockResolvedValue(ok(claudeSettings([
      source({ allow: ['Bash(npm run test:*)', 'WebFetch'], ask: ['Bash(git push:*)'], deny: ['Bash(rm:*)'] }),
      source({ id: 'managed', path: '/etc/claude-code/managed-settings.json', status: 'missing' }),
    ])));
    renderPermissions('claude');
    // Until the server answers, the panel says it is loading rather than "no rules".
    expect(screen.getByText('Loading rules…')).toBeTruthy();

    const card = await screen.findByTestId('external-rule-source-user');
    expect(screen.queryByText('Loading rules…')).toBeNull();
    expect(within(card).getByText('Your settings')).toBeTruthy();
    expect(within(card).getByText('/home/me/.claude/settings.json')).toBeTruthy();
    expect(ruleGroup('user', 'allow')).toEqual({ label: 'Allow', rules: ['Bash(npm run test:*)', 'WebFetch'] });
    expect(ruleGroup('user', 'ask')).toEqual({ label: 'Ask', rules: ['Bash(git push:*)'] });
    expect(ruleGroup('user', 'deny')).toEqual({ label: 'Deny', rules: ['Bash(rm:*)'] });
    // Read-only: no remove buttons inside the file card.
    expect(within(card).queryByRole('button')).toBeNull();

    const section = screen.getByTestId('external-rule-sources');
    expect(section.textContent).toContain('Rules from Claude settings files');
    expect(section.textContent).toContain('on top of the lists above');
    expect(section.textContent).toContain('edit them in the files');
    expect(section.textContent).toContain('ignores allow rules in .claude/settings.json until the folder is trusted');
    // A managed file that does not exist is the normal case and stays hidden.
    expect(screen.queryByTestId('external-rule-source-managed')).toBeNull();
    // The UI's own list is still there and unchanged.
    expect(screen.getByText('Bash(make:*)')).toBeTruthy();
  });

  it('shows the managed settings file when one exists', async () => {
    permissions.mockResolvedValue(ok(claudeSettings([
      source({ status: 'missing' }),
      source({ id: 'managed', path: '/etc/claude-code/managed-settings.json', deny: ['WebSearch'] }),
    ])));
    renderPermissions('claude');

    const managed = await screen.findByTestId('external-rule-source-managed');
    expect(within(managed).getByText('Managed settings (administrator)')).toBeTruthy();
    expect(ruleGroup('managed', 'deny')).toEqual({ label: 'Deny', rules: ['WebSearch'] });
    expect(within(screen.getByTestId('external-rule-source-user')).getByText('File not found, so it adds no rules.')).toBeTruthy();
  });

  it('says a file could not be read instead of showing rules when its JSON is invalid', async () => {
    permissions.mockResolvedValue(ok(claudeSettings([source({ status: 'invalid' })])));
    renderPermissions('claude');

    const card = await screen.findByTestId('external-rule-source-user');
    expect(card.textContent).toContain('This file could not be read. Check that it is valid JSON.');
  });

  it('keeps the panel usable and shows a short hint when the rules cannot be loaded', async () => {
    permissions.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPermissions('claude');

    expect(await screen.findByText('Could not load the rules from the Claude settings files.')).toBeTruthy();
    expect(screen.getByText('Allowed Tools')).toBeTruthy();
    // Claude's lists are preferences: they stay editable without the server.
    expect(within(screen.getByTestId('permission-rules-allow')).getByRole('textbox').hasAttribute('disabled')).toBe(false);
  });

  it('edits the allowed tools as preferences, never through the endpoint', async () => {
    permissions.mockResolvedValue(ok(claudeSettings([])));
    const { onPreferencesChange } = renderPermissions('claude');

    fireEvent.click(within(screen.getByTestId('permission-rules-allow')).getByRole('button', { name: 'Write' }));
    expect(onPreferencesChange).toHaveBeenCalledWith({ skipPermissions: false, allow: ['Bash(make:*)', 'Write'], deny: [] });
    expect(savePermissions).not.toHaveBeenCalled();
  });

  it('writes the default permission mode into Claude\'s settings file', async () => {
    permissions.mockResolvedValue(ok(claudeSettings([])));
    savePermissions.mockResolvedValue(ok({ ...claudeSettings([]), defaults: { defaultMode: 'plan' } }));
    renderPermissions('claude');

    const select = await screen.findByLabelText('Default permission mode');
    await waitFor(() => expect(select.hasAttribute('disabled')).toBe(false));
    fireEvent.change(select, { target: { value: 'plan' } });
    await waitFor(() => expect(savePermissions).toHaveBeenCalledWith('claude', { defaults: { defaultMode: 'plan' } }));
  });
});

describe('Codex permissions: rules in ~/.codex/rules, defaults in config.toml', () => {
  const codexSettings: AgentPermissionSettings = {
    rules: { allow: ['git status'], ask: [], deny: [] },
    defaults: { approval_policy: null, sandbox_mode: 'workspace-write' },
    externalSources: [{ id: 'default.rules', path: '/home/me/.codex/rules/default.rules', status: 'ok', allow: ['cargo test'], ask: [], deny: [] }],
  };

  it('adds a rule through the endpoint and shows what the server wrote', async () => {
    permissions.mockResolvedValue(ok(codexSettings));
    savePermissions.mockResolvedValue(ok({ ...codexSettings, rules: { allow: ['git status'], ask: [], deny: ['rm -rf'] } }));
    renderPermissions('codex');

    const deny = screen.getByTestId('permission-rules-deny');
    await waitFor(() => expect(within(deny).getByRole('textbox').hasAttribute('disabled')).toBe(false));
    fireEvent.change(within(deny).getByRole('textbox'), { target: { value: 'rm -rf' } });
    fireEvent.keyDown(within(deny).getByRole('textbox'), { key: 'Enter' });

    await waitFor(() => expect(savePermissions).toHaveBeenCalledWith('codex', { rules: { deny: ['rm -rf'] } }));
    expect(await within(deny).findByText('rm -rf')).toBeTruthy();
    expect(ruleGroup('default.rules', 'allow')).toEqual({ label: 'Allow', rules: ['cargo test'] });
    expect(screen.getByDisplayValue('Workspace write')).toBeTruthy();
  });

  it('keeps a refused rule in the input and says why', async () => {
    permissions.mockResolvedValue(ok(codexSettings));
    savePermissions.mockResolvedValue(new Response(JSON.stringify({
      success: false,
      error: { code: 'INVALID_PERMISSION_RULE', message: '"git \\"x" is not a valid Codex command prefix: a quote is not closed.' },
    }), { status: 400 }));
    renderPermissions('codex');

    const allow = screen.getByTestId('permission-rules-allow');
    await waitFor(() => expect(within(allow).getByRole('textbox').hasAttribute('disabled')).toBe(false));
    fireEvent.change(within(allow).getByRole('textbox'), { target: { value: 'git "x' } });
    fireEvent.keyDown(within(allow).getByRole('textbox'), { key: 'Enter' });

    expect((await screen.findByRole('alert')).textContent).toContain('a quote is not closed');
    expect(within(allow).getByDisplayValue('git "x')).toBeTruthy();
  });
});
