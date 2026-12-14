import assert from 'node:assert/strict';

import { act, fireEvent, render } from '@testing-library/react';
import { describe, it } from 'vitest';

import { i18n } from '@/modules/i18n';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import type { LLMProvider, PermissionMode } from '@/shared/types';

/**
 * The permission menu described every agent's modes the same way, and wrongly:
 * Default said other commands are "skipped" (they ask first), and Accept Edits
 * said "All commands run automatically", while Antigravity asks for every
 * command in that mode. Each agent's descriptions now say what its runtime
 * does with the mode (claude-runtime's SDK modes, codex-runtime's
 * mapPermissionModeToCodexPolicy, antigravity-runtime's resolveAntigravityMode,
 * opencode-runtime's resolveAutomaticPermissionReply).
 */

const MODES: PermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];

/** Each mode's description as the open menu shows it. */
function readDescriptions(provider: LLMProvider, providerLabel: string): Record<string, string> {
  const { getByRole, getAllByRole, unmount } = render(
    <ComposerPermissionMenu
      permissionMode="default"
      permissionModes={MODES}
      onSelectPermissionMode={() => {}}
      provider={provider}
      providerLabel={providerLabel}
    />,
  );
  fireEvent.click(getByRole('button'));
  const descriptions = Object.fromEntries(getAllByRole('menuitemradio').map((row, index) => [
    MODES[index],
    row.querySelector('.text-muted-foreground')?.textContent ?? '',
  ]));
  unmount();
  return descriptions;
}

describe('the permission menu\'s mode descriptions', () => {
  it('never say Default skips the commands it asks about', () => {
    for (const [provider, label] of [['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity'], ['opencode', 'OpenCode']] as const) {
      const { default: description } = readDescriptions(provider, label);
      assert.doesNotMatch(description, /skipped/i, `${provider}: ${description}`);
      assert.match(description, /ask/i, `${provider}: ${description}`);
    }
  });

  it('say Antigravity still asks before commands in Accept Edits', () => {
    const { acceptEdits } = readDescriptions('antigravity', 'Antigravity');
    assert.doesNotMatch(acceptEdits, /all commands run automatically/i);
    assert.match(acceptEdits, /commands? .*ask/i);
  });

  it('say Claude approves edits but still asks before other commands in Accept Edits', () => {
    const { acceptEdits } = readDescriptions('claude', 'Claude');
    assert.doesNotMatch(acceptEdits, /all commands run automatically/i);
    assert.match(acceptEdits, /edits/i);
    assert.match(acceptEdits, /ask/i);
  });

  it('say Codex runs workspace commands in its sandbox in Accept Edits, and asks to leave it', () => {
    const { acceptEdits, default: byDefault } = readDescriptions('codex', 'Codex');
    assert.match(acceptEdits, /sandbox/i);
    assert.match(acceptEdits, /ask/i);
    assert.match(byDefault, /read-only/i);
  });

  it('are translated for Simplified Chinese', async () => {
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    try {
      const { acceptEdits, default: byDefault } = readDescriptions('antigravity', 'Antigravity');
      assert.match(acceptEdits, /[一-鿿]/);
      assert.doesNotMatch(byDefault, /跳过/);
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });
});
