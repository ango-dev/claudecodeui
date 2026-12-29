import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { isCodexThreadTurnLive } from '@/modules/providers/list/codex/codex-live-subagents.js';
import { buildCodexContextUsage } from '@/shared/index.js';
import { parseFilesInputTag, toImageAttachments } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import { prepareTranscriptMessages } from '@/shared/message-unification.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  MemoryCitation,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  AppError,
  createNormalizedMessage,
  generateMessageId,
  readNewlineDelimitedLines,
  readObjectRecord,
  sliceTailPage,
  truncateSubagentActivity,
} from '@/shared/utils.js';

const PROVIDER = 'codex';

/**
 * How far up the `~/.codex/sessions/<year>/<month>/<day>` tree a subagent
 * rollout is searched for when it is not next to its parent. Spawned agents
 * are written seconds after the parent, so one directory level up (the month)
 * already covers a run that crosses midnight.
 */
const SUBAGENT_LOOKUP_PARENT_LEVELS = 2;

/**
 * Upper bound on how much of a subagent's timeline is sent to the client. A
 * long-running agent can record hundreds of tool calls, and the transcript only
 * ever shows them behind a collapsed header, so shipping the whole history on
 * every load costs far more than it shows.
 */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

type CodexHistoryResult = {
  messages: AnyRecord[];
  total?: number;
  hasMore?: boolean;
  offset?: number;
  limit?: number | null;
  tokenUsage?: unknown;
};

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isVisibleCodexUserMessage(payload: AnyRecord | null | undefined): boolean {
  if (!payload || payload.type !== 'user_message') {
    return false;
  }

  if (payload.kind && payload.kind !== 'plain') {
    return false;
  }

  return typeof payload.message === 'string' && payload.message.trim().length > 0;
}

/**
 * Follows which turn a Codex rollout is inside as its rows stream past.
 *
 * Codex writes no per-row id — every line is `{timestamp, type, payload}` and
 * the `user_message` event that carries a prompt has no identity of its own —
 * so a turn id is the only durable address a user message has. Turns are
 * bracketed by rows that do carry `turn_id`: `task_started` opens one,
 * `turn_context` restates it, `task_complete` closes it, and the prompt is
 * written between them. That id is also exactly what `thread/fork` cuts at,
 * which is what makes "edit this message" and "fork from here" addressable
 * for Codex at all.
 *
 * `thread_rolled_back` retires the last N turns in place: the rows stay in the
 * file, but the turns are no longer part of the thread and the fork endpoint
 * refuses to cut at one. They are tracked here so a retired turn is never
 * offered as an anchor, rather than discovered when the fork fails.
 */
function createCodexTurnTracker() {
  /** Turn ids still part of the conversation, oldest first. */
  const liveTurnIds: string[] = [];
  const seenTurnIds = new Set<string>();
  const rolledBackTurnIds = new Set<string>();
  let currentTurnId: string | undefined;

  return {
    /** Feeds one rollout row in. */
    observe(entryType: unknown, payload: AnyRecord): void {
      if (entryType === 'event_msg' && payload.type === 'thread_rolled_back') {
        const retiredTurns = Number(payload.num_turns);
        for (let retired = 0; retired < retiredTurns && liveTurnIds.length > 0; retired++) {
          rolledBackTurnIds.add(liveTurnIds.pop() as string);
        }
        currentTurnId = undefined;
        return;
      }

      const turnId = readNonEmptyString(payload.turn_id);
      if (!turnId) {
        return;
      }
      currentTurnId = turnId;
      if (!seenTurnIds.has(turnId)) {
        seenTurnIds.add(turnId);
        liveTurnIds.push(turnId);
      }
    },
    /** The turn the rows being read belong to, or undefined outside one. */
    getCurrentTurnId(): string | undefined {
      return currentTurnId;
    },
    getLiveTurnIds(): string[] {
      return liveTurnIds;
    },
    isRolledBack(turnId: string): boolean {
      return rolledBackTurnIds.has(turnId);
    },
  };
}

/**
 * Reads the turns a Codex rollout still contains, oldest first.
 *
 * A separate pass rather than a by-product of the transcript reader: this runs
 * once when a message is edited, while the reader runs on every history fetch,
 * and both share the one rule for what a live turn is.
 */
async function readCodexLiveTurnIds(filePath: string): Promise<string[]> {
  const turns = createCodexTurnTracker();
  for await (const line of readCodexRolloutLines(filePath)) {
    if (!line.trim()) {
      continue;
    }
    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      continue;
    }
    const payload = readObjectRecord(entry.payload);
    if (payload) {
      turns.observe(entry.type, payload);
    }
  }

  return turns.getLiveTurnIds();
}

/** Resolve reference-backed history without requiring the source to remain indexed. */
async function findCodexHistorySource(filePath: string, threadId: string): Promise<string | null> {
  const indexed = sessionsDb.getSessionByProviderSessionId(threadId);
  if (indexed?.provider === PROVIDER && indexed.jsonl_path) {
    try {
      if ((await fsp.stat(indexed.jsonl_path)).isFile()) {
        return indexed.jsonl_path;
      }
    } catch {
      // The native CLI can archive a rollout without updating the app row.
    }
  }

  let directory = path.dirname(filePath);
  while (path.dirname(directory) !== directory) {
    if (path.basename(directory) === 'sessions' || path.basename(directory) === 'archived_sessions') {
      const home = path.dirname(directory);
      for (const storage of ['sessions', 'archived_sessions']) {
        const found = await findFileWithSuffix(path.join(home, storage), `-${threadId}.jsonl`, 3);
        if (found) return found;
      }
      break;
    }
    directory = path.dirname(directory);
  }
  return null;
}

/**
 * Codex 0.160 paginated forks keep a frozen prefix in `history_base` instead
 * of copying it. Read each ancestor only through its recorded byte boundary,
 * then the child's own rows. `forked_from_id` alone also appears on copied
 * legacy rollouts and must never cause history to be included twice.
 */
async function* readCodexRolloutLines(
  filePath: string,
  endByteOffset?: number,
  ancestors = new Set<string>(),
): AsyncGenerator<string> {
  const canonicalPath = await fsp.realpath(filePath);
  if (ancestors.has(canonicalPath) || ancestors.size >= 128) {
    throw new AppError('Codex fork history contains a cyclic or excessively deep source chain.', {
      code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
    });
  }
  if (endByteOffset !== undefined) {
    if ((await fsp.stat(canonicalPath)).size < endByteOffset) {
      throw new AppError('The source transcript is shorter than the Codex fork snapshot.', {
        code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
      });
    }
    if (endByteOffset === 0) return;
  }
  const nextAncestors = new Set(ancestors).add(canonicalPath);
  const stream = fsSync.createReadStream(canonicalPath, {
    ...(endByteOffset !== undefined ? { end: endByteOffset - 1 } : {}),
  });
  const lines = readNewlineDelimitedLines(stream);
  let readMetadata = false;
  try {
    for await (const line of lines) {
      let entry: AnyRecord | undefined;
      if (!readMetadata) {
        try { entry = readObjectRecord(JSON.parse(line)) ?? undefined; } catch { /* Skip malformed rows. */ }
      }
      if (entry?.type === 'session_meta') {
        readMetadata = true;
        const payload = readObjectRecord(entry.payload);
        if (payload?.history_base != null) {
          const base = readObjectRecord(payload.history_base);
          const threadId = readNonEmptyString(base?.thread_id);
          const offset = base?.end_byte_offset;
          if (!threadId || !/^[a-zA-Z0-9-]+$/.test(threadId)
            || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
            throw new AppError('Codex fork history has an invalid source boundary.', {
              code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
            });
          }
          const sourcePath = await findCodexHistorySource(canonicalPath, threadId);
          if (!sourcePath) {
            throw new AppError('The source transcript referenced by this Codex fork is unavailable.', {
              code: 'CODEX_HISTORY_SOURCE_UNAVAILABLE', statusCode: 502,
            });
          }
          yield* readCodexRolloutLines(sourcePath, offset, nextAncestors);
        }
      }
      yield line;
    }
  } finally {
    stream.destroy();
  }
}

/**
 * Reads the image attachments Codex records on `user_message` events.
 * Turns sent with `local_image` input items land in `local_images` as file
 * paths (verified against real rollout JSONL); the `images` array can carry
 * base64 data URLs, which are passed through as inline `data` attachments so
 * the UI can preview them without a file lookup.
 *
 * Exported for tests.
 */
export function extractCodexUserImages(
  payload: AnyRecord | null | undefined,
): Array<{ path?: string; data?: string }> | undefined {
  if (!payload) {
    return undefined;
  }

  const candidates = [
    ...(Array.isArray(payload.local_images) ? payload.local_images : []),
    ...(Array.isArray(payload.images) ? payload.images : []),
  ];

  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const entry of candidates) {
    if (typeof entry !== 'string' || !entry.trim()) {
      continue;
    }
    if (entry.startsWith('data:')) {
      attachments.push({ data: entry });
    } else {
      attachments.push(...toImageAttachments([entry]));
    }
  }

  return attachments.length > 0 ? attachments : undefined;
}

function extractCodexTextContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }

  return content
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      const record = item as AnyRecord;
      if (
        (record.type === 'input_text' || record.type === 'output_text' || record.type === 'text')
        && typeof record.text === 'string'
      ) {
        return record.text;
      }

      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Reads image inputs from a typed UserMessage item. */
function extractCodexTypedUserImages(
  content: unknown,
): Array<{ path?: string; data?: string }> | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }

  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const rawEntry of content) {
    const entry = readObjectRecord(rawEntry);
    if (!entry) {
      continue;
    }

    const value = entry.type === 'local_image'
      ? readNonEmptyString(entry.path)
      : entry.type === 'image'
        ? readNonEmptyString(entry.image_url)
        : undefined;
    if (!value) {
      continue;
    }
    if (value.startsWith('data:')) {
      attachments.push({ data: value });
    } else {
      attachments.push(...toImageAttachments([value]));
    }
  }

  return attachments.length > 0 ? attachments : undefined;
}

/**
 * Reads the markdown out of Codex's `<proposed_plan>` envelope.
 *
 * Codex delivers a plan as a wrapped assistant message while Claude delivers
 * one as an `ExitPlanMode` call. Recognizing the envelope here lets both end up
 * on the same plan card instead of one provider showing a card and the other
 * showing prose with a stray tag in it. The closing tag is optional because a
 * streamed plan exposes the opening tag first.
 *
 * Exported for tests.
 */
export function readCodexProposedPlan(text: string): string | null {
  const openingTag = /^\s*<proposed_plan>[ \t]*(?:\r?\n)?/i;
  if (!openingTag.test(text)) {
    return null;
  }

  const body = text
    .replace(openingTag, '')
    .replace(/(?:\r?\n)?[ \t]*<\/proposed_plan>\s*$/i, '')
    .trim();

  return body || null;
}

/**
 * The block Codex appends to a reply that leaned on its memory files. It is
 * always the last thing in the message and is meant for programmatic parsing,
 * so it reads as raw XML when left in the prose.
 */
const CODEX_MEMORY_CITATION_BLOCK = /<oai-mem-citation>([\s\S]*?)<\/oai-mem-citation>\s*$/i;

/**
 * Lifts Codex's memory citations out of an assistant reply.
 *
 * The block names the memory files and line ranges the answer drew on, which is
 * worth showing — but as a footnote under the reply, not as markup inside it.
 * The trailing `<rollout_ids>` list is dropped: those are handles to earlier
 * rollouts that the transcript view has no way to open.
 *
 * Exported for tests.
 */
