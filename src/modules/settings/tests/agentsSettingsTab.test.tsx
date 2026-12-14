import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { AgentProvider, ProviderAuthStatus } from '@/shared/types';

// Claude Code, Codex and Antigravity are always listed; Cursor and OpenCode are
// turned off, and there is no "Show other agents" switch any more. Antigravity
// offers the panels it really has (account, MCP and skills; no permissions page).

// The CLI version row asks the server; that request just never answers here.
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: { providers: { cliStatus: () => new Promise<Response>(() => {}) } },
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

const renderTab = (antigravityStatus: ProviderAuthStatus = signedOut, onProviderLogin = vi.fn()) => {
  const providerAuthStatus: Record<AgentProvider, ProviderAuthStatus> = {
    claude: signedIn,
    cursor: signedOut,
    codex: signedOut,
    opencode: signedOut,
    antigravity: antigravityStatus,
  };
  render(
    <AgentsSettingsTab
      providerAuthStatus={providerAuthStatus}
      onProviderLogin={onProviderLogin}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={() => {}}
      cursorPermissions={{ allowedCommands: [], disallowedCommands: [], skipPermissions: false }}
      onCursorPermissionsChange={() => {}}
      codexPermissionMode="default"
      onCodexPermissionModeChange={() => {}}
      projects={[]}
    />,
  );
  return { onProviderLogin };
};

describe('Antigravity in Settings -> Agents', () => {
  it('lists exactly Claude Code, Codex and Antigravity, with no switch to show more', () => {
    renderTab();

    // The three agent pills come first; the account panel's own logo follows them.
    const pillLogos = screen.getAllByRole('img').slice(0, 4).map((logo) => logo.getAttribute('aria-label'));
    expect(pillLogos).toEqual(['Claude', 'Codex', 'Antigravity', 'Claude']);
    expect(screen.getByText('Antigravity')).toBeTruthy();
    expect(screen.getByText('Codex')).toBeTruthy();
    expect(screen.queryByText('Cursor')).toBeNull();
    expect(screen.queryByText('OpenCode')).toBeNull();
    expect(screen.queryByText(/Show other agents/i)).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows the signed-out account panel and runs its login when selected', () => {
    const { onProviderLogin } = renderTab();

    fireEvent.click(screen.getByText('Antigravity'));

    expect(screen.getByText('Google Antigravity CLI assistant')).toBeTruthy();
    expect(screen.getByText('Not connected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Login/ }));
    expect(onProviderLogin).toHaveBeenCalledWith('antigravity');
  });

  it('shows who is signed in', () => {
    renderTab(signedIn);

    fireEvent.click(screen.getByText('Antigravity'));

    expect(screen.getByText('Logged in as dev@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Re-login/ })).toBeTruthy();
  });

  it('offers account, MCP and skills, but no permissions panel', () => {
    renderTab();

    fireEvent.click(screen.getByText('Antigravity'));

    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs).toEqual(['Account', 'MCP Servers', 'Skills']);
    fireEvent.click(screen.getByRole('tab', { name: 'MCP Servers' }));
    expect(screen.getByText('mcp:antigravity')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Skills' }));
    expect(screen.getByText('skills:antigravity')).toBeTruthy();
  });
});
