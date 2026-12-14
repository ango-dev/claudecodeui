import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import '@/modules/i18n';
import McpServerFormModal from '@/modules/mcp/McpServerFormModal';
import { createMcpPayloadFromForm, mcpPayloadOptions } from '@/modules/mcp/utils/mcpFormatting';
import { MCP_ALL_AGENTS_CAPABILITIES } from '@/shared/constants';
import { AGENT_SETTINGS_CAPABILITIES } from '@/shared/tests/agentSettingsCapabilities.fixture';
import type { LLMProvider, McpFormState } from '@/shared/types';

// One MCP form for every agent: the scopes, transports and fields an agent
// lacks are drawn disabled with the reason, from the capability matrix.

const renderForm = (provider: LLMProvider, onSubmit = vi.fn(async () => {})) => {
  render(
    <McpServerFormModal
      provider={provider}
      editingServer={null}
      currentProjects={[{ projectId: 'p', displayName: 'Project', fullPath: '/work/p' }]}
      capabilities={AGENT_SETTINGS_CAPABILITIES[provider]!.mcp}
      onClose={() => {}}
      onSubmit={onSubmit}
    />,
  );
  return { onSubmit };
};

const option = (name: string) => screen.getByRole('option', { name }) as HTMLOptionElement;

describe('MCP server form, per agent', () => {
  it('Codex: SSE and the local scope are disabled and explained; cwd, variable names and bearer variable are enabled', () => {
    renderForm('codex');

    expect(option('SSE').disabled).toBe(true);
    expect(option('HTTP').disabled).toBe(false);
    expect(screen.getByText(/it has no SSE transport/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Local' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/no private per-project scope/)).toBeTruthy();
    expect((screen.getByPlaceholderText('.') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByPlaceholderText(/GITHUB_TOKEN/) as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('Claude: every scope and transport is offered; the working directory is disabled and explained', () => {
    renderForm('claude');

    expect(option('SSE').disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Local' }) as HTMLButtonElement).disabled).toBe(false);
    const cwd = screen.getByPlaceholderText('.') as HTMLInputElement;
    expect(cwd.disabled).toBe(true);
    expect(within(cwd.parentElement!).getByTestId('unsupported-setting-note').textContent).toContain('no working-directory setting');
    expect((screen.getByPlaceholderText(/GITHUB_TOKEN/) as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('Antigravity: submits a stdio server with its working directory', async () => {
    const { onSubmit } = renderForm('antigravity');

    fireEvent.change(screen.getByPlaceholderText('my-server'), { target: { value: 'fs' } });
    fireEvent.change(screen.getByPlaceholderText('npx @my-org/mcp-server'), { target: { value: 'npx' } });
    fireEvent.change(screen.getByPlaceholderText('.'), { target: { value: '/work' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Server to Antigravity/ }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const [formData] = onSubmit.mock.calls[0] as unknown as [McpFormState];
    expect(formData).toMatchObject({ name: 'fs', scope: 'user', transport: 'stdio', command: 'npx', cwd: '/work' });
  });
});

describe('MCP payloads follow the capability matrix', () => {
  const form: McpFormState = {
    name: 'srv', scope: 'user', workspacePath: '', transport: 'stdio', command: 'npx', args: [], env: {}, cwd: '/w', url: '',
    headers: {}, envVars: ['TOKEN'], bearerTokenEnvVar: 'T', envHttpHeaders: {}, importMode: 'form', jsonInput: '',
  };

  it('drops the fields an agent does not support and refuses its missing transports', () => {
    const claude = createMcpPayloadFromForm('claude', form, mcpPayloadOptions(AGENT_SETTINGS_CAPABILITIES.claude!.mcp));
    expect(claude.cwd).toBeUndefined();
    expect(claude.envVars).toBeUndefined();

    const codex = createMcpPayloadFromForm('codex', form, mcpPayloadOptions(AGENT_SETTINGS_CAPABILITIES.codex!.mcp));
    expect(codex.cwd).toBe('/w');
    expect(codex.envVars).toEqual(['TOKEN']);

    expect(() => createMcpPayloadFromForm('codex', { ...form, transport: 'sse', url: 'https://x' }, mcpPayloadOptions(AGENT_SETTINGS_CAPABILITIES.codex!.mcp)))
      .toThrow(/does not support sse/);
    expect(() => createMcpPayloadFromForm('claude', { ...form, transport: 'sse', url: 'https://x' }, mcpPayloadOptions(MCP_ALL_AGENTS_CAPABILITIES)))
      .toThrow(/does not support sse/);
  });
});
