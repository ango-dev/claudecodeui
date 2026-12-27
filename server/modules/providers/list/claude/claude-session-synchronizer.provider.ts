import os from 'node:os';
import path from 'node:path';
import { open, readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  buildCloudCliSessionName,
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName: string;
  /** False when `sessionName` is one the user typed, which sync keeps. */
  nameIsAutomatic: boolean;
};

type TranscriptTitles = {
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  /** Text of the first user message: the source of CloudCLI's placeholder name. */
  firstPrompt?: string;
  /** Every title and prompt value seen, in order. */
  allTitles: string[];
};

const UNTITLED_SESSION_NAME = 'Untitled Claude Session';

// How much of a transcript's end is searched for the last turn. The search
// stops at the first turn it meets from the end, so this bounds the rare case
// of a long run of rows that are not turns.
const LAST_TURN_TAIL_BYTES = 512 * 1024;

/**
 * Reads the end of a transcript as whole rows, or undefined when the file is
 * missing or unreadable. A transcript shorter than `tailBytes` is read in full.
 */
async function readTranscriptTail(filePath: string, tailBytes: number): Promise<string | undefined> {
  try {
    const handle = await open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      // One byte more than the tail: when that byte is a line break, the tail
      // starts on a whole row, and the cut below keeps it.
      const start = Math.max(0, size - tailBytes - 1);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const content = buffer.toString('utf8');
      // Drop what is left of the row the read started in.
      return start > 0 ? content.slice(content.indexOf('\n') + 1) : content;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) {
        continue;
      }

      if (await this.indexSession(parsed, filePath)) {
        processed += 1;
      }
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (this.isSubagentTranscript(filePath)) {
      return null;
    }

    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    return this.indexSession(parsed, filePath);
  }

  /**
   * Upserts the row of a parsed transcript and returns its session id.
   *
   * The chat may have been cleared, or renamed by the user, while the
   * transcript was being read, so both are asked once more, with nothing
   * awaited between the answers and the write. Returns null, writing no
   * session, when it was cleared; keeps the user's name when it was renamed.
   */
  private async indexSession(transcript: ParsedSession, filePath: string): Promise<string | null> {
    const [timestamps, lastTurnAt] = await Promise.all([
      readFileTimestamps(filePath),
      this.readLastTurnTimestamp(filePath),
    ]);
    if (this.skipRetiredTranscript(transcript.sessionId, filePath)) {
      return null;
    }

    const typedName = this.readUsersOwnName(transcript.sessionId);
    const parsed = typedName === null
      ? transcript
      : { ...transcript, sessionName: typedName, nameIsAutomatic: false };
    const rowSessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      lastTurnAt ?? timestamps.updatedAt,
      filePath
    );
    this.recordName(rowSessionId, parsed);
    return rowSessionId;
  }

  /**
   * The name on a transcript's row when the row says the user typed it, else
   * null (an automatic name, one of unknown origin, or no row yet).
   */
  private readUsersOwnName(providerSessionId: string): string | null {
    const row = sessionsDb.getSessionByProviderSessionId(providerSessionId)
      ?? sessionsDb.getSessionById(providerSessionId);
    return row?.custom_name && row.custom_name !== UNTITLED_SESSION_NAME && row.custom_name_auto === 0
      ? row.custom_name
      : null;
  }

  /**
   * When the conversation last moved: the time of the last user or assistant
   * row in the transcript, or undefined when its end holds none.
   *
   * The file's modification time is not that. A CLI that still has the session
   * open keeps appending rows that are no part of the conversation (its cost,
   * its permission mode, its owner) for hours after the last turn. Dating the
   * session by the file moved a chat nobody had touched to the top of the
   * sidebar, and could take it out of the archive.
   */
  private async readLastTurnTimestamp(filePath: string): Promise<string | undefined> {
    const content = await readTranscriptTail(filePath, LAST_TURN_TAIL_BYTES);
    if (!content) {
      return undefined;
    }

    let lineEnd = content.length;
    while (lineEnd > 0) {
      const lineStart = content.lastIndexOf('\n', lineEnd - 1) + 1;
      const line = content.slice(lineStart, lineEnd);
      lineEnd = lineStart - 1;

      // Cheap filter: the rows a CLI appends while idle carry no timestamp.
      if (!line.includes('"timestamp"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if ((data.type !== 'user' && data.type !== 'assistant') || data.isMeta === true) {
        continue;
      }
      if (typeof data.timestamp === 'string' && !Number.isNaN(Date.parse(data.timestamp))) {
        return data.timestamp;
      }
    }

    return undefined;
  }

  /**
   * Whether a session's context was cleared off this transcript.
   *
   * Such a transcript stays on disk as an earlier part of that conversation.
   * Re-indexing it would list it as a session of its own — and for a session
   * discovered from disk, whose app id is that transcript's id, it would hand
   * the row back to the context the user cleared.
   */
  private skipRetiredTranscript(providerSessionId: string, filePath: string): boolean {
    if (!sessionsDb.isProviderSessionSuperseded(providerSessionId, this.provider)) {
      return false;
    }

    // Cleared before this file was ever indexed: its path is not on record
    // yet, and the history reader needs it to show that part.
    sessionsDb.recordSupersededTranscriptPath(providerSessionId, this.provider, filePath);
    return true;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });

    if (!parsed) {
      return null;
    }

    if (this.skipRetiredTranscript(parsed.sessionId, filePath)) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    const storedName = existingSession?.custom_name && existingSession.custom_name !== UNTITLED_SESSION_NAME
      ? existingSession.custom_name
      : undefined;
    const titles = await this.readTranscriptTitles(filePath, parsed.sessionId);
    const historyName = nameMap.get(parsed.sessionId);

    // A name the user typed is never replaced.
    if (existingSession && storedName && this.isUsersOwnName(existingSession, storedName, titles, historyName)) {
      return {
        ...parsed,
        sessionName: normalizeSessionName(storedName, UNTITLED_SESSION_NAME),
        nameIsAutomatic: false,
      };
    }

    // An automatic name follows the transcript's own title (a rename from any
    // tool, then Claude's title). CloudCLI's placeholder stays until one exists.
    const sessionName = titles.customTitle || titles.aiTitle || storedName || titles.lastPrompt || historyName;
    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, UNTITLED_SESSION_NAME),
      nameIsAutomatic: true,
    };
  }

  /**
   * Whether a stored name was typed by the user, so sync must keep it.
   *
   * Rows from before `custom_name_auto` carry no answer, so for those a name
   * counts as automatic when CloudCLI could have produced it itself: the
   * placeholder from the first message, or any title or prompt the transcript
   * or history holds. Anything else is a rename the user made.
   */
  private isUsersOwnName(
    session: { custom_name_auto: number | null },
    storedName: string,
    titles: TranscriptTitles,
    historyName: string | undefined,
  ): boolean {
    if (session.custom_name_auto !== null) {
      return session.custom_name_auto === 0;
    }

    const comparable = (value: string) => normalizeSessionName(value, '');
    const target = comparable(storedName);
    const automaticNames = [
      titles.firstPrompt === undefined ? undefined : buildCloudCliSessionName(titles.firstPrompt),
      // The placeholder of rows from before it had a width limit.
      titles.firstPrompt?.trim().split(/\s+/).slice(0, 4).join(' '),
      historyName,
      ...titles.allTitles,
    ];
    return !automaticNames.some((name) => name !== undefined && comparable(name) === target);
  }

  /**
   * Records the name sync settled on, and whether it is automatic, when
   * either differs from the row. `createSession` leaves the names of
   * app-created rows alone, so this is what lets Claude's title replace
   * CloudCLI's placeholder on them.
   */
  private recordName(rowSessionId: string, parsed: ParsedSession): void {
    const row = sessionsDb.getSessionById(rowSessionId);
    if (!row) {
      return;
    }
    const auto = parsed.nameIsAutomatic ? 1 : 0;
    if (row.custom_name !== parsed.sessionName || row.custom_name_auto !== auto) {
      sessionsDb.updateSessionNameState(rowSessionId, parsed.sessionName, parsed.nameIsAutomatic);
    }
  }

  /**
   * Reads the titles one session's transcript holds.
   *
   * Scans forward keeping the last match of each event type: `custom-title`
   * (a rename, from `/rename`, an SDK rename or a fork), `ai-title` (Claude's
   * own) and `last-prompt`. Claude writes `custom-title` immediately before
   * `ai-title`, so callers must prefer the rename rather than the later line.
   * Also keeps the first user prompt and every title value seen, which is how
   * a name from before `custom_name_auto` is recognised as automatic.
   *
   * Returns no titles on a missing or unreadable file so sync can continue.
   */
  private async readTranscriptTitles(filePath: string, sessionId: string): Promise<TranscriptTitles> {
    const titles: TranscriptTitles = { allTitles: [] };
    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      return titles;
    }

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (data.sessionId !== sessionId) {
        continue;
      }

      const title = data.type === 'custom-title' ? data.customTitle
        : data.type === 'ai-title' ? data.aiTitle
          : data.type === 'last-prompt' ? data.lastPrompt
            : undefined;
      if (typeof title === 'string' && title.trim()) {
        titles.allTitles.push(title);
        if (data.type === 'custom-title') {
          titles.customTitle = title;
        } else if (data.type === 'ai-title') {
          titles.aiTitle = title;
        } else {
          titles.lastPrompt = title;
        }
        continue;
      }

      if (titles.firstPrompt === undefined && data.type === 'user' && !data.isMeta && !data.isSidechain) {
        titles.firstPrompt = readPromptText(data.message);
      }
    }

    return titles;
  }
}

/** The text of a user message, or undefined for one that carries none (a tool result). */
function readPromptText(message: unknown): string | undefined {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const textBlock = content.find((block) => (block as { type?: unknown })?.type === 'text') as { text?: unknown } | undefined;
  return typeof textBlock?.text === 'string' ? textBlock.text : undefined;
}
