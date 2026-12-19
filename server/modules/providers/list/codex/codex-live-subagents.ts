/**
 * What a Codex turn's spawned agents do, as the turn runs.
 *
 * A spawned agent runs on a thread of its own over the turn's app-server
 * connection, and every connection with a client name is subscribed to it,
 * so its notifications arrive beside the parent's, told apart by `threadId`.
 * Recorded from `codex app-server` 0.177.4:
 *
 * - multi-agent v2 (`collaboration` tools): the parent reports a spawn as a
 *   `subAgentActivity` item, `kind: "started"`, whose `id` is the
 *   `spawn_agent` call id and whose `agentThreadId` is the new thread; and the
 *   end of the agent's run as another, `kind: "completed"` (id
 *   `subagent-completed-<child turn id>`), only when it succeeded. No
 *   `thread/started` is sent for the child.
 * - multi-agent v1 (`multi_agent_v1` tools): the parent reports a
 *   `collabAgentToolCall` item, `tool: "spawnAgent"`, with the prompt, whose
 *   completion names the thread in `receiverThreadIds`; a later `wait` call's
 *   `agentsStates` carries each agent's status and final message.
 * - either way the child's own `turn/started`, `item/*` and `turn/completed`
 *   (a failed run: `turn.status: "failed"` with `turn.error.message`) carry
 *   the child's `threadId`.
 *
 * Each spawn becomes one `Task` card, keyed by the spawn call id the history
 * reader uses for the same card, so the end-of-turn re-read replaces it in
 * place. The child's rows are sent stamped with `parentToolUseId`, which the
 * chat folds into that card's timeline instead of showing at top level; their
 * ids are prefixed with the child's thread id so a child's `call_1` never
 * updates a parent row of the same id.
 */
import type { AnyRecord, NormalizedMessage, SubagentInfo } from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/utils.js';

const PROVIDER = 'codex';

/**
 * Parent threads with a turn running in this process right now. A spawned
 * agent only runs while its parent's app-server is up, which is the length of
 * the parent's turn, so the history reader uses this to tell an agent still
 * working from one whose run was cut off.
 */
const liveParentThreads = new Set<string>();

/**
 * Whether a turn of this Codex thread is running in this process. Used by the
 * Codex sessions provider to report a spawned agent with no outcome as
 * `running` (its turn is live) or `stopped` (it never will report).
 */
export function isCodexThreadTurnLive(threadId: string): boolean {
  return liveParentThreads.has(threadId);
}

/** The card label for an agent path (`/root/test_worker` → `Test Worker`). */
function readAgentLabel(agentPath: string | undefined): string | undefined {
  const name = agentPath?.split('/').filter(Boolean).pop();
  return name
    ? name.replace(/_/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase())
    : undefined;
}

/** v1's per-agent status word, as the card reads it. */
const COLLAB_AGENT_STATUS: Record<string, SubagentInfo['status']> = {
  pendingInit: 'running',
  running: 'running',
  completed: 'completed',
  errored: 'failed',
  notFound: 'failed',
  interrupted: 'stopped',
  shutdown: 'stopped',
};

type LiveCodexSubagent = {
  /** The spawn call id: the card's id and `toolId`, and the history row's. */
  spawnId: string;
  /** The agent's own thread, once known. Grandchildren map to the same agent. */
  agentThreadId?: string;
  agentPath?: string;
  model?: string;
  prompt?: string;
  status: SubagentInfo['status'];
  /** The agent's latest reply, which is its answer when its run ends. */
  lastMessage?: string;
  error?: string;
  /** What the card last said, so an unchanged card is not sent twice. */
  lastSent?: string;
};

type CodexLiveSubagentsOptions = {
  /** The chat session id rows are sent under. */
  sessionId: () => string | null;
  /** One child `ThreadItem` as the rows the parent's would make (transform + normalize). */
  itemRows: (item: AnyRecord) => NormalizedMessage[];
  send: (message: NormalizedMessage) => void;
};

/**
 * Follows one Codex turn's spawned agents and sends their cards and steps.
 * Created per turn by the Codex runtime, which hands it the parent thread's
 * spawn items and every notification of another thread.
 */
export class CodexLiveSubagents {
  private parentThreadId: string | null = null;
  private readonly bySpawnId = new Map<string, LiveCodexSubagent>();
  /** Every thread of a spawned agent (its own, and any it spawned), to the agent's card. */
  private readonly byThreadId = new Map<string, LiveCodexSubagent>();

