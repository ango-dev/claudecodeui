import { errorMessage } from '@/shared/utils.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { postBackgroundWaitNotice } from '@/modules/providers/services/background-wait-notice.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { keepAwakeService } from '@/modules/system/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRunFunction,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SendBackgroundWorkImpact,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';

type ProviderRuntimeServiceDependencies = {
  listProviders(): IProvider[];
  resolveProvider(provider: string): IProvider;
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels: typeof providerModelsService.getProviderModels;
  /**
   * Builds the SDK query for a side-question run. Production leaves this
   * unset so the runtime uses the SDK's own; tests supply a scripted stream.
   */
  createQuery?: ProviderRuntimeContext['createQuery'];
  /** Stores a background-wait notice in the session's history (see ProviderRuntimeContext). */
  postBackgroundWaitNotice: NonNullable<ProviderRuntimeContext['postBackgroundWaitNotice']>;
  /** Opens a run for a turn an agent starts itself (see ProviderRuntimeContext). */
  openAgentTurn(input: Parameters<NonNullable<ProviderRuntimeContext['openAgentTurn']>>[0] & { provider: LLMProvider }): ProviderRuntimeWriter | null;
  /** Takes a keep-awake hold for one run; the returned function releases it. */
  holdKeepAwake(): () => void;
};

const defaultDependencies: ProviderRuntimeServiceDependencies = {
  listProviders: () => providerRegistry.listProviders(),
  resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
  resolveProviderSessionId: (sessionId) => sessionsService.resolveProviderSessionId(sessionId),
  resolveResumeModel: (provider, sessionId, requestedModel) =>
    providerModelsService.resolveResumeModel(provider, sessionId, requestedModel),
  getProviderModels: (provider) => providerModelsService.getProviderModels(provider),
  postBackgroundWaitNotice,
  openAgentTurn: ({ sessionId, provider, providerSessionId, userId }) => chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId,
    // Nobody asked for it; everyone who has the session open is added.
    connection: null,
    userId,
  })?.writer ?? null,
  holdKeepAwake: () => keepAwakeService.acquire(),
};

/**
 * Creates the application-facing provider runtime dispatcher.
 *
 * The provider registry owns each concrete runtime. This service supplies the
 * registry-backed model/session lookups at execution time so runtime adapters
 * never import services that resolve back through the registry.
 */