export function readCodexMemoryCitations(text: string): { text: string; memoryCitations?: MemoryCitation[] } {
  const block = CODEX_MEMORY_CITATION_BLOCK.exec(text);
  if (!block) {
    return { text };
  }

  const entries = /<citation_entries>([\s\S]*?)<\/citation_entries>/i.exec(block[1])?.[1] ?? '';
  const memoryCitations: MemoryCitation[] = [];
  for (const line of entries.split('\n')) {
    const entry = line.trim();
    if (!entry) {
      continue;
    }

    const noteMarker = entry.indexOf('|note=');
    const source = (noteMarker === -1 ? entry : entry.slice(0, noteMarker)).trim();
    if (!source) {
      continue;
    }

    const note = noteMarker === -1
      ? ''
      : entry.slice(noteMarker + '|note='.length).trim().replace(/^\[/, '').replace(/\]$/, '').trim();
    memoryCitations.push(note ? { source, note } : { source });
  }

  const prose = text.slice(0, block.index).trimEnd();
  return memoryCitations.length > 0 ? { text: prose, memoryCitations } : { text: prose };
}

function extractCodexToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }

  if (!Array.isArray(output)) {
    return output == null ? '' : JSON.stringify(output);
  }

  return output
    .map((item) => {
      const record = readObjectRecord(item);
      return typeof record?.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('');
}

// ─── Codex "code mode" exec scripts ─────────────────────────────────────────
// Newer Codex builds (and every Sol-family model) stop calling shell/patch
// tools directly. Instead they emit one `exec` custom tool call whose input is
// a small JavaScript program that awaits `tools.<name>({...})`. Persisting that
// program verbatim is what makes the transcript read as raw machinery, so it is
// parsed back into the operations it performs.

type CodexExecOperation =
  | { kind: 'shell'; command: string; justification?: string }
  | { kind: 'stdin'; chars: string }
  | { kind: 'patch'; patch: string }
  | { kind: 'search'; queries: string[] }
  | { kind: 'plan'; todos: CodexPlanTodo[] };

/** One step of a checklist, in the shape the shared todo renderer consumes. */
type CodexPlanTodo = { content: string; status: string };

/**
 * Decodes one JavaScript string literal (single, double or backtick quoted).
 *
 * Template literals with `${}` interpolation are returned with the expression
 * text intact — the transcript has no bindings to evaluate, and showing the
 * raw template is still far more readable than the surrounding program.
 */
function decodeJavaScriptStringLiteral(literal: string): string {
  if (literal.startsWith('"')) {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return literal.slice(1, -1);
    }
  }

  return literal
    .slice(1, -1)
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([\\'`])/g, '$1');
}

/**
 * Returns the source of the argument list of the call that opens at
 * `openParenIndex`, skipping over parens that appear inside string literals.
 *
 * A plain regex cannot be used here: shell commands routinely embed `(`/`)`
 * and quotes, so the argument object has to be found by balancing.
 */
function readCallArguments(source: string, openParenIndex: number): string | null {
  let depth = 0;
  let quote: string | null = null;

  for (let index = openParenIndex; index < source.length; index += 1) {
    const character = source[index];

    if (quote) {
      if (character === '\\') {
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }

    if (character === '(') {
      depth += 1;
      continue;
    }

    if (character === ')') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openParenIndex + 1, index);
      }
    }
  }

  return null;
}

/** Reads `key: "value"` / `"key": "value"` out of an object-literal source. */
function readStringProperty(objectSource: string, key: string): string | undefined {
  const pattern = new RegExp(
    `(?:["']${key}["']|\\b${key})\\s*:\\s*(String\\.raw\\s*)?("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)`,
    's',
  );
  const match = pattern.exec(objectSource);
  if (!match) {
    return undefined;
  }
  return match[1] ? match[2].slice(1, -1) : decodeJavaScriptStringLiteral(match[2]);
}

/**
 * Reads the command of a shell call made from an exec script: written out at
 * the call, or kept in a constant the call names (`{ cmd }`, `{ cmd: check }`).
 */
