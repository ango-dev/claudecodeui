import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { ProviderAuthStatus, ProviderAuthStatusMap } from '@/shared/types';

// Onboarding lists a login card per enabled agent: Claude Code, Codex and
// Antigravity, always. Cursor and OpenCode are turned off and get none.

const { default: AgentConnectionsStep } = await import('@/modules/onboarding/AgentConnectionsStep');

const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
const statuses: ProviderAuthStatusMap = {
  claude: status,
  cursor: status,
  codex: status,
  opencode: status,
  antigravity: status,
};

describe('AgentConnectionsStep with Antigravity', () => {
  it('offers a login card for Claude Code, Codex and Antigravity only', () => {
    render(<AgentConnectionsStep providerStatuses={statuses} onOpenProviderLogin={() => {}} />);

    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(screen.getByText('OpenAI Codex')).toBeTruthy();
    expect(screen.getByText('Google Antigravity')).toBeTruthy();
    expect(screen.queryByText('Cursor')).toBeNull();
    expect(screen.queryByText('OpenCode')).toBeNull();
  });

  it('runs the Antigravity login from its card', () => {
    const onOpenProviderLogin = vi.fn();
    render(<AgentConnectionsStep providerStatuses={statuses} onOpenProviderLogin={onOpenProviderLogin} />);

    const card = screen.getByText('Google Antigravity').closest('.rounded-lg') as HTMLElement;
    expect(card.querySelector('svg[aria-label="Antigravity"]')).toBeTruthy();
    fireEvent.click(card.querySelector('button') as HTMLButtonElement);
    expect(onOpenProviderLogin).toHaveBeenCalledWith('antigravity');
  });
});