  constructor(private readonly options: CodexLiveSubagentsOptions) {}

  /** Starts following the parent thread's agents, once its id is known. */
  start(parentThreadId: string): void {
    this.dispose();
    this.parentThreadId = parentThreadId;
    liveParentThreads.add(parentThreadId);
  }

  /** The turn is over: its app-server, and every agent in it, is gone. */
  dispose(): void {
    if (this.parentThreadId) {
      liveParentThreads.delete(this.parentThreadId);
    }
  }

  /**
   * Takes a parent-thread item about spawned agents. Returns true when the
   * item was one (it is then never shown as a row of its own), false for any
   * other item.
   */
  observeParentItem(method: string, item: AnyRecord): boolean {
    if (item.type === 'subAgentActivity') {
      this.observeActivity(item, null);
      return true;
    }
    if (item.type === 'collabAgentToolCall') {
      this.observeCollabCall(method, item, null);
      return true;
    }
    return false;
  }

  /**
   * Takes a notification of a thread other than the parent's. A spawned
   * agent's goes onto its card; anything else is dropped, as before, so no
   * other thread's work reaches this chat.
   */
  observeOtherThread(method: string, params: AnyRecord): void {
    const threadId = readOptionalString(params.threadId);
    const agent = threadId ? this.byThreadId.get(threadId) : undefined;
    if (!agent || !threadId) {
      return;
    }
    // Only the agent's own thread settles its card; a grandchild's turn
    // ending says nothing about whether the agent is done.
    const isOwnThread = agent.agentThreadId === threadId;

    switch (method) {
      case 'turn/started':
        if (isOwnThread && agent.status !== 'running') {
          // A follow-up task restarts a finished agent.
          agent.status = 'running';
          agent.error = undefined;
          this.sendCard(agent);
        }
        return;
      case 'turn/completed': {
        if (!isOwnThread) {
          return;
        }
        const turn = readObjectRecord(params.turn);
        if (turn?.status === 'failed') {
          agent.status = 'failed';
          agent.error = readOptionalString(readObjectRecord(turn.error)?.message) ?? 'The agent failed.';
        } else if (turn?.status === 'interrupted') {
          agent.status = 'stopped';
        } else {
          agent.status = 'completed';
        }
        this.sendCard(agent);
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = readObjectRecord(params.item);
        if (!item) {
          return;
        }
        if (item.type === 'subAgentActivity') {
          this.observeActivity(item, agent);
          return;
        }
        if (item.type === 'collabAgentToolCall') {
          this.observeCollabCall(method, item, agent);
          return;
        }
        // As for the parent: only what a user waits on is shown in flight,
        // everything else once it is whole.
        if (method === 'item/started' && item.type !== 'commandExecution' && item.type !== 'mcpToolCall') {
          return;
        }
        if (isOwnThread && item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
          agent.lastMessage = item.text;
        }
        for (const row of this.options.itemRows(item)) {
          this.options.send({
            ...row,
            id: `${threadId}:${row.id}`,
            ...(row.toolId ? { toolId: `${threadId}:${row.toolId}` } : {}),
            parentToolUseId: agent.spawnId,
          });
        }
        return;
      }
      default:
        // Output and message deltas are not relayed: each step is sent whole
        // when it completes, which is all a collapsed card needs.
        return;
    }
  }

  /** A v2 `subAgentActivity` item, from the parent or (for a grandchild) from an agent. */
  private observeActivity(item: AnyRecord, spawnedBy: LiveCodexSubagent | null): void {
    const kind = readOptionalString(item.kind);
    const agentThreadId = readOptionalString(item.agentThreadId);
    if (spawnedBy) {
      // An agent's own agents stay on its card.
      if (kind === 'started' && agentThreadId) {
        this.byThreadId.set(agentThreadId, spawnedBy);
      }
      return;
    }

    if (kind === 'started') {
      const spawnId = readOptionalString(item.id);
      if (!spawnId || this.bySpawnId.has(spawnId)) {
        // `item/started` and `item/completed` both carry it.
        return;
      }
      const agent: LiveCodexSubagent = {
        spawnId,
        agentThreadId,
        agentPath: readOptionalString(item.agentPath),
        model: readOptionalString(item.model),
        status: 'running',
      };
      this.bySpawnId.set(spawnId, agent);
      if (agentThreadId) {
        this.byThreadId.set(agentThreadId, agent);
      }
      this.sendCard(agent);
      return;
    }

    const agent = agentThreadId ? this.byThreadId.get(agentThreadId) : undefined;
    if (!agent || agent.agentThreadId !== agentThreadId) {
      return;
    }
    // The agent's own `turn/completed` normally settled it already; these
    // stand in when it did not arrive.
    if (kind === 'completed' && agent.status === 'running') {
      agent.status = 'completed';
      this.sendCard(agent);
    } else if (kind === 'interrupted' && agent.status === 'running') {
      agent.status = 'stopped';
      this.sendCard(agent);
    }
  }