function readShellCommandArgument(argumentSource: string, source: string): string | undefined {
  const literal = readStringProperty(argumentSource, 'command') ?? readStringProperty(argumentSource, 'cmd');
  if (literal) {
    return literal;
  }
  const reference = /[{,]\s*(command|cmd)\s*(?::\s*([A-Za-z_$][\w$]*)\s*)?(?=[,}])/.exec(argumentSource);
  const variable = reference?.[2] ?? reference?.[1];
  if (!variable) {
    return undefined;
  }
  // The declaration is read as the property it would have been at the call.
  const declaration = new RegExp(`\\b(?:const|let|var)\\s+${variable.replaceAll('$', '\\$')}\\s*=([\\s\\S]*)`).exec(source);
  return declaration && /^\s*(?:String\.raw\s*)?["'`]/.test(declaration[1])
    ? readStringProperty(`value:${declaration[1]}`, 'value')
    : undefined;
}

/** Reads every `q: "..."` entry out of a `web__run` search-query array. */
function readSearchQueries(objectSource: string): string[] {
  const pattern = /(?:["']q["']|\bq)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;
  return Array.from(objectSource.matchAll(pattern), (match) => decodeJavaScriptStringLiteral(match[1]));
}

/**
 * Finds the patch body an `apply_patch` call is given.
 *
 * The program almost always assigns it to a local first
 * (`const patch = "*** Begin Patch..."; tools.apply_patch(patch)`), so the
 * argument itself is usually an identifier. Scanning the whole script for the
 * literal that carries the patch header covers both forms.
 */
function readPatchLiteral(source: string): string | undefined {
  const pattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;
  for (const match of source.matchAll(pattern)) {
    const decoded = decodeJavaScriptStringLiteral(match[1]);
    if (decoded.includes('*** Begin Patch')) {
      return decoded;
    }
  }
  return undefined;
}

/**
 * Reads the steps of an `update_plan` call made from an exec script.
 *
 * The script writes its argument as a JavaScript object literal with unquoted
 * keys, so it is not JSON — each `{step, status}` entry is matched directly.
 */
function readPlanSteps(objectSource: string): CodexPlanTodo[] {
  const todos: CodexPlanTodo[] = [];
  for (const entry of objectSource.matchAll(/\{([^{}]*)\}/g)) {
    const content = readStringProperty(entry[1], 'step') ?? readStringProperty(entry[1], 'content');
    if (content) {
      todos.push({ content, status: readStringProperty(entry[1], 'status') ?? 'pending' });
    }
  }

  return todos;
}

/**
 * Recovers commands a script keeps in a local array and maps over, which is how
 * Codex batches several shell calls:
 *   `const cmds = ["a", "b"]; await Promise.all(cmds.map(command => tools.shell_command({ command })))`
 * The call site then passes `{ command }` shorthand, so there is no literal to
 * read at the call itself.
 */
function readMappedCommandCandidates(source: string): string[] {
  const commands: string[] = [];
  const arrayPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]\s*;/g;
  const stringPattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;

  for (const arrayMatch of source.matchAll(arrayPattern)) {
    if (!new RegExp(`\\b${arrayMatch[1]}\\.map\\s*\\(`).test(source)) {
      continue;
    }
    for (const stringMatch of arrayMatch[2].matchAll(stringPattern)) {
      commands.push(decodeJavaScriptStringLiteral(stringMatch[1]));
    }
  }

  return commands;
}

/**
 * Turns one Codex `exec` script into the operations it performs, in source
 * order. An empty result means the script did nothing recognizable and the
 * caller should fall back to showing it as code.
 *
 * Exported for tests.
 */
export function parseCodexExecScript(input: unknown): CodexExecOperation[] {
  const source = typeof input === 'string' ? input : String(input ?? '');
  if (!source.includes('tools.')) {
    return [];
  }

  const operations: CodexExecOperation[] = [];
  const callPattern = /tools\.([A-Za-z_0-9]+)\s*\(/g;
  /** Filled in lazily, and only once, for shorthand-argument shell calls. */
  let mappedCommands: string[] | null = null;

  for (const match of source.matchAll(callPattern)) {
    const toolName = match[1];
    const openParenIndex = match.index + match[0].length - 1;
    const argumentSource = readCallArguments(source, openParenIndex) ?? '';

    switch (toolName) {
      case 'shell_command':
      case 'exec_command': {
        const command = readShellCommandArgument(argumentSource, source);
        if (command) {
          operations.push({
            kind: 'shell',
            command,
            justification: readStringProperty(argumentSource, 'justification'),
          });
          break;
        }

        if (mappedCommands === null) {
          mappedCommands = readMappedCommandCandidates(source);
          for (const mappedCommand of mappedCommands) {
            operations.push({ kind: 'shell', command: mappedCommand });
          }
        }
        break;
      }
      case 'write_stdin': {
        operations.push({ kind: 'stdin', chars: readStringProperty(argumentSource, 'chars') ?? '' });
        break;
      }
      case 'apply_patch': {
        const patch = readPatchLiteral(argumentSource) ?? readPatchLiteral(source);
        if (patch) {
          operations.push({ kind: 'patch', patch });
        }
        break;
      }
      case 'web__run':
      case 'web_search': {
        const queries = readSearchQueries(argumentSource);
        if (queries.length > 0) {
          operations.push({ kind: 'search', queries });
        }
        break;
      }
      case 'update_plan': {
        const todos = readPlanSteps(argumentSource);
        if (todos.length > 0) {
          operations.push({ kind: 'plan', todos });
        }
        break;
      }
      default:
        break;
    }
  }

  return operations;
}

// ─── What an exec script really ran ─────────────────────────────────────────

/** One thing an exec script did, as the tool row that shows it. */
type CodexScriptWork = {
  toolId: string;
  toolName: string;
  toolInput: AnyRecord;
  output: string;
  isError: boolean;
};

/**
 * Reads what Codex recorded of one command, patch, MCP call or picture into
 * rows, or nothing for any other item.
 *
 * Paginated rollouts hold an `item_completed` for each, with the command as it
 * was run, its output and its exit code (seen from Codex 0.177.4). The row ids
 * are those of the live rows (`transformCodexThreadItem`), so the re-read at a
 * turn's end puts the same rows in the same place.
 */
function readCodexScriptWork(item: AnyRecord): CodexScriptWork[] {
  const toolId = readNonEmptyString(item.id) ?? '';
  const failed = item.status === 'failed' || item.status === 'declined';
  switch (item.type) {
    case 'CommandExecution': {
      const argv: unknown[] = Array.isArray(item.command) ? item.command : [item.command];
      // `bash -lc <command>`, `pwsh -NoProfile -Command <command>`: the command is what was asked for.
      const isShell = argv.length > 2 && /^-(?:l?c|Command)$/i.test(String(argv.at(-2)));
      const output = readNonEmptyString(item.aggregated_output) ?? '';
      return [{
        toolId,
        toolName: 'Bash',
        toolInput: { command: isShell ? String(argv.at(-1)) : argv.join(' ') },
        output: item.status === 'declined' && !output ? 'The command was declined.' : output,
        isError: failed || (typeof item.exit_code === 'number' && item.exit_code !== 0),
      }];
    }
    case 'FileChange':
      return readPatchApplyChanges(item.changes).map((change, index) => ({
        toolId: `${toolId}#${index}`,
        toolName: change.changeType === 'add' ? 'Write' : 'Edit',
        toolInput: fileChangeToToolInput(change),
        output: failed ? String(item.stderr || item.stdout || 'Patch failed') : '',
        isError: failed,
      }));
    case 'McpToolCall':
      return [{
        toolId,
        toolName: `mcp__${String(item.server)}__${String(item.tool)}`,
        toolInput: readObjectRecord(item.arguments) ?? {},
        output: item.error
          ? String(readObjectRecord(item.error)?.message ?? item.error)
          : JSON.stringify(item.result ?? ''),
        isError: failed || Boolean(item.error),
      }];
    case 'ImageView': {
      const location = String(item.path ?? '');
      let filePath = location;
      try {
        filePath = location.startsWith('file:') ? fileURLToPath(location) : location;
      } catch {
        // Another system's path; the address says as much.
      }
      return [{ toolId, toolName: 'view_image', toolInput: { path: filePath }, output: '', isError: false }];
    }
    default:
      return [];
  }
}

/**
 * Tells which exec script did the work Codex recorded.
 *
 * A record names no script, only when its work began, and may come long after
 * the script's own output: a command left running is recorded once it ends.
 * It belongs to the newest script called before then. Used by the readers of a
 * session and of a subagent, which drop what they guessed from the text of a
 * script (`parseCodexExecScript`) that has records.
 */
function createCodexScriptTracker() {
  const scripts: { callId: string; calledAt: number }[] = [];
  const recordedCallIds = new Set<string>();

  return {
    observeCall(callId: string, timestamp: string | undefined): void {
      scripts.push({ callId, calledAt: Date.parse(timestamp ?? '') || 0 });
    },
    /** Whether the item of this `item_completed` was a script's doing; its script then counts as recorded. */
    claim(payload: AnyRecord, item: AnyRecord): boolean {
      // Codex gives a script's calls ids of their own; an item under a call's id is that call.
      if (scripts.length === 0 || !readNonEmptyString(item.id)?.startsWith('exec-')) {
        return false;
      }
      const startedAt = typeof payload.started_at_ms === 'number' ? payload.started_at_ms : Infinity;
      const script = scripts.filter((candidate) => candidate.calledAt <= startedAt).at(-1) ?? scripts[0];
      recordedCallIds.add(script.callId);
      return true;
    },
    isRecorded: (callId: string): boolean => recordedCallIds.has(callId),
  };
}

/** The rows made from the text of one exec script, and how the script itself broke, if it did. */
type GuessedCodexScript = {
  input: unknown;
  rows: AnyRecord[];
  failure?: { timestamp: string; error: string };
};

/**
 * Drops the guessed rows of every script whose work Codex recorded, with their
 * results. A recorded script that broke keeps a row for its own error, which
 * none of the commands it ran shows.
 */
function dropGuessedScriptRows(
  messages: AnyRecord[],
  scripts: Map<string, GuessedCodexScript>,
  isRecorded: (callId: string) => boolean,
): void {
  const droppedIds = new Set<string>();
  for (const [callId, script] of scripts) {
    if (!isRecorded(callId)) {
      continue;
    }
    script.rows.forEach((row) => droppedIds.add(String(row.toolCallId)));
    if (script.failure) {
      const { timestamp, error } = script.failure;
      const toolCallId = `${callId}~failure`;
      messages.push(
        { type: 'tool_use', timestamp, toolName: 'exec', toolInput: script.input, toolCallId },
        { type: 'tool_result', timestamp, toolCallId, output: error, isError: true },
      );
    }
  }
  let kept = 0;
  for (const message of messages) {
    if (!droppedIds.has(String(message.toolCallId ?? ''))) {
      messages[kept++] = message;
    }
  }
  messages.length = kept;
}

/** When the work of an `item_completed` began, for its row's place in the transcript. */
function readItemStart(payload: AnyRecord, fallback: string): string {
  return typeof payload.started_at_ms === 'number' ? new Date(payload.started_at_ms).toISOString() : fallback;
}

// ─── Codex shell output ─────────────────────────────────────────────────────

type CodexShellOutput = {
  output: string;
  /** Set when the command has exited; `undefined` while it is still running. */
  exitCode?: number;
  /** Present while the command runs in the background under this cell id. */
  runningCellId?: string;
  truncated: boolean;
};

/**
 * Strips the two nested envelopes Codex wraps shell output in.
 *
 * The outer one reports on the sandbox *script* (`Script completed`, its wall
 * time, and `Output:`); the inner one reports on the *command* (`Exit code`,
 * its own wall time, an optional line count). Neither is useful in a chat
 * transcript, but the exit code decides whether the row is shown as failed, so
 * it is lifted out before the text is discarded.
 *
 * Exported for tests.
 */
export function cleanCodexShellOutput(rawOutput: string): CodexShellOutput {
  let output = rawOutput;
  let exitCode: number | undefined;
  let runningCellId: string | undefined;
  let truncated = false;

  const runningMatch = /^Script running with cell ID\s+(\S+)[^\n]*\n?/i.exec(output);
  if (runningMatch) {
    runningCellId = runningMatch[1];
    output = output.slice(runningMatch[0].length);
  } else {
    output = output.replace(/^Script (?:completed|failed)[^\n]*\n?/i, '');
  }

  output = output.replace(/^Wall time[^\n]*\n?/i, '');
  output = output.replace(/^Output:\s*\n?/i, '');
  output = output.replace(/^Script error:\s*\n?/i, '');

  const truncationMatch = /^Warning: truncated output[^\n]*\n(?:Total output lines:[^\n]*\n)?\n?/i.exec(output);
  if (truncationMatch) {
    truncated = true;
    output = output.slice(truncationMatch[0].length);
    output = output.replace(/^Script error:\s*\n?/i, '');
  }

  const exitCodeMatch = /^Exit code:\s*(-?\d+)[^\n]*\n?/i.exec(output);
  if (exitCodeMatch) {
    exitCode = Number.parseInt(exitCodeMatch[1], 10);
    output = output.slice(exitCodeMatch[0].length);
    output = output.replace(/^Wall time:[^\n]*\n?/i, '');
    output = output.replace(/^Total output lines:[^\n]*\n?/i, '');
    output = output.replace(/^Output:\s*\n?/i, '');
  }

  return { output, exitCode, runningCellId, truncated };
}

/**
 * `write_stdin` answers with a JSON envelope rather than plain text. Only its
 * `output` and `exit_code` matter to a reader.
 */
function readCodexStdinOutput(rawOutput: string): CodexShellOutput | null {
  const trimmed = rawOutput.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart === -1) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as AnyRecord;
    if (typeof parsed.output !== 'string') {
      return null;
    }
    return {
      output: parsed.output,
      exitCode: typeof parsed.exit_code === 'number' ? parsed.exit_code : undefined,
      truncated: false,
    };
  } catch {
    return null;
  }
}

// ─── Unified patches ────────────────────────────────────────────────────────

type CodexFileChange = {
  filePath: string;
  /** `add` and `delete` are rendered as a whole-file write/removal. */
  changeType: 'add' | 'update' | 'delete';
  oldText: string;
  newText: string;
};

/**
 * Rebuilds the before/after text of one unified diff.
 *
 * Only the hunks are available — never the whole file — so the reconstruction
 * keeps context lines in both sides and drops hunk headers. Feeding that pair
 * to the frontend's line differ reproduces exactly the additions, removals and
 * surrounding context the patch described, which is what Claude's `Edit` rows
 * already show.
 *
 * Exported for tests.
 */
export function unifiedDiffToTexts(unifiedDiff: string): { oldText: string; newText: string } {
  const oldLines: string[] = [];
  const newLines: string[] = [];

  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('\\ No newline')) {
      continue;
    }
    if (line.startsWith('+')) {
      newLines.push(line.slice(1));
      continue;
    }
    if (line.startsWith('-')) {
      oldLines.push(line.slice(1));
      continue;
    }
    const contextLine = line.startsWith(' ') ? line.slice(1) : line;
    oldLines.push(contextLine);
    newLines.push(contextLine);
  }

  // A unified diff ends with a newline, which would otherwise reconstruct as a
  // phantom trailing blank line on both sides.
  if (oldLines[oldLines.length - 1] === '' && newLines[newLines.length - 1] === '') {
    oldLines.pop();
    newLines.pop();
  }

  return { oldText: oldLines.join('\n'), newText: newLines.join('\n') };
}

/**
 * Splits a `*** Begin Patch` body into one change per file.
 *
 * Exported for tests.
 */
export function parseCodexPatch(patch: string): CodexFileChange[] {
  const changes: CodexFileChange[] = [];
  const lines = patch.split('\n');
  let current: { filePath: string; changeType: CodexFileChange['changeType']; body: string[] } | null = null;

  const flush = () => {
    if (!current) {
      return;
    }
    const { oldText, newText } = unifiedDiffToTexts(current.body.join('\n'));
    changes.push({
      filePath: current.filePath,
      changeType: current.changeType,
      oldText: current.changeType === 'add' ? '' : oldText,
      newText: current.changeType === 'delete' ? '' : newText,
    });
    current = null;
  };

  for (const line of lines) {
    const fileHeader = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/.exec(line);
    if (fileHeader) {
      flush();
      const changeType = fileHeader[1].toLowerCase() as CodexFileChange['changeType'];
      current = { filePath: fileHeader[2].trim(), changeType, body: [] };
      continue;
    }

    if (line.startsWith('*** ')) {
      // `*** Begin Patch`, `*** End Patch`, `*** Move to:` — never diff content.
      continue;
    }

    current?.body.push(line);
  }

  flush();
  return changes;
}

/** Converts a `patch_apply_end` change map into the same per-file shape. */
function readPatchApplyChanges(changes: unknown): CodexFileChange[] {
  const record = readObjectRecord(changes);
  if (!record) {
    return [];
  }

  const parsed: CodexFileChange[] = [];
  for (const [filePath, rawChange] of Object.entries(record)) {
    const change = readObjectRecord(rawChange);
    if (!change) {
      continue;
    }
    const changeType = change.type === 'add' || change.type === 'delete' ? change.type : 'update';
    const { oldText, newText } = unifiedDiffToTexts(
      typeof change.unified_diff === 'string' ? change.unified_diff : '',
    );
    // An added or deleted file comes whole, not as a diff.
    const content = readNonEmptyString(change.content);
    parsed.push({
      filePath,
      changeType,
      oldText: changeType === 'add' ? '' : (content ?? oldText),
      newText: changeType === 'delete' ? '' : (content ?? newText),
    });
  }

  return parsed;
}

/** The input of the `Write` or `Edit` row that shows one file's change. */
function fileChangeToToolInput(change: CodexFileChange): AnyRecord {
  return {
    file_path: change.filePath,
    old_string: change.oldText,
    new_string: change.newText,
    ...(change.changeType === 'delete' ? { deleted: true } : {}),
  };
}

/** Maps a file change onto the tool the frontend already renders diffs for. */
function fileChangeToToolMessage(change: CodexFileChange, timestamp: string, toolCallId: string): AnyRecord {
  const toolName = change.changeType === 'add' ? 'Write' : 'Edit';
  return {
    type: 'tool_use',
    timestamp,
    toolName,
    toolInput: JSON.stringify(fileChangeToToolInput(change)),
    toolCallId,
  };
}

/** Reads the `file_path` back out of a rendered file-change row. */
function readRowFilePath(row: AnyRecord): string {
  try {
    return String((JSON.parse(String(row.toolInput ?? '{}')) as AnyRecord).file_path ?? '');
  } catch {
    return '';
  }
}

/**
 * Rewrites the rows reconstructed from a patch call's input with the
 * authoritative diffs Codex reports once the patch has been applied.
 *
 * Rows are matched by path, never by position: `patch_apply_end` reports the
 * touched files in map order, which does not follow the order they appeared in
 * the patch body. Rows whose file the report does not mention are dropped
 * rather than left behind claiming an edit that never happened.
 */
