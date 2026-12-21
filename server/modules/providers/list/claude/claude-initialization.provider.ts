import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo, Options, SlashCommand } from '@anthropic-ai/claude-agent-sdk';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';

/**
 * What Claude Code reports about itself when it starts: the models this
 * account and CLI version offer, and the slash commands it accepts.
 */
export type ClaudeCodeInitialization = {
  models: ModelInfo[];
  commands: SlashCommand[];
};

/** A successful reading is reused this long; models and commands change rarely. */
const CACHE_TTL_MS = 30 * 60_000;
/** After a failure (no CLI, no network) the fallback is used, and retried after this long. */
const FAILURE_RETRY_MS = 60_000;
/** A CLI that has not initialised by now is treated as unavailable. */
const INITIALIZE_TIMEOUT_MS = 30_000;

/**
 * A prompt stream that never sends a message. Claude Code initialises and
 * answers control requests without one, so no turn runs and nothing is billed.
 */
function idlePrompt(signal: AbortSignal): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<never>>((resolve) => {
        signal.addEventListener('abort', () => resolve({ done: true, value: undefined }), { once: true });
      }),
    }),
  };
}

async function readInitialization(): Promise<ClaudeCodeInitialization | null> {
  const abortController = new AbortController();
  const options: Options = {
    // A neutral folder, so project-specific commands do not leak into the
    // shared list; `persistSession: false` keeps it from writing a transcript,
    // which is why this lookup was once disabled.
    cwd: os.tmpdir(),
    persistSession: false,
    abortController,
    env: { ...process.env },
  };
  const executablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (executablePath) {
    options.pathToClaudeCodeExecutable = executablePath;
  }

  const timeout = setTimeout(() => abortController.abort(), INITIALIZE_TIMEOUT_MS);
  let handle: ReturnType<typeof query> | null = null;
  try {
    // Inside the try: `query` throws synchronously when it can find no Claude
    // Code executable at all, which is a normal "not installed" state here.
    handle = query({ prompt: idlePrompt(abortController.signal), options });
    const result = await handle.initializationResult();
    return { models: result.models ?? [], commands: result.commands ?? [] };
  } catch (error) {
    console.warn('[Claude] Could not read Claude Code models and commands:', error instanceof Error ? error.message : error);
    return null;
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    handle?.close();
  }
}

/**
 * What tells one installed Claude Code from another: the real file behind the
 * command and when it last changed. An update swaps that file (npm) or points
 * the command at a new one (the native installer). Null when no file is found,
 * which leaves the SDK's bundled copy, replaced only with CloudCLI itself.
 */
async function identifyInstalledClaudeCode(): Promise<string | null> {
  const command = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (!command) {
    return null;
  }
  const candidates = /[\\/]/.test(command)
    ? [command]
    : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, command));
  for (const candidate of candidates) {
    try {
      const file = await realpath(candidate);
      const { ctimeMs, size } = await stat(file);
      return `${file}:${ctimeMs}:${size}`;
    } catch {
      // Not in this folder of PATH.
    }
  }
  return null;
}

type InitializationReaderDependencies = {
  read: () => Promise<ClaudeCodeInitialization | null>;
  identify: () => Promise<string | null>;
  now: () => number;
};

/**
 * Builds the cached reader behind `loadClaudeCodeInitialization`: one reading
 * serves every caller until it expires, Claude Code is updated (a new release
 * is how new models arrive, so they must not wait out the cache), or a caller
 * asks for a fresh one. Exported for tests.
 */
export function createClaudeInitializationReader({ read, identify, now }: InitializationReaderDependencies) {
  let cached: { value: ClaudeCodeInitialization | null; installed: string | null; expiresAt: number } | null = null;
  // Kept with the install it is reading, so a caller that arrives after an
  // update does not join a reading of the version before it.
  let inFlight: { installed: string | null; reading: Promise<ClaudeCodeInitialization | null> } | null = null;

  return async ({ refresh = false }: { refresh?: boolean } = {}): Promise<ClaudeCodeInitialization | null> => {
    const installed = await identify();
    if (!refresh && cached && cached.installed === installed && cached.expiresAt > now()) {
      return cached.value;
    }
    if (inFlight?.installed === installed) {
      return inFlight.reading;
    }
    // Settles to null rather than rejecting, and always clears `inFlight`: a
    // rejection kept here would be served to every caller until a restart.
    const started = {
      installed,
      reading: read().catch(() => null).then((value) => {
        if (inFlight === started) {
          cached = { value, installed, expiresAt: now() + (value ? CACHE_TTL_MS : FAILURE_RETRY_MS) };
          inFlight = null;
        }
        return value;
      }),
    };
    inFlight = started;
    return started.reading;
  };
}

const readClaudeInitialization = createClaudeInitializationReader({
  read: readInitialization,
  identify: identifyInstalledClaudeCode,
  now: Date.now,
});

/**
 * Used by the Claude models provider and, through the providers barrel, the
 * Commands module: Claude Code's own model list and slash commands, read once
 * and cached (`refresh` reads them again). Resolves to null when Claude Code
 * cannot be started, so callers fall back to their static lists.
 */
export function loadClaudeCodeInitialization(options: { refresh?: boolean } = {}): Promise<ClaudeCodeInitialization | null> {
  // Under `node --test` a route test must not start the real CLI; the static
  // lists stand in, as they do on a machine without Claude Code.
  if (process.env.NODE_TEST_CONTEXT) {
    return Promise.resolve(null);
  }
  return readClaudeInitialization(options);
}

/**
 * Used by the Commands module (through the providers barrel) to list the slash
 * commands Claude Code itself accepts, with their summaries; empty when Claude
 * Code cannot be started.
 */
export async function listClaudeCodeCommands(): Promise<SlashCommand[]> {
  return (await loadClaudeCodeInitialization())?.commands ?? [];
}