  /** A v1 `collabAgentToolCall` item. Only a spawn makes a card; `wait` reports outcomes. */
  private observeCollabCall(method: string, item: AnyRecord, spawnedBy: LiveCodexSubagent | null): void {
    const tool = readOptionalString(item.tool);
    const receivers = Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      : [];

    if (tool === 'spawnAgent') {
      if (spawnedBy) {
        receivers.forEach((threadId) => this.byThreadId.set(threadId, spawnedBy));
        return;
      }
      const spawnId = readOptionalString(item.id);
      if (!spawnId) {
        return;
      }
      let agent = this.bySpawnId.get(spawnId);
      if (!agent) {
        agent = { spawnId, status: 'running' };
        this.bySpawnId.set(spawnId, agent);
      }
      agent.prompt = readOptionalString(item.prompt) ?? agent.prompt;
      agent.model = readOptionalString(item.model) ?? agent.model;
      if (receivers[0] && !agent.agentThreadId) {
        agent.agentThreadId = receivers[0];
        this.byThreadId.set(receivers[0], agent);
      }
      if (method === 'item/completed' && item.status === 'failed' && !agent.agentThreadId) {
        agent.status = 'failed';
        agent.error = 'Codex could not start the agent.';
      }
      this.sendCard(agent);
      return;
    }

    if (spawnedBy) {
      return;
    }
    const states = readObjectRecord(item.agentsStates) ?? {};
    for (const [threadId, rawState] of Object.entries(states)) {
      const agent = this.byThreadId.get(threadId);
      const state = readObjectRecord(rawState);
      const status = COLLAB_AGENT_STATUS[String(state?.status)];
      if (!agent || agent.agentThreadId !== threadId || !status || status === 'running' || agent.status !== 'running') {
        continue;
      }
      agent.status = status;
      const message = readOptionalString(state?.message);
      if (status === 'failed') {
        agent.error = message ?? 'The agent failed.';
      } else if (message) {
        agent.lastMessage = message;
      }
      this.sendCard(agent);
    }
  }

  /** Sends the agent's card, and its result once it has one. */
  private sendCard(agent: LiveCodexSubagent): void {
    // The parent's `completed` and the agent's own `turn/completed` both
    // settle a run, in either order.
    const snapshot = JSON.stringify([agent.status, agent.agentThreadId, agent.prompt, agent.model, agent.lastMessage, agent.error]);
    if (agent.lastSent === snapshot) {
      return;
    }
    agent.lastSent = snapshot;
    const sessionId = this.options.sessionId();
    const label = readAgentLabel(agent.agentPath);
    this.options.send(createNormalizedMessage({
      id: agent.spawnId,
      sessionId,
      provider: PROVIDER,
      kind: 'tool_use',
      toolName: 'Task',
      toolInput: {
        ...(label ? { description: label } : {}),
        ...(agent.prompt ? { prompt: agent.prompt } : {}),
      },
      toolId: agent.spawnId,
      subagent: {
        id: agent.agentThreadId ?? agent.spawnId,
        ...(label ? { description: label } : {}),
        status: agent.status,
        ...(agent.model ? { model: agent.model } : {}),
      } satisfies SubagentInfo,
    }));
    if (agent.status === 'running') {
      return;
    }
    const content = agent.status === 'failed' ? agent.error : agent.lastMessage;
    if (!content) {
      return;
    }
    this.options.send(createNormalizedMessage({
      id: `${agent.spawnId}_result`,
      sessionId,
      provider: PROVIDER,
      kind: 'tool_result',
      toolId: agent.spawnId,
      content,
      isError: agent.status === 'failed',
    }));
  }
}