function rewritePatchRows(
  rows: AnyRecord[],
  changes: CodexFileChange[],
  callId: string,
  messages: AnyRecord[],
): void {
  const rowsByPath = new Map<string, AnyRecord>();
  for (const row of rows) {
    rowsByPath.set(readRowFilePath(row), row);
  }

  const keptRows: AnyRecord[] = [];
  for (const [index, change] of changes.entries()) {
    const replacement = fileChangeToToolMessage(change, String(rows[0]?.timestamp ?? ''), `${callId}#${index}`);
    const existing = rowsByPath.get(change.filePath);
    if (existing) {
      existing.toolName = replacement.toolName;
      existing.toolInput = replacement.toolInput;
      keptRows.push(existing);
      rowsByPath.delete(change.filePath);
      continue;
    }

    replacement.timestamp = rows[0]?.timestamp ?? replacement.timestamp;
    keptRows.push(replacement);
    messages.push(replacement);
  }

  for (const surplus of rowsByPath.values()) {
    const position = messages.indexOf(surplus);
    if (position !== -1) {
      messages.splice(position, 1);
    }
  }

  rows.splice(0, rows.length, ...keptRows);
}

// ─── Subagents ──────────────────────────────────────────────────────────────

type CodexSubagentRecord = {
  toolCallId: string;
  message: AnyRecord;
  agentPath?: string;
  agentThreadId?: string;
  nickname?: string;
  model?: string;
  /** Whether the Task row already has its result row. */
  isComplete: boolean;
  /**
   * What the parent's rollout says about how the agent's run ended, short of
   * an answer delivered to it: a v2 `SubAgentActivity` `completed` /
   * `interrupted`, or a v1 `wait` call's per-agent state.
   */
  reported?: { status: SubagentInfo['status']; result?: string };
};

/** A v1 agent state as the rollout spells it: `"running"`, `{"completed": "…"}`, `{"errored": "…"}`. */
function readCodexCollabAgentState(state: unknown): { status: SubagentInfo['status']; message?: string } | null {
  const word = typeof state === 'string' ? state : Object.keys(readObjectRecord(state) ?? {})[0];
  const message = typeof state === 'string' ? undefined : readNonEmptyString(readObjectRecord(state)?.[word ?? '']);
  switch (word) {
    case 'completed':
      return { status: 'completed', message };
    case 'errored':
    case 'not_found':
      return { status: 'failed', message };
    case 'interrupted':
    case 'shutdown':
      return { status: 'stopped', message };
    default:
      return null;
  }
}

/**
 * Takes one paginated-rollout `item_completed` about spawned agents
 * (recorded from Codex 0.177.4):
 *
 * - v2 `SubAgentActivity`: `kind: "started"` names the spawn call (`id`), the
 *   agent's thread (`agent_thread_id`) and path; `kind: "completed"` (only
 *   for a run that succeeded) and `"interrupted"` report how it ended. A
 *   `started` whose call is not in the file (a spawn made from inside an
 *   `exec` script, or a resumed thread) gets a Task row of its own.
 * - v1 `CollabAgentToolCall`: a `spawn_agent` names the thread in
 *   `receiver_thread_ids`, its nickname in `receiver_agents`; a `wait`
 *   carries each agent's state and final message in `agents_states`.
 */
function observeCodexSubagentItem(
  item: AnyRecord,
  timestamp: string,
  messages: AnyRecord[],
  subagentsByCallId: Map<string, CodexSubagentRecord>,
  subagentsByPath: Map<string, CodexSubagentRecord>,
): void {
  const findByThread = (threadId: string | undefined) => (threadId
    ? [...subagentsByCallId.values()].find((record) => record.agentThreadId === threadId)
    : undefined);

  if (item.type === 'SubAgentActivity') {
    const kind = readNonEmptyString(item.kind);
    const agentThreadId = readNonEmptyString(item.agent_thread_id);
    const agentPath = readNonEmptyString(item.agent_path);
    if (kind === 'started') {
      const callId = readNonEmptyString(item.id);
      if (!callId) {
        return;
      }
      let record = subagentsByCallId.get(callId);
      if (!record) {
        const taskMessage: AnyRecord = {
          uuid: callId,
          type: 'tool_use',
          timestamp,
          toolName: 'Task',
          toolInput: JSON.stringify({ description: humanizeCodexToolName(agentPath?.split('/').filter(Boolean).pop() || 'agent') }),
          toolCallId: callId,
        };
        messages.push(taskMessage);
        record = { toolCallId: callId, message: taskMessage, isComplete: false };
        subagentsByCallId.set(callId, record);
      }
      record.agentThreadId = agentThreadId ?? record.agentThreadId;
      record.model = readNonEmptyString(item.model) ?? record.model;
      if (agentPath) {
        record.agentPath = agentPath;
        subagentsByPath.set(agentPath, record);
      }
      return;
    }
    const record = findByThread(agentThreadId);
    if (record && (kind === 'completed' || kind === 'interrupted')) {
      record.reported = { status: kind === 'completed' ? 'completed' : 'stopped', result: record.reported?.result };
    }
    return;
  }

  const tool = readNonEmptyString(item.tool);
  const receivers = Array.isArray(item.receiver_thread_ids)
    ? item.receiver_thread_ids.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (tool === 'spawn_agent' || tool === 'spawnAgent') {
    const record = subagentsByCallId.get(readNonEmptyString(item.id) ?? '');
    if (record) {
      record.agentThreadId ??= receivers[0];
      record.model ??= readNonEmptyString(item.model);
      const receiver = Array.isArray(item.receiver_agents) ? readObjectRecord(item.receiver_agents[0]) : null;
      record.nickname ??= readNonEmptyString(receiver?.agent_nickname);
    }
    return;
  }

  for (const [threadId, rawState] of Object.entries(readObjectRecord(item.agents_states) ?? {})) {
    const record = findByThread(threadId);
    const state = readCodexCollabAgentState(rawState);
    if (record && state) {
      record.reported = { status: state.status, result: state.message ?? record.reported?.result };
    }
  }
}

function parseCodexSubagentMessage(payload: AnyRecord): {
  author: string;
  messageType: string;
  result: string;
} | null {
  const text = extractCodexTextContent(payload.content);
  const header = /Message Type:\s*([^\r\n]+)[\s\S]*?Sender:\s*([^\r\n]+)[\s\S]*?Payload:\s*\r?\n([\s\S]*)/i.exec(text);
  const author = readNonEmptyString(payload.author) || header?.[2]?.trim();
  if (!author) {
    return null;
  }

  return {
    author,
    messageType: header?.[1]?.trim().toUpperCase() || 'MESSAGE',
    result: header?.[3]?.trim() || '',
  };
}

/**
 * Codex names a spawned agent's rollout file `rollout-<timestamp>-<threadId>`
 * and writes it next to the parent's. Look there first, then widen to the
 * enclosing day/month directories so a run that crosses midnight still
 * resolves, and give up rather than walking the whole archive.
 */
async function findCodexSubagentRollout(
  parentFilePath: string,
  agentThreadId: string,
): Promise<string | null> {
  const suffix = `-${agentThreadId}.jsonl`;
  let directory = path.dirname(parentFilePath);

  for (let level = 0; level <= SUBAGENT_LOOKUP_PARENT_LEVELS; level += 1) {
    const match = await findFileWithSuffix(directory, suffix, level === 0 ? 0 : level);
    if (match) {
      return match;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }

  return null;
}

/** Depth-limited search for a file whose name ends with `suffix`. */
async function findFileWithSuffix(directory: string, suffix: string, depth: number): Promise<string | null> {
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }

  const subdirectories: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      subdirectories.push(path.join(directory, entry.name));
      continue;
    }
    if (entry.name.endsWith(suffix)) {
      return path.join(directory, entry.name);
    }
  }

  if (depth <= 0) {
    return null;
  }

  for (const subdirectory of subdirectories) {
    const match = await findFileWithSuffix(subdirectory, suffix, depth - 1);
    if (match) {
      return match;
    }
  }

  return null;
}

type CodexSubagentTranscript = {
  activity: SubagentActivity[];
  nickname?: string;
  agentPath?: string;
  model?: string;
  /**
   * How the agent's last own turn ended: `task_complete` (its
   * `last_agent_message`, or `error` for a failed run) or `turn_aborted`.
   * Absent while it runs, or when its run was cut off without a record.
   */
  outcome?: { status: 'completed' | 'failed' | 'stopped'; result?: string };
  /** When that outcome was recorded, for the result row's place in the transcript. */
  outcomeTimestamp?: string;
};

/**
 * Flattens a spawned agent's own rollout into the shared activity timeline.
 *
 * The subagent's transcript is the same format as the parent's, so its shell
 * and patch calls go through the same translation and end up rendered by the
 * same components as the main thread's.
 */
async function readCodexSubagentTranscript(filePath: string): Promise<CodexSubagentTranscript> {
  const activity: SubagentActivity[] = [];
  const transcript: CodexSubagentTranscript = { activity };
  const pendingResults = new Map<string, SubagentActivity>();
  const scripts = createCodexScriptTracker();
  /** What was guessed from the text of the agent's scripts, dropped for those with records. */
  const guessedRows = new Map<SubagentActivity, string>();

  let fileStream;
  try {
    fileStream = fsSync.createReadStream(filePath);
  } catch {
    return transcript;
  }

  /**
   * A forked agent's rollout opens with a copy of its parent's conversation
   * (the parent's prompt and its own `spawn_agent` call among it); its own
   * work starts at the row `subagent_history_start_ordinal` names. Older
   * rollouts carry no ordinals and no copy.
   */
  let ownHistoryStart = 0;
  let sawOwnMeta = false;

  // The file can go away, or stop being readable, after it was found. That
  // is reported by the stream while it is read, not when it is opened. The
  // agent's panel then shows what was read so far; thrown from here, the
  // error would empty the history of the whole parent session.
  try {
    for await (const line of readNewlineDelimitedLines(fileStream)) {
      if (!line.trim()) {
        continue;
      }

      let entry: AnyRecord;
      try {
        entry = JSON.parse(line) as AnyRecord;
      } catch {
        continue;
      }

      const payload = readObjectRecord(entry.payload);
      if (!payload) {
        continue;
      }

      if (entry.type === 'session_meta') {
        // The agent's own meta comes first; a copy of its parent's follows it
        // inside the inherited part, and is not the agent's identity.
        if (sawOwnMeta && typeof entry.ordinal === 'number' && entry.ordinal < ownHistoryStart) {
          continue;
        }
        sawOwnMeta = true;
        // A resumed rollout writes a second, sparser session_meta; assigning
        // unconditionally would erase the identity the first one carried.
        transcript.nickname = readNonEmptyString(payload.agent_nickname) ?? transcript.nickname;
        transcript.agentPath = readNonEmptyString(payload.agent_path) ?? transcript.agentPath;
        if (typeof payload.subagent_history_start_ordinal === 'number') {
          ownHistoryStart = payload.subagent_history_start_ordinal;
        }
        continue;
      }

      if (typeof entry.ordinal === 'number' && entry.ordinal < ownHistoryStart) {
        continue;
      }

      if (entry.type === 'event_msg') {
        if (payload.type === 'task_started') {
          delete transcript.outcome;
        } else if (payload.type === 'task_complete') {
          const error = readNonEmptyString(readObjectRecord(payload.error)?.message);
          transcript.outcome = error
            ? { status: 'failed', result: error }
            : { status: 'completed', result: readNonEmptyString(payload.last_agent_message) };
          transcript.outcomeTimestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
        } else if (payload.type === 'turn_aborted') {
          transcript.outcome = { status: 'stopped' };
          transcript.outcomeTimestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
        } else if (payload.type === 'item_completed') {
          const item = readObjectRecord(payload.item);
          const work = item ? readCodexScriptWork(item) : [];
          if (item && work.length > 0 && scripts.claim(payload, item)) {
            for (const { output, isError, ...tool } of work) {
              activity.push({
                kind: 'tool',
                ...tool,
                toolResult: { content: output, isError },
                timestamp: readItemStart(payload, String(entry.timestamp ?? '')),
              });
            }
          }
        }
        continue;
      }

      if (entry.type === 'turn_context') {
        transcript.model = readNonEmptyString(payload.model) ?? transcript.model;
        continue;
      }

      if (entry.type !== 'response_item') {
        continue;
      }

      const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;

      if (payload.type === 'message' && payload.role === 'assistant') {
        const content = extractCodexTextContent(payload.content).trim();
        if (content) {
          activity.push({ kind: 'text', content, timestamp });
        }
        continue;
      }

      if (payload.type === 'reasoning') {
        const summary = Array.isArray(payload.summary)
          ? payload.summary.map((item: AnyRecord) => item?.text).filter(Boolean).join('\n')
          : '';
        if (summary.trim()) {
          activity.push({ kind: 'thinking', content: summary, timestamp });
        }
        continue;
      }

      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const callId = readNonEmptyString(payload.call_id) ?? generateMessageId('codex-subagent-call');
        const isScript = payload.name === 'exec';
        if (isScript) {
          scripts.observeCall(callId, timestamp);
        }
        for (const child of translateCodexToolCall(payload, callId)) {
          const record: SubagentActivity = { ...child, timestamp };
          activity.push(record);
          pendingResults.set(callId, record);
          if (isScript && child.toolName !== 'WebSearch') {
            guessedRows.set(record, callId);
          }
        }
        continue;
      }

      if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const callId = readNonEmptyString(payload.call_id);
        const target = callId ? pendingResults.get(callId) : undefined;
        if (!target) {
          continue;
        }
        const cleaned = cleanCodexShellOutput(extractCodexToolOutput(payload.output));
        target.toolResult = {
          content: cleaned.output,
          isError: cleaned.exitCode !== undefined && cleaned.exitCode !== 0,
        };
      }
    }
  } catch (error) {
    console.warn(`Error reading Codex subagent rollout ${filePath}:`, error instanceof Error ? error.message : String(error));
  }

  transcript.activity = activity.filter((row) => !scripts.isRecorded(guessedRows.get(row) ?? ''));
  return transcript;
}

