import { AntigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { ClaudeProvider } from '@/modules/providers/list/claude/claude.provider.js';
import { CodexProvider } from '@/modules/providers/list/codex/codex.provider.js';
import { CursorProvider } from '@/modules/providers/list/cursor/cursor.provider.js';
import { OpenCodeProvider } from '@/modules/providers/list/opencode/opencode.provider.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';
import { assertEnabledProvider, isEnabledProvider } from '@/shared/utils.js';

const providers: Record<LLMProvider, IProvider> = {
  claude: new ClaudeProvider(),
  codex: new CodexProvider(),
  cursor: new CursorProvider(),
  opencode: new OpenCodeProvider(),
  antigravity: new AntigravityProvider(),
};

/**
 * Central registry for resolving concrete provider implementations by id.
 *
 * Cursor and OpenCode stay constructed above so their adapters keep merging
 * with CloudCLI, but are turned off (see ENABLED_PROVIDERS): they are never
 * listed, and resolving one throws `PROVIDER_DISABLED`, which every service
 * that acts on a provider passes on to its caller.
 */
export const providerRegistry = {
  listProviders(): IProvider[] {
    return Object.values(providers).filter((provider) => isEnabledProvider(provider.id));
  },

  resolveProvider(provider: string): IProvider {
    return providers[assertEnabledProvider(provider)];
  },
};
