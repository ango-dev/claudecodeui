/**
 * The CloudCLI server before a restart, for the Antigravity restart test
 * (antigravity-restart-history.test.ts): it runs one agy turn through the
 * Antigravity runtime against the fake agy and prints each frame the turn
 * sends the chat as a `FRAME <json>` line, until the test kills it mid-turn.
 * Being its own process, everything it kept in memory dies with it, the way
 * a real restart loses it.
 *
 * Driven by environment variables: DATABASE_PATH (the test's database), the
 * FAKE_AGY_* variables of fake-agy-environment, AGY_TURN_PROJECT (the project
 * directory) and AGY_TURN_PROMPT (the prompt).
 */
import { initializeDatabase } from '@/modules/database/index.js';
import { antigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

const projectDir = process.env.AGY_TURN_PROJECT ?? process.cwd();

await initializeDatabase();

const writer = {
  userId: null,
  send(frame: unknown) {
    process.stdout.write(`FRAME ${JSON.stringify(frame)}\n`);
  },
  setSessionId() {},
};
const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async (_sessionId, requested) => requested ?? undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon' }),
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
};

await antigravityRuntime.run(process.env.AGY_TURN_PROMPT ?? 'hello', {
  sessionId: 'app-before-restart',
  projectPath: projectDir,
  cwd: projectDir,
}, writer, context);