/**
 * Translates one persisted Codex tool call into the canonical tool rows the
 * transcript renders. Most calls produce exactly one row; a patch produces one
 * per file it touched.
 *
 * Shared by the main thread and by subagent transcripts so a subagent's shell
 * command looks identical to the parent's.
 */
function translateCodexToolCall(payload: AnyRecord, callId: string): SubagentActivity[] {
  const name = readNonEmptyString(payload.name) ?? 'tool';
  const rawInput = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;

  if (name === 'exec') {
    const operations = parseCodexExecScript(rawInput);
    const rows: SubagentActivity[] = [];
    for (const operation of operations) {
      if (operation.kind === 'shell') {
        rows.push({
          kind: 'tool',
          toolId: callId,
          toolName: 'Bash',
          toolInput: { command: operation.command, description: operation.justification },
        });
      } else if (operation.kind === 'patch') {
        for (const change of parseCodexPatch(operation.patch)) {
          rows.push({
            kind: 'tool',
            toolId: callId,
            toolName: change.changeType === 'add' ? 'Write' : 'Edit',
            toolInput: {
              file_path: change.filePath,
              old_string: change.oldText,
              new_string: change.newText,
            },
          });
        }
      } else if (operation.kind === 'search') {
        rows.push({
          kind: 'tool',
          toolId: callId,
          toolName: 'WebSearch',
          toolInput: { query: operation.queries.join(' | ') },
        });
      }
    }
    if (rows.length > 0) {
      return rows;
    }
  }

  if (name === 'shell_command' || name === 'exec_command') {
    let command = '';
    try {
      const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
      command = String(args.command ?? args.cmd ?? '');
    } catch {
      command = String(rawInput ?? '');
    }
    return [{ kind: 'tool', toolId: callId, toolName: 'Bash', toolInput: { command } }];
  }

  if (name === 'apply_patch') {
    return parseCodexPatch(String(rawInput ?? '')).map((change) => ({
      kind: 'tool' as const,
      toolId: callId,
      toolName: change.changeType === 'add' ? 'Write' : 'Edit',
      toolInput: {
        file_path: change.filePath,
        old_string: change.oldText,
        new_string: change.newText,
      },
    }));
  }

  if (name === 'update_plan') {
    return [{ kind: 'tool', toolId: callId, toolName: 'TodoWrite', toolInput: readCodexPlanInput(rawInput) }];
  }

  return [{ kind: 'tool', toolId: callId, toolName: humanizeCodexToolName(name), toolInput: rawInput }];
}

/**
 * Converts Codex's `update_plan` steps into the todo shape Claude's
 * `TodoWrite` already uses, so one renderer covers both providers.
 */
function readCodexPlanInput(rawArguments: unknown): AnyRecord {
  try {
    const parsed = JSON.parse(String(rawArguments || '{}')) as AnyRecord;
    const steps = Array.isArray(parsed.plan) ? parsed.plan : [];
    return {
      todos: steps.map((step: AnyRecord) => ({
        content: typeof step?.step === 'string' ? step.step : String(step?.content ?? ''),
        status: typeof step?.status === 'string' ? step.status : 'pending',
      })),
    };
  } catch {
    return { todos: [] };
  }
}

