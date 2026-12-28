import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

import '@/modules/i18n';
import { capabilitiesResponse } from '@/shared/tests/agentSettingsCapabilities.fixture';
import type { AgentPermissionPreferences, AgentProvider, ProviderAuthStatus } from '@/shared/types';

// Claude Code, Codex and Antigravity are always listed; Cursor and OpenCode are
// turned off. Every agent shows the same five tabs, drawn from the server's
// capability matrix; what an agent cannot do is shown disabled with the
// reason, never left out.

const permissionSettings: Record<string, unknown> = {
  claude: { rules: null, defaults: { defaultMode: null }, externalSources: [] },
  codex: { rules: { allow: ['git status'], ask: [], deny: [] }, defaults: { approval_policy: null, sandbox_mode: null }, externalSources: [] },
  antigravity: { rules: { allow: [], ask: [], deny: [] }, defaults: { toolPermission: 'strict' }, externalSources: [] },
};

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: {
    providers: {
      capabilities: async () => capabilitiesResponse(),
      // The CLI version row asks the server; that request just never answers here.
      cliStatus: () => new Promise<Response>(() => {}),
      permissions: async (agent: string) => new Response(JSON.stringify({ success: true, data: permissionSettings[agent] })),
    },
  },
}));

vi.mock('@/modules/mcp', () => ({
  McpServers: ({ selectedProvider }: { selectedProvider: string }) => <div>mcp:{selectedProvider}</div>,
}));

vi.mock('@/modules/skills', () => ({
  ProviderSkills: ({ selectedProvider }: { selectedProvider: string }) => <div>skills:{selectedProvider}</div>,
}));

const { default: AgentsSettingsTab } = await import('@/modules/settings/tabs/agents-settings/AgentsSettingsTab');

const signedOut: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
const signedIn: ProviderAuthStatus = { authenticated: true, email: 'dev@example.com', method: 'oauth', error: null, loading: false };
const noPreferences: AgentPermissionPreferences = { skipPermissions: false, allow: [], deny: [] };

const renderTab = (antigravityStatus: ProviderAuthStatus = signedOut, onProviderLogin = vi.fn()) => {
  const providerAuthStatus: Record<AgentProvider, ProviderAuthStatus> = {
    claude: signedIn,
    cursor: signedOut,
    codex: signedOut,
    opencode: signedOut,
    antigravity: antigravityStatus,
  };
  const onPermissionPreferencesChange = vi.fn();
  render(
    <AgentsSettingsTab
      providerAuthStatus={providerAuthStatus}
      onProviderLogin={onProviderLogin}
      permissionPreferencesByAgent={{
        claude: { skipPermissions: false, allow: ['Bash(make:*)'], deny: [] },
        codex: noPreferences,
        antigravity: noPreferences,
      }}
      onPermissionPreferencesChange={onPermissionPreferencesChange}
      projects={[]}
    />,
  );
  return { onProviderLogin, onPermissionPreferencesChange };
};

const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'));

