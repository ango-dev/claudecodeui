/**
 * What a Codex turn's spawned agents do, as the turn runs.
 *
 * A spawned agent runs on a thread of its own over its parent's app-server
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
 * - an agent can outlive its parent's turn. Its notifications keep coming
 *   over the same connection after the parent's `turn/completed`; when it
 *   ends, the parent gets the `subAgentActivity` `completed` item (success
 *   only) and Codex queues the agent's result for the parent's next turn
 *   (`trigger_turn: false`). No parent turn starts on its own. The runtime
 *   holds the app-server open while any agent runs (codex-runtime.provider.ts).
 *
 * Each spawn becomes one `Task` card, keyed by the spawn call id the history
 * reader uses for the same card, so the end-of-turn re-read replaces it in
 * place. Each is also a background task (`task_status` frames, task id = the
 * spawn call id), which is how the chat's background-tasks strip lists it
 * with a ✕ that stops it. The child's rows are sent stamped with `parentToolUseId`, which the
 * chat folds into that card's timeline instead of showing at top level; their
 * ids are prefixed with the child's thread id so a child's `call_1` never
 * updates a parent row of the same id.
 */
import type { AnyRecord, BackgroundTaskSummary, NormalizedMessage, SubagentInfo } from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/utils.js';

const PROVIDER = 'codex';

/**
 * Parent threads whose app-server is up in this process right now: for a
 * turn, or held open after it for agents still running. A spawned agent only
 * runs while its parent's app-server is up, so the history reader uses this
 * to tell an agent still working from one whose run was cut off.
 */
const liveParentThreads = new Set<string>();

/**
 * Whether this Codex thread's app-server is up in this process (a turn runs,
 * or the process is held for its agents). Used by the Codex sessions provider
 * to report a spawned agent with no outcome as `running` (its app-server is
 * live) or `stopped` (it never will report).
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
  /** The agent's current turn on its own thread, from its `turn/started`; what `turn/interrupt` names. */
  agentTurnId?: string;
  /** When CloudCLI first heard of the agent (epoch ms), for the background-tasks list. */
  startedAt: number;
  agentPath?: string;
  model?: string;
  prompt?: string;
  status: SubagentInfo['status'];
  /** The agent's latest reply, which is its answer when its run ends. */
  lastMessage?: string;
  error?: string;
  /** What the card last said, so an unchanged card is not sent twice. */
  lastSent?: string;
  /** The status last reported as a `task_status` frame, so each change is reported once. */
  lastTaskStatus?: SubagentInfo['status'];
};

/** A running agent the runtime can interrupt: its card id and, once known, its thread and turn. */
type CodexRunningSubagent = {
  spawnId: string;
  agentThreadId?: string;
  agentTurnId?: string;
};

type CodexLiveSubagentsOptions = {
  /** The chat session id rows are sent under. */
  sessionId: () => string | null;
  /** One child `ThreadItem` as the rows the parent's would make (transform + normalize). */
  itemRows: (item: AnyRecord) => NormalizedMessage[];
  send: (message: NormalizedMessage) => void;
  /**
   * Called after an agent starts or settles. The runtime holds its app-server
   * open past the parent's turn while any agent runs, and lets it go from here
   * once the last one has settled.
   */
  onStatusChange?: (status: SubagentInfo['status']) => void;
};

/**
 * Follows the agents a Codex thread spawns and sends their cards and steps.
 * Created per app-server process by the Codex runtime, which hands it the
 * parent thread's spawn items and every notification of another thread, for
 * the parent's turns and for any time the process is held after them.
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

  /** The app-server is gone, and every agent in it. */
  dispose(): void {
    if (this.parentThreadId) {
      liveParentThreads.delete(this.parentThreadId);
    }
  }

  /** Whether any agent is still running, by what its notifications last said. */
  hasRunning(): boolean {
    return [...this.bySpawnId.values()].some((agent) => agent.status === 'running');
  }

  /** The agents still running, with what interrupting each needs. */
  listRunning(): CodexRunningSubagent[] {
    return [...this.bySpawnId.values()]
      .filter((agent) => agent.status === 'running')
      .map(({ spawnId, agentThreadId, agentTurnId }) => ({ spawnId, agentThreadId, agentTurnId }));
  }

  /**
   * The agents still running as background tasks (task id = spawn call id),
   * the shape the running-sessions list and the plugin host API report.
   */
  listRunningTasks(): BackgroundTaskSummary[] {
    return [...this.bySpawnId.values()]
      .filter((agent) => agent.status === 'running')
      .map((agent) => ({
        taskId: agent.spawnId,
        toolUseId: agent.spawnId,
        taskType: 'local_agent',
        description: this.describe(agent),
        startedAt: agent.startedAt,
      }));
  }

  /** The running agent a background-task id names, or undefined. */
  findRunning(taskId: string): CodexRunningSubagent | undefined {
    const agent = this.bySpawnId.get(taskId);
    return agent?.status === 'running'
      ? { spawnId: agent.spawnId, agentThreadId: agent.agentThreadId, agentTurnId: agent.agentTurnId }
      : undefined;
  }

  /**
   * Settles running agents as stopped (all of them when `spawnIds` is
   * omitted): the process they ran in has ended, or Codex says their thread
   * is no longer active, so they will never report an outcome of their own.
   */
  markStopped(spawnIds?: string[]): void {
    for (const agent of this.bySpawnId.values()) {
      if (agent.status === 'running' && (!spawnIds || spawnIds.includes(agent.spawnId))) {
        agent.status = 'stopped';
        this.sendCard(agent);
      }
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
        if (!isOwnThread) {
          return;
        }
        agent.agentTurnId = readOptionalString(readObjectRecord(params.turn)?.id) ?? agent.agentTurnId;
        if (agent.status !== 'running') {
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
        startedAt: Date.now(),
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
        agent = { spawnId, status: 'running', startedAt: Date.now() };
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

  /** What the agent is called on its chip: its label, else the head of its prompt. */
  private describe(agent: LiveCodexSubagent): string {
    return readAgentLabel(agent.agentPath) ?? agent.prompt?.split('\n', 1)[0]?.slice(0, 80) ?? '';
  }

  /**
   * Reports the agent's status as a background task when it changed: `started`
   * while it runs, `notification` with the outcome once it settles. The chat
   * folds these onto the card (its strip chip and ✕), as it does Claude's.
   */
  private sendTaskStatus(agent: LiveCodexSubagent): void {
    if (agent.lastTaskStatus === agent.status) {
      return;
    }
    agent.lastTaskStatus = agent.status;
    const description = this.describe(agent);
    this.options.send(createNormalizedMessage({
      id: `${agent.spawnId}_task_${agent.status}`,
      sessionId: this.options.sessionId(),
      provider: PROVIDER,
      kind: 'task_status',
      event: agent.status === 'running' ? 'started' : 'notification',
      taskId: agent.spawnId,
      toolUseId: agent.spawnId,
      taskType: 'local_agent',
      ...(description ? { description } : {}),
      ...(agent.status === 'running' ? {} : { status: agent.status }),
    }));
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
    const statusChanged = agent.lastTaskStatus !== agent.status;
    if (agent.status !== 'running') {
      const content = agent.status === 'failed' ? agent.error : agent.lastMessage;
      if (content) {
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
    // After the result, so the chat has the card's answer when the task's
    // end tells it to re-read the session.
    this.sendTaskStatus(agent);
    if (statusChanged) {
      this.options.onStatusChange?.(agent.status);
    }
  }
}