function humanizeCodexToolName(toolName: string): string {
  return toolName
    .replace(/__/g, ' ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

const CODEX_COLLABORATION_CONTROL_TOOLS = new Set([
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'wait_agent',
]);

// ─── Transcript reader ──────────────────────────────────────────────────────

/**
 * Reads one Codex rollout file and produces the compact per-message records
 * `normalizeHistoryEntry` turns into `NormalizedMessage`s.
 */
async function getCodexSessionMessages(sessionId: string, transcriptPath?: string): Promise<CodexHistoryResult> {
  // An earlier part of a session whose context was cleared names its own
  // rollout file, which the session row no longer points at.
  const sessionFilePath = transcriptPath ?? sessionsDb.getSessionById(sessionId)?.jsonl_path;

  if (!sessionFilePath) {
    console.warn(`Codex session file not found for session ${sessionId}`);
    return { messages: [], total: 0, hasMore: false };
  }

  const messages: AnyRecord[] = [];
  let tokenUsage: AnyRecord | null = null;

  /** Call ids whose orchestration wrapper must never reach the transcript. */
  const ignoredToolCallIds = new Set<string>();
  /** Exec calls that own a shell row, so their output can be routed back. */
  const shellCallMessages = new Map<string, AnyRecord>();
  /**
   * File rows produced by each patch call, so the authoritative
   * `patch_apply_end` diffs can replace what was reconstructed from the call
   * input, and so every row gets exactly one result.
   */
  const patchGroups = new Map<string, {
    callId: string;
    rows: AnyRecord[];
    timestamp: string;
    success?: boolean;
    failure?: string;
  }>();
  /** Patch call awaiting its out-of-band `patch_apply_end` report. */
  let pendingPatchCallId: string | null = null;
  const execCallByCellId = new Map<string, string>();
  const waitCallToExecCall = new Map<string, string>();
  const pendingExecOutput = new Map<string, string>();
  const completedExecCalls = new Set<string>();
  const scripts = createCodexScriptTracker();
  /**
   * The rows guessed from each exec script's text. They stand until Codex's
   * own records of what the script ran take their place: older rollouts have
   * none, and a command still running is not recorded yet.
   */
  const guessedScripts = new Map<string, GuessedCodexScript>();
  /** Newest still-running exec call, for `write_stdin` polls that carry no cell id. */
  let runningExecCallId: string | null = null;

  const subagentsByCallId = new Map<string, CodexSubagentRecord>();
  const subagentsByPath = new Map<string, CodexSubagentRecord>();
  /** This rollout's own thread, from its first session_meta, to ask whether its app-server is up. */
  let parentThreadId: string | undefined;
  const turns = createCodexTurnTracker();
  /** Each turn's plan card (`<turnId>-plan`), which every `update_plan` of the turn updates. */
  const turnPlanRows = new Map<string, AnyRecord>();
  /** `update_plan` call ids whose output belongs to their turn's plan card. */
  const planCallToRow = new Map<string, string>();
  /** Turns whose prompt already carries the anchor, so only the first does. */
  const anchoredTurnIds = new Set<string>();

  /** Emits a tool_result row unless the call already produced one. */
  const pushToolResult = (callId: string, timestamp: string, output: string, isError: boolean) => {
    if (completedExecCalls.has(callId)) {
      return;
    }
    completedExecCalls.add(callId);
    messages.push({ type: 'tool_result', timestamp, toolCallId: callId, output, isError });
  };

  /** Whether a script's output says the script itself broke, which is kept for its row. */
  const noteScriptFailure = (callId: string, timestamp: string, rawOutput: string, error: string): boolean => {
    const script = guessedScripts.get(callId);
    if (!script || !/^Script failed/i.test(rawOutput)) {
      return false;
    }
    script.failure = { timestamp, error };
    return true;
  };

  for await (const line of readCodexRolloutLines(sessionFilePath)) {
    if (!line.trim()) {
      continue;
    }

    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      continue;
    }

    const payload = readObjectRecord(entry.payload);
    if (!payload) {
      continue;
    }
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString();
    // Before the type-specific branches: a turn is opened and closed by rows
    // that produce no transcript entry of their own, and each of those
    // branches ends in a `continue`.
    turns.observe(entry.type, payload);
    if (entry.type === 'session_meta') {
      parentThreadId ??= readNonEmptyString(payload.id);
    }

    // ── event_msg ──────────────────────────────────────────────────────────
    if (entry.type === 'event_msg') {
      if (payload.type === 'token_count' && payload.info) {
        // The newest snapshot wins: its `last_token_usage` is what the context
        // holds now, compactions included (the running total never drops).
        tokenUsage = buildCodexContextUsage(payload.info) ?? tokenUsage;
        continue;
      }

      if (payload.type === 'sub_agent_activity' && payload.kind === 'started') {
        const eventId = readNonEmptyString(payload.event_id);
        const agentPath = readNonEmptyString(payload.agent_path);
        const agentThreadId = readNonEmptyString(payload.agent_thread_id);
        const subagent = eventId ? subagentsByCallId.get(eventId) : undefined;
        if (subagent) {
          subagent.agentThreadId = agentThreadId ?? subagent.agentThreadId;
          if (agentPath) {
            subagent.agentPath = agentPath;
            subagentsByPath.set(agentPath, subagent);
          }
        }
        continue;
      }

      // Codex reports patch results out of band. They carry the real unified
      // diffs, so they replace whatever was reconstructed from the call input.
      // Codex reports the applied patch out of band, and it is the only place
      // the real unified diffs appear. It always arrives before the call's own
      // output, so the rows reconstructed from the call input are rewritten
      // here rather than duplicated.
      if (payload.type === 'patch_apply_end') {
        const callId = readNonEmptyString(payload.call_id);
        if (!callId) {
          continue;
        }
        const changes = readPatchApplyChanges(payload.changes);
        // A patch applied from inside an `exec` script is reported under a
        // synthetic id that does not match the script's call id, so fall back
        // to the patch call that is still in flight.
        const group = patchGroups.get(callId)
          ?? (pendingPatchCallId ? patchGroups.get(pendingPatchCallId) : undefined);
        if (group) {
          rewritePatchRows(group.rows, changes, group.callId, messages);
          group.success = payload.success !== false;
          group.failure = String(payload.stderr || payload.stdout || '');
          pendingPatchCallId = null;
        } else if (changes.length > 0) {
          // A resumed thread can replay the result of a patch whose call is
          // not in this file; the rows still belong in the transcript.
          const rows = changes.map((change, index) =>
            fileChangeToToolMessage(change, timestamp, `${callId}#${index}`));
          rows.forEach((row) => messages.push(row));
          patchGroups.set(callId, {
            callId,
            rows,
            timestamp,
            success: payload.success !== false,
            failure: String(payload.stderr || payload.stdout || ''),
          });
        }
        continue;
      }

      if (payload.type === 'turn_aborted') {
        messages.push({
          type: 'status_note',
          timestamp,
          content: payload.reason === 'interrupted' ? 'Turn interrupted' : `Turn aborted (${String(payload.reason ?? 'unknown')})`,
        });
        continue;
      }

      if (payload.type === 'context_compacted') {
        messages.push({ type: 'status_note', timestamp, content: 'Context compacted' });
        continue;
      }

      // Paginated rollouts carry user prompts as `item_completed` /
      // `UserMessage`; wire `response_item` user rows are internal, not prompts.
      if (payload.type === 'item_completed') {
        const item = readObjectRecord(payload.item);
        if (item?.type === 'SubAgentActivity' || item?.type === 'CollabAgentToolCall') {
          if (item.type === 'CollabAgentToolCall' || item.kind === 'started') {
            // Its own card shows what the script did.
            scripts.claim(payload, item);
          }
          observeCodexSubagentItem(item, timestamp, messages, subagentsByCallId, subagentsByPath);
          continue;
        }
        const work = item ? readCodexScriptWork(item) : [];
        if (item && work.length > 0) {
          if (scripts.claim(payload, item)) {
            for (const row of work) {
              messages.push({
                type: 'tool_use',
                timestamp: readItemStart(payload, timestamp),
                toolName: row.toolName,
                toolInput: JSON.stringify(row.toolInput),
                toolCallId: row.toolId,
              });
              pushToolResult(row.toolId, timestamp, row.output, row.isError);
            }
          }
          continue;
        }
        if (item?.type === 'UserMessage') {
          const content = extractCodexTextContent(item.content);
          const images = extractCodexTypedUserImages(item.content);
          if (content.trim() || images?.length) {
            // Only the first prompt of a turn is anchored, matching the legacy
            // `user_message` branch below: a turn can hold several prompts and
            // the edit cut is per turn.
            const turnId = readNonEmptyString(payload.turn_id)
              ?? turns.getCurrentTurnId();
            const isFirstPromptOfTurn = Boolean(turnId) && !anchoredTurnIds.has(turnId as string);
            if (isFirstPromptOfTurn) {
              anchoredTurnIds.add(turnId as string);
            }
            const row: AnyRecord = {
              type: 'user',
              timestamp,
              message: { role: 'user', content },
              ...(images ? { images } : {}),
              ...(isFirstPromptOfTurn ? { turnId } : {}),
            };
            messages.push(row);
          }
        }
        continue;
      }

      if (isVisibleCodexUserMessage(payload)) {
        // Only the first prompt of a turn is anchored. A turn can hold more
        // than one — a follow-up queued while the turn was running is written
        // into it — and the cut is per turn, so anchoring the second would
        // quietly take the first with it when the user edited only the second.
        const turnId = turns.getCurrentTurnId();
        const isFirstPromptOfTurn = Boolean(turnId) && !anchoredTurnIds.has(turnId as string);
        if (isFirstPromptOfTurn) {
          anchoredTurnIds.add(turnId as string);
        }
        messages.push({
          type: 'user',
          timestamp,
          message: { role: 'user', content: payload.message },
          images: extractCodexUserImages(payload),
          ...(isFirstPromptOfTurn ? { turnId } : {}),
        });
      }
      continue;
    }

    if (entry.type !== 'response_item') {
      continue;
    }

    // ── response_item ──────────────────────────────────────────────────────
    if (payload.type === 'message' && payload.role === 'assistant') {
      const cited = readCodexMemoryCitations(extractCodexTextContent(payload.content));
      const textContent = cited.text;
      if (!textContent.trim()) {
        continue;
      }

      const proposedPlan = readCodexProposedPlan(textContent);
      if (proposedPlan) {
        const planCallId = readNonEmptyString(payload.id) ?? generateMessageId('codex-plan');
        messages.push({
          type: 'tool_use',
          timestamp,
          toolName: 'ExitPlanMode',
          toolInput: JSON.stringify({ plan: proposedPlan }),
          toolCallId: planCallId,
          memoryCitations: cited.memoryCitations,
        });
        messages.push({ type: 'tool_result', timestamp, toolCallId: planCallId, output: '' });
        continue;
      }

      messages.push({
        type: 'assistant',
        timestamp,
        message: { role: 'assistant', content: textContent },
        memoryCitations: cited.memoryCitations,
      });
      continue;
    }

    if (payload.type === 'reasoning') {
      const summaryText = Array.isArray(payload.summary)
        ? payload.summary.map((item: AnyRecord) => item?.text).filter(Boolean).join('\n')
        : '';
      if (summaryText.trim()) {
        messages.push({
          type: 'thinking',
          timestamp,
          message: { role: 'assistant', content: summaryText },
        });
      }
      continue;
    }

    if (payload.type === 'web_search_call') {
      const action = readObjectRecord(payload.action);
      const query = readNonEmptyString(action?.query as string | undefined);
      if (query) {
        const callId = readNonEmptyString(payload.id) ?? generateMessageId('codex-search');
        messages.push({
          type: 'tool_use',
          timestamp,
          toolName: 'WebSearch',
          toolInput: JSON.stringify({ query }),
          toolCallId: callId,
        });
      }
      continue;
    }

    if (payload.type === 'agent_message') {
      const agentMessage = parseCodexSubagentMessage(payload);
      if (!agentMessage || agentMessage.messageType !== 'FINAL_ANSWER' || !agentMessage.result) {
        continue;
      }

      let subagent = subagentsByPath.get(agentMessage.author);
      if (!subagent) {
        // A resumed thread can replay an answer whose spawn call is not in this
        // file. Synthesize the container so the answer still has a home.
        const fallbackCallId = readNonEmptyString(payload.id) ?? generateMessageId('codex-subagent');
        const taskName = agentMessage.author.split('/').filter(Boolean).pop() || 'agent';
        const taskMessage: AnyRecord = {
          uuid: fallbackCallId,
          type: 'tool_use',
          timestamp,
          toolName: 'Task',
          toolInput: JSON.stringify({ description: humanizeCodexToolName(taskName) }),
          toolCallId: fallbackCallId,
        };
        messages.push(taskMessage);
        subagent = { toolCallId: fallbackCallId, message: taskMessage, agentPath: agentMessage.author, isComplete: false };
        subagentsByCallId.set(fallbackCallId, subagent);
        subagentsByPath.set(agentMessage.author, subagent);
      }

      if (!subagent.isComplete) {
        messages.push({
          type: 'tool_result',
          timestamp,
          toolCallId: subagent.toolCallId,
          output: agentMessage.result,
        });
        subagent.isComplete = true;
      }
      continue;
    }

    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const callId = readNonEmptyString(payload.call_id) ?? generateMessageId('codex-call');
      const name = readNonEmptyString(payload.name) ?? 'tool';
      const rawInput = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;

      if (name === 'spawn_agent') {
        let taskName = 'agent';
        let prompt: string | undefined;
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          taskName = readNonEmptyString(args.task_name) || taskName;
          // `message` is an encrypted transport blob on collaboration spawns —
          // only surface it when it is readable prompt text.
          const message = readNonEmptyString(args.message);
          prompt = message && !/^gAAAAA/.test(message) ? message : undefined;
        } catch {
          // The activity event still supplies the canonical agent path.
        }

        const taskMessage: AnyRecord = {
          uuid: callId,
          type: 'tool_use',
          timestamp,
          toolName: 'Task',
          // No `subagent_type`: Codex has no agent presets, and naming the
          // provider there would render as "Codex / Codex" in the transcript.
          toolInput: JSON.stringify({
            description: humanizeCodexToolName(taskName),
            ...(prompt ? { prompt } : {}),
          }),
          toolCallId: callId,
        };
        messages.push(taskMessage);
        subagentsByCallId.set(callId, { toolCallId: callId, message: taskMessage, isComplete: false });
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'wait') {
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          const execCallId = execCallByCellId.get(String(args.cell_id || ''));
          if (execCallId) {
            waitCallToExecCall.set(callId, execCallId);
          }
        } catch {
          // Suppress the orchestration wait even when its payload is malformed.
        }
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (CODEX_COLLABORATION_CONTROL_TOOLS.has(name)) {
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'update_plan') {
        const planInput = JSON.stringify(readCodexPlanInput(rawInput));
        // Live, the app-server reports the plan per turn (`turn/plan/updated`
        // names no call), and the chat shows one card per turn, updated in
        // place, under `<turnId>-plan`. Read back the same way: the turn's
        // first update holds the card, later ones update it, and their
        // results go to it, so the end-of-turn re-read retires the live card.
        const turnId = turns.getCurrentTurnId();
        const planRowId = turnId ? `${turnId}-plan` : callId;
        const turnPlanRow = turnId ? turnPlanRows.get(planRowId) : undefined;
        if (turnPlanRow) {
          turnPlanRow.toolInput = planInput;
        } else {
          const planRow = {
            type: 'tool_use',
            timestamp,
            toolName: 'TodoWrite',
            toolInput: planInput,
            toolCallId: planRowId,
          };
          messages.push(planRow);
          if (turnId) {
            turnPlanRows.set(planRowId, planRow);
          }
        }
        if (planRowId !== callId) {
          planCallToRow.set(callId, planRowId);
        }
        continue;
      }

      if (name === 'exec') {
        scripts.observeCall(callId, timestamp);
        const guessedRows: AnyRecord[] = [];
        guessedScripts.set(callId, { input: rawInput, rows: guessedRows });
        const operations = parseCodexExecScript(rawInput);
        const shellCommands = operations.filter((operation) => operation.kind === 'shell');
        const stdinWrites = operations.filter((operation) => operation.kind === 'stdin');
        const patches = operations.filter((operation) => operation.kind === 'patch');
        const searches = operations.filter((operation) => operation.kind === 'search');
        const plans = operations.filter((operation) => operation.kind === 'plan');

        // A bare stdin poll continues whatever command is still running; it is
        // a continuation, not an action of its own.
        if (operations.length > 0 && shellCommands.length === 0 && stdinWrites.length > 0) {
          ignoredToolCallIds.add(callId);
          if (runningExecCallId) {
            waitCallToExecCall.set(callId, runningExecCallId);
          }
          continue;
        }

        if (operations.length === 0) {
          // An unrecognized wrapper is shown as-is rather than mislabelled as a
          // shell command, so a new Codex tool degrades to a readable code
          // block instead of a wrong one.
          const fallbackMessage: AnyRecord = {
            type: 'tool_use',
            timestamp,
            toolName: 'exec',
            toolInput: rawInput,
            toolCallId: callId,
          };
          messages.push(fallbackMessage);
          guessedRows.push(fallbackMessage);
          continue;
        }

        // The call has exactly one output, so whichever row represents the work
        // it did keeps the call id and receives that output. Extra rows get
        // suffixed ids and are resolved by their own bookkeeping.
        let outputOwnerAssigned = false;
        const nextRowId = () => {
          if (!outputOwnerAssigned) {
            outputOwnerAssigned = true;
            return callId;
          }
          return `${callId}~${messages.length}`;
        };

        if (shellCommands.length > 0) {
          const shellMessage: AnyRecord = {
            type: 'tool_use',
            timestamp,
            toolName: 'Bash',
            toolInput: JSON.stringify({
              command: shellCommands.map((operation) => operation.command).join('\n'),
              description: shellCommands.find((operation) => operation.justification)?.justification,
            }),
            toolCallId: nextRowId(),
          };
          messages.push(shellMessage);
          guessedRows.push(shellMessage);
          shellCallMessages.set(callId, shellMessage);
        }

        for (const search of searches) {
          messages.push({
            type: 'tool_use',
            timestamp,
            toolName: 'WebSearch',
            toolInput: JSON.stringify({ query: search.queries.join(' | ') }),
            toolCallId: nextRowId(),
          });
        }

        for (const plan of plans) {
          // Inside a turn, the plan joins the turn's one plan card, as the
          // live `turn/plan/updated` shows it (see `update_plan` below).
          const turnId = turns.getCurrentTurnId();
          if (turnId) {
            const planRowId = `${turnId}-plan`;
            const planInput = JSON.stringify({ todos: plan.todos });
            const turnPlanRow = turnPlanRows.get(planRowId);
            if (turnPlanRow) {
              turnPlanRow.toolInput = planInput;
            } else {
              const planRow = { type: 'tool_use', timestamp, toolName: 'TodoWrite', toolInput: planInput, toolCallId: planRowId };
              messages.push(planRow);
              turnPlanRows.set(planRowId, planRow);
              pushToolResult(planRowId, timestamp, '', false);
            }
            continue;
          }
          // The script's own result covers whatever else it did, so the plan
          // row is closed here — without one it would read as still running.
          const planCallId = nextRowId();
          messages.push({
            type: 'tool_use',
            timestamp,
            toolName: 'TodoWrite',
            toolInput: JSON.stringify({ todos: plan.todos }),
            toolCallId: planCallId,
          });
          messages.push({ type: 'tool_result', timestamp, toolCallId: planCallId, output: '' });
        }

        if (patches.length > 0) {
          const changes = patches.flatMap((patch) => parseCodexPatch(patch.patch));
          const rows = changes.map((change, index) =>
            fileChangeToToolMessage(change, timestamp, index === 0 ? nextRowId() : `${callId}#${index}`));
          rows.forEach((row) => messages.push(row));
          guessedRows.push(...rows);
          patchGroups.set(callId, { callId, rows, timestamp });
          pendingPatchCallId = callId;
        }

        if (!outputOwnerAssigned) {
          // Every recognized operation produced no row (an empty patch, say).
          // Nothing owns the output, so drop it rather than leaving it loose.
          ignoredToolCallIds.add(callId);
        }
        continue;
      }

      if (name === 'apply_patch') {
        const rows = parseCodexPatch(String(rawInput ?? ''))
          .map((change, index) => fileChangeToToolMessage(change, timestamp, `${callId}#${index}`));
        rows.forEach((row) => messages.push(row));
        patchGroups.set(callId, { callId, rows, timestamp });
        pendingPatchCallId = callId;
        // The call's own output is a bare `{}`; the per-file rows carry the result.
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'shell_command' || name === 'exec_command') {
        let command = '';
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          command = String(args.command ?? args.cmd ?? '');
        } catch {
          command = String(rawInput ?? '');
        }
        const shellMessage: AnyRecord = {
          type: 'tool_use',
          timestamp,
          toolName: 'Bash',
          toolInput: JSON.stringify({ command }),
          toolCallId: callId,
        };
        messages.push(shellMessage);
        shellCallMessages.set(callId, shellMessage);
        continue;
      }

      messages.push({
        type: 'tool_use',
        timestamp,
        toolName: name,
        toolInput: rawInput,
        toolCallId: callId,
      });
      continue;
    }

    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const callId = readNonEmptyString(payload.call_id) ?? '';
      const rawOutput = extractCodexToolOutput(payload.output);

      // A wait / stdin poll delivers the tail of an earlier command's output.
      const continuedCallId = waitCallToExecCall.get(callId);
      if (continuedCallId) {
        const cleaned = readCodexStdinOutput(rawOutput) ?? cleanCodexShellOutput(rawOutput);
        const accumulated = `${pendingExecOutput.get(continuedCallId) || ''}${cleaned.output}`;
        pendingExecOutput.set(continuedCallId, accumulated);
        if (!cleaned.runningCellId) {
          if (runningExecCallId === continuedCallId) {
            runningExecCallId = null;
          }
          pushToolResult(
            continuedCallId,
            timestamp,
            accumulated,
            noteScriptFailure(continuedCallId, timestamp, rawOutput, cleaned.output)
              || (cleaned.exitCode !== undefined && cleaned.exitCode !== 0),
          );
        }
        continue;
      }

      const subagent = subagentsByCallId.get(callId);
      if (subagent) {
        try {
          const spawnOutput = JSON.parse(rawOutput) as AnyRecord;
          const taskPath = readNonEmptyString(spawnOutput.task_name);
          if (taskPath) {
            subagent.agentPath = taskPath;
            subagentsByPath.set(taskPath, subagent);
          }
          // Multi-agent v1 answers with the new thread and its nickname
          // (`{"agent_id": …, "nickname": …}`, recorded from Codex 0.177.4).
          subagent.agentThreadId ??= readNonEmptyString(spawnOutput.agent_id);
          subagent.nickname ??= readNonEmptyString(spawnOutput.nickname);
        } catch {
          // The sub_agent_activity event normally supplies the path. A spawn
          // that never started an agent answers with its error as plain text.
          if (!subagent.agentThreadId && rawOutput.trim()) {
            subagent.reported = { status: 'failed', result: rawOutput.trim() };
          }
        }
        continue;
      }

      if (ignoredToolCallIds.has(callId)) {
        continue;
      }

      // The turn's plan card takes the first of its updates' results.
      const planRowId = planCallToRow.get(callId);
      if (planRowId) {
        pushToolResult(planRowId, timestamp, rawOutput, false);
        continue;
      }

      if (shellCallMessages.has(callId) || guessedScripts.has(callId)) {
        const cleaned = cleanCodexShellOutput(rawOutput);
        if (cleaned.runningCellId) {
          execCallByCellId.set(cleaned.runningCellId, callId);
          pendingExecOutput.set(callId, cleaned.output);
          runningExecCallId = callId;
          continue;
        }
        const accumulated = `${pendingExecOutput.get(callId) || ''}${cleaned.output}`;
        pushToolResult(
          callId,
          timestamp,
          accumulated,
          noteScriptFailure(callId, timestamp, rawOutput, cleaned.output)
            || (cleaned.exitCode !== undefined && cleaned.exitCode !== 0),
        );
        continue;
      }

      pushToolResult(callId, timestamp, rawOutput, false);
    }
  }

  // Every file row needs a result or the UI shows it as still running. The
  // patch outcome is known only after `patch_apply_end` (which may never
  // arrive), so results are emitted once the whole file has been read.
  for (const group of patchGroups.values()) {
    const failed = group.success === false;
    for (const row of group.rows) {
      messages.push({
        type: 'tool_result',
        timestamp: group.timestamp,
        toolCallId: row.toolCallId,
        output: failed ? (group.failure || 'Patch failed') : '',
        isError: failed,
      });
    }
  }

  dropGuessedScriptRows(messages, guessedScripts, scripts.isRecorded);

  await attachCodexSubagentTranscripts(
    sessionFilePath,
    subagentsByCallId,
    messages,
    Boolean(parentThreadId && isCodexThreadTurnLive(parentThreadId)),
  );

  // A rollback is recorded after the turns it retires, so a prompt can be
  // anchored and then retired later in the same file. Its rows still render —
  // they are what the conversation looked like — but the turn is gone from the
  // thread, so the anchor goes with it and the message loses its pencil.
  for (const message of messages) {
    if (typeof message.turnId === 'string' && turns.isRolledBack(message.turnId)) {
      delete message.turnId;
    }
  }

  messages.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
  return { messages, tokenUsage: tokenUsage ?? undefined };
}