export function createProviderRuntimeService(
  dependencyOverrides: Partial<ProviderRuntimeServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  const createRuntimeContext = (
    provider: IProvider,
  ): ProviderRuntimeContext => ({
    resolveProviderSessionId: dependencies.resolveProviderSessionId,
    resolveResumeModel: (sessionId, requestedModel) =>
      dependencies.resolveResumeModel(provider.id, sessionId, requestedModel),
    getProviderModels: async () => dependencies.getProviderModels(provider.id),
    normalizeMessage: (raw, sessionId) => provider.sessions.normalizeMessage(raw, sessionId),
    postBackgroundWaitNotice: dependencies.postBackgroundWaitNotice,
    openAgentTurn: (input) => dependencies.openAgentTurn({ ...input, provider: provider.id }),
    async isProviderInstalled() {
      try {
        return (await provider.auth.getStatus()).installed;
      } catch {
        // Preserve the runtime's original error when installation probing fails.
        return true;
      }
    },
  });

  const run = async (
    providerName: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown> => {
    const provider = dependencies.resolveProvider(providerName);
    // Every run passes through here: chat sends and edits, scheduled messages,
    // the external agent API and commit-message generation. A runtime's
    // promise settles once its work is over, whether it completed, failed or
    // was aborted (Claude's only after the background work it waits for), so
    // the computer is kept awake for exactly that long.
    const releaseKeepAwake = dependencies.holdKeepAwake();
    try {
      return await provider.runtime.run(command, options, writer, createRuntimeContext(provider));
    } finally {
      releaseKeepAwake();
    }
  };

  return {
    run,

    hasRuntime(providerName: string): boolean {
      try {
        return Boolean(dependencies.resolveProvider(providerName).runtime);
      } catch {
        return false;
      }
    },

    getRunner(provider: LLMProvider): ProviderRunFunction {
      return (command, options, writer) => run(provider, command, options, writer);
    },

    async abort(providerName: LLMProvider, sessionId: string): Promise<boolean> {
      return Boolean(await dependencies.resolveProvider(providerName).runtime.abort(sessionId));
    },

    async stopBackgroundTask(providerName: LLMProvider, sessionId: string, taskId: string): Promise<boolean> {
      // A runtime that never holds background work has no task to stop.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.stopBackgroundTask?.(sessionId, taskId));
    },

    async steer(providerName: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
      // A runtime that cannot write into a running turn has nothing to steer.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.steer?.(sessionId, command, options));
    },

    async cancelSteer(providerName: LLMProvider, sessionId: string, messageId: string): Promise<boolean> {
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.cancelSteer?.(sessionId, messageId));
    },

    /**
     * Ends what a session still has going after its turn: its background work
     * and the process held for it. False when the runtime holds none.
     */
    stopBackgroundWork(providerName: LLMProvider, sessionId: string): boolean {
      const { runtime } = dependencies.resolveProvider(providerName);
      const isHeld = (runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId)
        || (runtime.listHeldProcesses?.() ?? []).some((entry) => entry.sessionId === sessionId);
      if (!isHeld || !runtime.releaseHeldProcess) {
        return false;
      }
      runtime.releaseHeldProcess(sessionId);
      return true;
    },

    hasBackgroundWork(sessionId: string): boolean {
      // A process held for work that reports no task (a scheduled wake-up)
      // has an empty task list but is background work all the same.
      return dependencies.listProviders().some((provider) =>
        (provider.runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId)
        || (provider.runtime.listHeldProcesses?.() ?? []).some((entry) => entry.sessionId === sessionId));
    },

    /**
     * Previews whether running a turn with `options` (runtime options, built
     * as for `run`) would stop the session's background work. Nothing is sent
     * or recorded.
     */
    async wouldStopBackgroundWork(
      providerName: LLMProvider,
      sessionId: string,
      options: AnyRecord,
    ): Promise<SendBackgroundWorkImpact> {
      const provider = dependencies.resolveProvider(providerName);
      // A runtime that never holds background work has none to stop.
      if (!provider.runtime.wouldStopBackgroundWork) {
        return { stops: false };
      }
      const context = createRuntimeContext(provider);
      return provider.runtime.wouldStopBackgroundWork(sessionId, options, {
        ...context,
        // The send this previews records its requested model on the session
        // before the runtime resolves it (chat.send), so the lookup has to
        // answer what it will answer then, not what the last turn recorded.
        resolveResumeModel: (lookupSessionId, requestedModel) => {
          const requested = typeof requestedModel === 'string' ? requestedModel.trim() : '';
          return requested ? Promise.resolve(requested) : context.resolveResumeModel(lookupSessionId, requestedModel);
        },
      });
    },

    /**
     * Calls `listener` with the session id whenever any runtime's process held
     * open for background work ends. Returns the unsubscribe function.
     */
    onBackgroundWorkEnded(listener: (sessionId: string) => void): () => void {
      const unsubscribes = dependencies.listProviders()
        .map((provider) => provider.runtime.onBackgroundWorkEnded?.(listener))
        .filter((unsubscribe): unsubscribe is () => void => typeof unsubscribe === 'function');
      return () => {
        for (const unsubscribe of unsubscribes) {
          unsubscribe();
        }
      };
    },

    resolveToolApproval(requestId: string, decision: ProviderPermissionDecision): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.permissions?.resolve(requestId, decision);
      }
    },

    getPendingApprovalsForSession(sessionId: string): unknown[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.permissions?.listPending(sessionId) ?? [],
      );
    },

    async askSideQuestion(
      providerName: LLMProvider,
      request: SideQuestionRequest,
      sink: SideQuestionSink,
    ): Promise<SideQuestionOutcome> {
      try {
        const provider = dependencies.resolveProvider(providerName);
        const context: ProviderRuntimeContext = {
          ...createRuntimeContext(provider),
          createQuery: dependencies.createQuery,
        };

        if (provider.runtime.askSideQuestion) {
          return await provider.runtime.askSideQuestion(request, sink, context);
        }

        // No runtime support: name it and stop, instead of guessing at an answer.
        return { status: 'error', error: `Provider "${providerName}" has no side questions.`, answer: '' };
      } catch (error) {
        return { status: 'error', error: errorMessage(error), answer: '' };
      }
    },
  };
}

export const providerRuntimeService = createProviderRuntimeService();
