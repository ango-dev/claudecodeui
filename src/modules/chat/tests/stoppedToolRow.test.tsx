import assert from 'node:assert/strict';

import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';
import type { ProjectSession, ServerEvent } from '@/shared/types';

/**
 * A tool call the user stopped with Stop is not a failure: the run ends
 * cleanly (`complete` with `aborted: true`), and the row says the call was
 * stopped rather than badging it "Error" in red. Each agent reports the stop
 * its own way, all recorded in an end-to-end run against the real agents:
 * Claude with the CLI's interrupt result, Antigravity with agy's cancelled
 * command, Codex by never finishing the command before the run ends.
 */

vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: vi.fn() } } }));
vi.mock('@/shared/chatDrafts', () => ({ forgetSentQueuedMessages: vi.fn() }));

const COMMAND = 'python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';

const CLAUDE_STOP_RESULT = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands.";
const ANTIGRAVITY_STOP_RESULT = 'Command was terminated by signal or canceled.\n\nNo output from the command.';

const renderBashRow = (toolResult: { content: string; isError: boolean } | null, toolStatus?: string) => render(
  <ToolRenderer
    toolName="Bash"
    toolInput={JSON.stringify({ command: COMMAND })}
    toolResult={toolResult}
    toolStatus={toolStatus}
    toolId="toolu_1"
    mode="input"
  />,
);

afterEach(() => {
  vi.resetModules();
});

describe('a tool call stopped with Stop', () => {
  it('is badged stopped, not error, for Claude', () => {
    const { container } = renderBashRow({ content: CLAUDE_STOP_RESULT, isError: true });
    assert.match(container.textContent ?? '', /Stopped/);
    assert.doesNotMatch(container.textContent ?? '', /Error/);
    assert.equal(container.querySelector('.border-red-500\\/30'), null, 'not outlined as a failure');
  });

  it('is badged stopped, not error, for Antigravity', () => {
    const { container } = renderBashRow({ content: ANTIGRAVITY_STOP_RESULT, isError: true });
    assert.match(container.textContent ?? '', /Stopped/);
    assert.doesNotMatch(container.textContent ?? '', /Error/);
  });

  it('still badges a real failure as an error', () => {
    const { container } = renderBashRow({ content: 'Exit code 1\nTraceback…', isError: true });
    assert.match(container.textContent ?? '', /Error/);
  });

  it('is settled as stopped for Codex, whose command never finishes once the run is stopped', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { useChatRealtimeHandlers } = await import('@/modules/chat/hooks/useChatRealtimeHandlers');
    const SESSION_ID = '8beeffb9-2c00-44a9-a142-2d27d1407750';
    let listener: ((event: ServerEvent) => void) | null = null;
    const store = renderHook(() => useSessionStore());
    renderHook(() => useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      provider: 'codex',
      selectedSession: { id: SESSION_ID } as ProjectSession,
      currentSessionId: SESSION_ID,
      setTokenBudget: () => {},
      pendingPermissionRequests: [],
      setPendingPermissionRequests: () => {},
      streamTimersRef: { current: new Map() },
      accumulatedStreamsRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() },
      onSessionProcessing: () => {},
      onSessionIdle: () => {},
      onSessionBackground: () => {},
      requestLatestMessages: async () => {},
      sessionStore: store.result.current,
    }));
    const dispatch = (frame: Record<string, unknown>) => act(() => {
      listener?.({ sessionId: SESSION_ID, provider: 'codex', ...frame } as unknown as ServerEvent);
    });

    // The recorded frames of the stopped Codex turn.
    dispatch({ kind: 'text', role: 'user', id: 'local_1797234312000_abcdef', timestamp: '2026-12-14T07:45:12.000Z', content: `Run this shell command again and then reply with the word finished: ${COMMAND}`, isTurnPrompt: true, seq: 136 });
    dispatch({ id: 'exec-2e1128e0-dbb4-4ae6-b76f-68f45c0651cf', timestamp: '2026-12-14T07:45:14.696Z', kind: 'tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, toolId: 'exec-2e1128e0-dbb4-4ae6-b76f-68f45c0651cf', status: 'in_progress', seq: 139 });
    dispatch({ kind: 'complete', exitCode: 0, success: false, aborted: true, id: 'complete_78992ad2-c3ca-4687-9f7f-91cff2da7007', timestamp: '2026-12-14T07:45:17.402Z', seq: 142, runId: '20d9126c-0bd1-4480-9547-d5a3071eda28' });

    const toolRow = store.result.current.getMessages(SESSION_ID).find((message) => message.kind === 'tool_use');
    assert.equal(toolRow?.status, 'stopped');
    const { container } = renderBashRow(null, toolRow?.status);
    assert.match(container.textContent ?? '', /Stopped/);
  });
});
