import assert from 'node:assert/strict';

import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * The Antigravity context ring showed nothing, or another session's numbers
 * for a moment. An Antigravity history page is a replay through agy and
 * takes seconds, so the page and the token-usage answer of a session the
 * user already left landed after the next session's, and the ring showed
 * the left session's context under the open one until a turn corrected it.
 */

const tokenUsageResponses = new Map<string, (budget: Record<string, unknown>) => void>();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: (sessionId: string) => new Promise((resolve) => {
        tokenUsageResponses.set(sessionId, (budget) => resolve({ ok: true, json: async () => ({ data: budget }) }));
      }),
    },
  },
}));

// The ring's tooltip is its English default, interpolated.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      const template = typeof values?.defaultValue === 'string' ? values.defaultValue : key;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''));
    },
  }),
}));

const project: Project = { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false };
const sessionOf = (id: string) => ({ id, __provider: 'antigravity' } as unknown as ProjectSession);

/** The budget the server sends for an Antigravity session: agy's context against its window. */
const agyBudget = (used: number) => ({
  used,
  total: 1_048_576,
  inputTokens: 18_000,
  outputTokens: 300,
  breakdown: { input: 18_000, output: 300 },
});

type Slot = { fetchedAt: number; status: 'idle'; total: number; hasMore: boolean; offset: number; tokenUsage: unknown };

/** A session store whose first pages arrive when the test says so. */
function createStore() {
  const pages = new Map<string, (slot: Slot) => void>();
  const messages: NormalizedMessage[] = [];
  return {
    pages,
    store: {
      fetchFromServer: vi.fn((sessionId: string) => new Promise<Slot>((resolve) => { pages.set(sessionId, resolve); })),
      fetchMore: vi.fn(),
      appendRealtime: vi.fn(),
      refreshLatestFromServer: vi.fn(async () => ({ slot: null, applied: false, changed: false, deferred: true })),
      setActiveSession: vi.fn(),
      isStale: vi.fn(() => false),
      updateStreaming: vi.fn(),
      finalizeStreaming: vi.fn(),
      getMessages: vi.fn(() => messages),
      getSessionSlot: vi.fn(() => undefined),
    },
  };
}

const pageWith = (tokenUsage: unknown): Slot => ({ fetchedAt: 1, status: 'idle', total: 0, hasMore: false, offset: 0, tokenUsage });

beforeEach(() => {
  tokenUsageResponses.clear();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('the Antigravity context ring across a session switch', () => {
  it('keeps the open session\'s context when the left session\'s answers arrive late', async () => {
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const { store, pages } = createStore();
    const { result, rerender } = renderHook(({ session }) => useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage: vi.fn(),
      resetStreamingState: vi.fn(),
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store as never,
    }), { initialProps: { session: sessionOf('agy-left') } });
    await act(async () => { await Promise.resolve(); });

    // The user opens another session before the first one's replay is done.
    rerender({ session: sessionOf('agy-open') });
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      tokenUsageResponses.get('agy-open')?.(agyBudget(10_190));
      pages.get('agy-open')?.(pageWith(agyBudget(10_190)));
    });
    assert.equal(result.current.tokenBudget?.used, 10_190);

    // The left session's answers come in now.
    await act(async () => {
      tokenUsageResponses.get('agy-left')?.(agyBudget(512_000));
      pages.get('agy-left')?.(pageWith(agyBudget(512_000)));
    });
    assert.equal(result.current.tokenBudget?.used, 10_190);
  });
});

const renderRing = (usage: Record<string, unknown>) => {
  const view = render(<TokenUsageSummary usage={usage} />);
  const title = view.getByRole('button').getAttribute('title');
  view.unmount();
  return title;
};

describe('the Antigravity context ring', () => {
  it('measures agy\'s context against its window, not the prompt\'s token counts', () => {
    assert.equal(renderRing(agyBudget(10_190)), '1% of context used (10K / 1M)');
  });

  it('shows a new session\'s empty context with its window', () => {
    assert.equal(
      renderRing({ used: 0, total: 1_048_576, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } }),
      '0% of context used (0 / 1M)',
    );
  });
});