/**
 * Loads each spawned agent's own rollout and hangs its timeline off the
 * `Task` row that started it, with how the agent's run ended.
 *
 * The outcome comes from, in order: an answer the parent was handed (already
 * the row's result), the agent's own last `task_complete` / `turn_aborted`,
 * then what the parent's rollout reported (`SubAgentActivity` `completed`, a
 * v1 `wait` state). Short of all of them the agent is `running` while its
 * parent's turn is (`parentTurnLive`) and `stopped` otherwise: its app-server
 * ended with that turn, so no outcome is coming.
 *
 * A result the parent was not handed is added as the row's result, so the
 * card shows the agent's answer (or its error) either way.
 */
async function attachCodexSubagentTranscripts(
  parentFilePath: string,
  subagentsByCallId: Map<string, CodexSubagentRecord>,
  messages: AnyRecord[],
  parentTurnLive: boolean,
): Promise<void> {
  for (const record of subagentsByCallId.values()) {
    let parsedInput: AnyRecord = {};
    try {
      parsedInput = JSON.parse(String(record.message.toolInput || '{}')) as AnyRecord;
    } catch {
      parsedInput = {};
    }

    const agentName = record.agentPath?.split('/').filter(Boolean).pop();
    // Codex has no agent-type concept the way Claude does, so `type` is left
    // unset rather than filled with the provider's own name; the panel falls
    // back to a neutral label.
    const subagent: SubagentInfo = {
      id: record.agentThreadId ?? record.toolCallId,
      description: readNonEmptyString(parsedInput.description as string | undefined) ?? agentName,
      status: 'running',
      ...(record.model ? { model: record.model } : {}),
    };

    let transcript: CodexSubagentTranscript | null = null;
    if (record.agentThreadId) {
      const rolloutPath = await findCodexSubagentRollout(parentFilePath, record.agentThreadId);
      if (rolloutPath) {
        transcript = await readCodexSubagentTranscript(rolloutPath);
        if (transcript.activity.length > 0) {
          record.message.subagentTools = transcript.activity
            .slice(0, MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
            .map(truncateSubagentActivity);
          subagent.activityCount = transcript.activity.length;
        }
        subagent.name = transcript.nickname ?? record.nickname ?? agentName;
        subagent.model = transcript.model ?? subagent.model;
      }
    }

    const outcome = transcript?.outcome ?? record.reported;
    subagent.status = outcome?.status
      ?? (record.isComplete ? 'completed' : parentTurnLive ? 'running' : 'stopped');
    const outcomeResult = outcome?.result ?? record.reported?.result;
    if (!record.isComplete && subagent.status !== 'running' && outcomeResult) {
      messages.push({
        type: 'tool_result',
        timestamp: transcript?.outcomeTimestamp ?? record.message.timestamp,
        toolCallId: record.toolCallId,
        output: outcomeResult,
        isError: subagent.status === 'failed',
      });
      record.isComplete = true;
    }
    if (!transcript && record.agentThreadId && subagent.status !== 'running') {
      // The agent ran, but its rollout could not be found, so the card
      // shows the task and result and says that is all there is.
      subagent.activityUnavailable = true;
    }

    subagent.name = subagent.name ?? record.nickname ?? agentName;
    record.message.subagent = subagent;
  }
}

/** The provider registry uses this reader for session history and message edits. */
export class CodexSessionsProvider implements IProviderSessions {
  /**
   * Resolves the last turn to keep when the turn `anchorId` names is replaced.
   *
   * `thread/fork`'s `lastTurnId` is inclusive of the turn it names, which is
   * the same thing this contract's `resumeThroughId` means, so the answer is
   * simply the turn before the edited one. Editing the first prompt leaves
   * nothing to keep, and `null` is how that is reported.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    if (!jsonlPath || !session?.provider_session_id) {
      return { found: false, resumeThroughId: null };
    }

    const liveTurnIds = await readCodexLiveTurnIds(jsonlPath);
    const anchorIndex = liveTurnIds.indexOf(anchorId);
    if (anchorIndex < 0) {
      return { found: false, resumeThroughId: null };
    }

    return {
      found: true,
      resumeThroughId: anchorIndex === 0 ? null : liveTurnIds[anchorIndex - 1],
    };
  }

  /**
   * Branches the conversation at `keepThroughId` and moves the session onto
   * the branch.
   *
   * Codex threads are append-only — the SDK resumes one at its tip and nothing
   * shortens it — so rewinding means copying the part being kept into a new
   * thread. The pre-edit thread stays on disk in full and is recorded as
   * superseded so the session indexer does not hand it back later.
   */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    const supersededThreadId = session?.provider_session_id;
    if (!session || !supersededThreadId) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'EDIT_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    // Nothing of the conversation survives an edit to its first prompt, and
    // there is no such thing as a fork of no turns, so the session is simply
    // detached and the next run opens a new thread.
    if (keepThroughId === null) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: supersededThreadId,
        provider: PROVIDER,
        sessionId,
        jsonlPath: session.jsonl_path ?? null,
      });
      sessionsDb.detachProviderSession(sessionId);
      return;
    }

    const fork = await codexAppServer.forkThread({
      threadId: supersededThreadId,
      lastTurnId: keepThroughId,
      cwd: session.project_path ?? '',
    });

    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: supersededThreadId,
      provider: PROVIDER,
      sessionId,
      jsonlPath: session.jsonl_path ?? null,
    });
    sessionsDb.repointSessionToProviderSession(sessionId, {
      providerSessionId: fork.threadId,
      jsonlPath: fork.path,
    });
  }

  /**
   * Normalizes a persisted Codex JSONL entry.
   *
   * Live app-server events are transformed by the Codex runtime before they
   * reach normalizeMessage(),
   * while history entries already use the compact message/tool shape produced
   * by getCodexSessionMessages().
   */
  private normalizeHistoryEntry(raw: AnyRecord, sessionId: string | null): NormalizedMessage[] {
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    if (raw.type === 'status_note' && typeof raw.content === 'string') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'task_notification',
        summary: raw.content,
        status: 'info',
      })];
    }

    if (raw.type === 'thinking' || raw.isReasoning) {
      const thinkingContent = typeof raw.message?.content === 'string' ? raw.message.content : '';
      if (!thinkingContent.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: thinkingContent,
      })];
    }

    if (raw.message?.role === 'user') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
            .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
            .filter(Boolean)
            .join('\n')
          : String(raw.message.content || '');
      const parsedFiles = parseFilesInputTag(content);
      const rawImages = Array.isArray(raw.images) && raw.images.length > 0 ? raw.images : undefined;
      const files = parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined;
      if (!parsedFiles.text.trim() && !rawImages && !files) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: parsedFiles.text,
        images: rawImages,
        files,
        // The enclosing turn, when the reader could name one. `baseId` is not
        // usable for this: Codex rows carry no id, so it is synthesized per
        // read and would address a different message every time.
        transcriptAnchorId: readNonEmptyString(raw.turnId),
      })];
    }

    if (raw.message?.role === 'assistant') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
            .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
            .filter(Boolean)
            .join('\n')
          : '';
      if (!content.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content,
        memoryCitations: raw.memoryCitations,
      })];
    }

    if (raw.type === 'tool_use' || raw.toolName) {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName || 'Unknown',
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
        subagentTools: raw.subagentTools,
        subagent: raw.subagent,
        memoryCitations: raw.memoryCitations,
      })];
    }

    if (raw.type === 'tool_result') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: Boolean(raw.isError),
      })];
    }

    return [];
  }

  /**
   * Normalizes either a Codex history entry or a live app-server event as the
   * Codex runtime transforms it (`transformCodexThreadItem`).
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    // Live items are told apart first: an agent message or reasoning item
    // carries a `message.role` too, and taken for a history entry its
    // reasoning read as an assistant reply and its plan and memory citations
    // were never parsed.
    if (raw.message?.role && raw.type !== 'item') {
      return this.normalizeHistoryEntry(raw, sessionId);
    }

    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    if (raw.type === 'item') {
      // Live items carry a stable item id, so an in-progress row and its later
      // completion collapse onto the same transcript entry instead of stacking.
      const itemId = readNonEmptyString(raw.itemId as string | undefined) ?? baseId;

      switch (raw.itemType) {
        case 'agent_message': {
          const cited = readCodexMemoryCitations(String(raw.message?.content || ''));
          const text = cited.text;
          const proposedPlan = readCodexProposedPlan(text);
          if (proposedPlan) {
            // Same unification as history: a proposed plan is a plan card, not
            // an assistant paragraph that happens to start with a tag.
            return [createNormalizedMessage({
              id: itemId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: 'ExitPlanMode',
              toolInput: { plan: proposedPlan },
              toolId: itemId,
              memoryCitations: cited.memoryCitations,
            })];
          }
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            memoryCitations: cited.memoryCitations,
          })];
        }
        case 'reasoning':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'thinking',
            content: raw.message?.content || '',
          })];
        case 'command_execution': {
          const toolUse = createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'Bash',
            toolInput: { command: raw.command },
            toolId: itemId,
            status: raw.status,
          });
          const partialOutput = typeof raw.output === 'string' ? raw.output : '';
          if (raw.status === 'in_progress' && !partialOutput) {
            return [toolUse];
          }
          // The SDK reports a command's output on the item itself; the UI reads
          // tool output from a paired result, so one is emitted here. Emitting
          // it while the command is still running is what lets its output
          // stream into the row instead of appearing only at the end.
          return [toolUse, createNormalizedMessage({
            id: `${itemId}_result`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: itemId,
            content: partialOutput,
            isError: raw.status === 'failed' || (typeof raw.exitCode === 'number' && raw.exitCode !== 0),
          })];
        }
        case 'file_change': {
          // One row per file so each change gets the same diff view as an Edit.
          // The app-server sends each file's diff with the change (an added
          // file's whole content, a deleted file's old content, or a unified
          // diff for an update), so the live row shows what history shows.
          const changes = Array.isArray(raw.changes) ? raw.changes : [];
          return changes.map((change: AnyRecord, index: number) => {
            const diff = typeof change?.diff === 'string' ? change.diff : '';
            const texts = change?.kind === 'add'
              ? { oldText: '', newText: diff }
              : change?.kind === 'delete'
                ? { oldText: diff, newText: '' }
                : unifiedDiffToTexts(diff);
            // `#index`, as the history reader numbers the same call's files,
            // so the transcript re-read at the turn's end retires these rows.
            return createNormalizedMessage({
              id: `${itemId}#${index}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: change?.kind === 'add' ? 'Write' : 'Edit',
              toolInput: {
                file_path: change?.path,
                old_string: texts.oldText,
                new_string: texts.newText,
                ...(change?.kind === 'delete' ? { deleted: true } : {}),
              },
              toolId: `${itemId}#${index}`,
              status: raw.status,
            });
          });
        }
        case 'mcp_tool_call': {
          const toolName = raw.server ? `mcp__${String(raw.server)}__${String(raw.tool ?? 'tool')}` : String(raw.tool || 'MCP');
          const toolUse = createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName,
            toolInput: raw.arguments,
            toolId: itemId,
            status: raw.status,
          });
          if (raw.status === 'in_progress') {
            return [toolUse];
          }
          return [toolUse, createNormalizedMessage({
            id: `${itemId}_result`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: itemId,
            content: raw.error
              ? String((raw.error as AnyRecord)?.message ?? raw.error)
              : JSON.stringify(raw.result ?? ''),
            isError: Boolean(raw.error) || raw.status === 'failed',
          })];
        }
        case 'sleep': {
          const toolUse = createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'sleep',
            toolInput: { duration_ms: raw.durationMs },
            toolId: itemId,
            status: raw.status,
          });
          return raw.status === 'in_progress' ? [toolUse] : [toolUse, createNormalizedMessage({
            id: `${itemId}_result`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: itemId,
            content: '',
          })];
        }
        case 'image_view':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'view_image',
            toolInput: { path: raw.path },
            toolId: itemId,
          })];
        case 'web_search':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'WebSearch',
            toolInput: { query: raw.query },
            toolId: itemId,
          })];
        case 'todo_list':
          // Codex's live plan uses `{text, completed}`; Claude's TodoWrite uses
          // `{content, status}`. Normalizing here means one renderer, not two.
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'TodoWrite',
            toolInput: {
              todos: (Array.isArray(raw.items) ? raw.items : []).map((item: AnyRecord) => ({
                content: String(item?.text ?? ''),
                // The app-server's plan also marks the step in progress.
                status: typeof item?.status === 'string' ? item.status : item?.completed ? 'completed' : 'pending',
              })),
            },
            toolId: itemId,
          })];
        case 'plan': {
          // Plan mode's proposed plan, a separate item in the app-server
          // protocol (`<proposed_plan>` text in history): the same plan card.
          const plan = typeof raw.text === 'string' ? raw.text.trim() : '';
          if (!plan) {
            return [];
          }
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'ExitPlanMode',
            toolInput: { plan },
            toolId: itemId,
          })];
        }
        case 'context_compaction':
          // `/compact`, or Codex compacting a full context by itself. The
          // same note the history reader makes of `context_compacted`.
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'task_notification',
            summary: 'Context compacted',
            status: 'info',
          })];
        case 'error':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'error',
            content: raw.message?.content || 'Unknown error',
          })];
        default:
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: raw.itemType || 'Unknown',
            toolInput: raw.item || raw,
            toolId: itemId,
          })];
      }
    }

    if (raw.type === 'turn_complete') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'complete',
      })];
    }
    if (raw.type === 'turn_failed') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'error',
        content: raw.error?.message || 'Turn failed',
      })];
    }

    return [];
  }

  /**
   * Loads Codex JSONL history and keeps token usage metadata when the
   * transcript reported it.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;

    let result: CodexHistoryResult;
    try {
      result = await getCodexSessionMessages(sessionId, options.transcriptPath);
    } catch (error) {
      // A broken inherited snapshot must not masquerade as an empty thread.
      if (error instanceof AppError && error.code.startsWith('CODEX_HISTORY_SOURCE_')) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[CodexProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    const normalized: NormalizedMessage[] = [];
    for (const raw of result.messages) {
      normalized.push(...this.normalizeHistoryEntry(raw, sessionId));
    }

    const toolResultMap = new Map<string, NormalizedMessage>();
    for (const msg of normalized) {
      if (msg.kind === 'tool_result' && msg.toolId) {
        toolResultMap.set(msg.toolId, msg);
      }
    }
    for (const msg of normalized) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (toolResult) {
          msg.toolResult = { content: toolResult.content, isError: toolResult.isError };
        }
      }
    }

    // Everything the transcript draws, and nothing else — so a page of N rows
    // is N rows the user sees, and `total` counts the same thing.
    const transcript = prepareTranscriptMessages(normalized);
    const total = transcript.length;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(transcript, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      tokenUsage: result.tokenUsage,
    };
  }
}