describe('Settings -> Agents', () => {
  it('lists exactly Claude Code, Codex and Antigravity', async () => {
    renderTab();
    await screen.findAllByRole('tab');

    // The three agent pills come first; the account panel's own logo follows them.
    const pillLogos = screen.getAllByRole('img').slice(0, 4).map((logo) => logo.getAttribute('aria-label'));
    expect(pillLogos).toEqual(['Claude', 'Codex', 'Antigravity', 'Claude']);
    expect(screen.queryByText('Cursor')).toBeNull();
    expect(screen.queryByText('OpenCode')).toBeNull();
  });

  it('gives every agent the same tabs in the same order, and keeps the selected tab across agents', async () => {
    renderTab();
    await screen.findAllByRole('tab');
    const expected = ['Account', 'Model', 'Permissions', 'MCP Servers', 'Skills', 'Sessions'];

    expect(tabNames()).toEqual(expected);
    fireEvent.click(screen.getByRole('tab', { name: 'MCP Servers' }));
    for (const [agent, label] of [['codex', 'Codex'], ['antigravity', 'Antigravity'], ['claude', 'Claude']] as const) {
      fireEvent.click(screen.getByText(label));
      expect(tabNames()).toEqual(expected);
      expect(screen.getByText(`mcp:${agent}`)).toBeTruthy();
    }
    fireEvent.click(screen.getByText('Antigravity'));
    fireEvent.click(screen.getByRole('tab', { name: 'Skills' }));
    expect(screen.getByText('skills:antigravity')).toBeTruthy();
  });

  it('shows the signed-out account panel and runs its login when selected', async () => {
    const { onProviderLogin } = renderTab();
    await screen.findAllByRole('tab');

    fireEvent.click(screen.getByText('Antigravity'));

    expect(screen.getByText('Google Antigravity CLI assistant')).toBeTruthy();
    expect(screen.getByText('Not connected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Login/ }));
    expect(onProviderLogin).toHaveBeenCalledWith('antigravity');
  });

  it('shows who is signed in', async () => {
    renderTab(signedIn);
    await screen.findAllByRole('tab');

    fireEvent.click(screen.getByText('Antigravity'));

    expect(screen.getByText('Logged in as dev@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Re-login/ })).toBeTruthy();
  });

  it('draws the same IDE listing switch for every agent: live for Claude, fixed and explained for the others', async () => {
    renderTab();
    await screen.findAllByRole('tab');
    fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));

    const claudeSwitch = screen.getByRole('switch', { name: 'Show these sessions in VS Code' });
    expect(claudeSwitch.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByTestId('unsupported-setting-note')).toBeNull();

    fireEvent.click(screen.getByText('Codex'));
    const codexSwitch = screen.getByRole('switch', { name: 'Show these sessions in VS Code' });
    expect(codexSwitch.hasAttribute('disabled')).toBe(true);
    expect(codexSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('unsupported-setting-note').textContent).toContain('Codex has no option to change that');

    fireEvent.click(screen.getByText('Antigravity'));
    const agySwitch = screen.getByRole('switch', { name: 'Show these sessions in Antigravity' });
    expect(agySwitch.hasAttribute('disabled')).toBe(true);
    expect(agySwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('unsupported-setting-note').textContent).toContain('agy has no option to show them there');
  });

  it('draws the same permission lists for every agent, with Claude\'s ask list disabled and explained', async () => {
    renderTab();
    await screen.findAllByRole('tab');
    fireEvent.click(screen.getByRole('tab', { name: 'Permissions' }));

    const claudeAsk = screen.getByTestId('permission-rules-ask');
    expect(within(claudeAsk).getByRole('textbox').hasAttribute('disabled')).toBe(true);
    expect(within(claudeAsk).getByTestId('unsupported-setting-note').textContent).toContain('it has no list for asking');
    expect(within(screen.getByTestId('permission-rules-allow')).getByText('Bash(make:*)')).toBeTruthy();

    fireEvent.click(screen.getByText('Codex'));
    expect(await within(screen.getByTestId('permission-rules-allow')).findByText('git status')).toBeTruthy();
    for (const list of ['allow', 'ask', 'deny']) {
      expect(within(screen.getByTestId(`permission-rules-${list}`)).queryByTestId('unsupported-setting-note')).toBeNull();
    }
    expect(screen.getByTestId('permission-rule-storage').textContent).toContain('~/.codex/rules/cloudcli.rules');

    fireEvent.click(screen.getByText('Antigravity'));
    expect(await screen.findByDisplayValue('Strict')).toBeTruthy();
    expect(within(screen.getByTestId('external-rule-sources')).getByTestId('unsupported-setting-note')).toBeTruthy();
  });

  it('saves "Skip permission prompts" for Codex as its own preference', async () => {
    const { onPermissionPreferencesChange } = renderTab();
    await screen.findAllByRole('tab');
    fireEvent.click(screen.getByText('Codex'));
    fireEvent.click(screen.getByRole('tab', { name: 'Permissions' }));

    fireEvent.click(screen.getByRole('checkbox'));
    expect(onPermissionPreferencesChange).toHaveBeenCalledWith('codex', { skipPermissions: true, allow: [], deny: [] });
  });
});
