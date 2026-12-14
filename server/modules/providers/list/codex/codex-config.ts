import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { AppError, isDeepEqualJson, readObjectRecord, readOptionalString, writeConfigFileAtomically } from '@/shared/utils.js';

/**
 * Comment-preserving edits to Codex's `config.toml`, shared by the Codex MCP
 * and permissions providers.
 *
 * `@iarna/toml` can parse and print TOML but drops every comment and blank
 * line, and a user's `config.toml` is usually hand-annotated. So an edit here
 * rewrites only the lines it is about (one `[mcp_servers.<name>]` table and its
 * subtables, or one top-level key), parses the result, and checks it says
 * exactly what the edit intended. If the file is shaped in a way the line edit
 * cannot follow (a dotted key or an inline table defining the same thing), the
 * check fails and the whole file is printed from the parsed data instead,
 * which is still correct, only without its comments.
 */

/** The directory Codex keeps `config.toml`, `auth.json` and `rules/` in: `CODEX_HOME`, else `~/.codex`. */
export function resolveCodexHome(): string {
  return readOptionalString(process.env.CODEX_HOME) ?? path.join(os.homedir(), '.codex');
}

/** A `config.toml` as read for an edit; a missing file is empty text and `{}`. */
export type CodexTomlDocument = {
  text: string;
  data: Record<string, unknown>;
};

/**
 * Reads a Codex TOML config. A file that does not parse throws a 409
 * `CONFIG_FILE_INVALID`: Codex would refuse it too, and writing over it would
 * lose whatever the user was in the middle of.
 */
export async function readCodexToml(filePath: string): Promise<CodexTomlDocument> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { text: '', data: {} };
    }
    throw error;
  }

  try {
    return { text, data: readObjectRecord(TOML.parse(text)) ?? {} };
  } catch {
    throw new AppError(`${filePath} is not valid TOML; fix it by hand before changing it here.`, {
      code: 'CONFIG_FILE_INVALID',
      statusCode: 409,
    });
  }
}

/** Parses text an edit produced (and `settle` already checked) back into a document for the next edit. */
export function parseCodexToml(text: string): CodexTomlDocument {
  return { text, data: readObjectRecord(TOML.parse(text)) ?? {} };
}

/** Splits a dotted TOML key (`a."b.c".'d'`) into its segments, or null when it is not one. */
function parseDottedKey(source: string): string[] | null {
  const segments: string[] = [];
  let index = 0;
  const skipWhitespace = () => {
    while (source[index] === ' ' || source[index] === '\t') {
      index += 1;
    }
  };

  for (;;) {
    skipWhitespace();
    const char = source[index];
    if (char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== '"') {
        end += source[end] === '\\' ? 2 : 1;
      }
      try {
        segments.push(JSON.parse(source.slice(index, end + 1)) as string);
      } catch {
        return null;
      }
      index = end + 1;
    } else if (char === '\'') {
      const end = source.indexOf('\'', index + 1);
      if (end < 0) {
        return null;
      }
      segments.push(source.slice(index + 1, end));
      index = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(source.slice(index));
      if (!bare) {
        return null;
      }
      segments.push(bare[0]);
      index += bare[0].length;
    }

    skipWhitespace();
    if (index >= source.length) {
      return segments;
    }
    if (source[index] !== '.') {
      return null;
    }
    index += 1;
  }
}

/** The key path of a `[table]` or `[[array]]` header line, or null for any other line. */
function readHeaderPath(line: string): string[] | null {
  const match = /^\s*\[\[?(.*?)\]\]?\s*(#.*)?$/.exec(line);
  return match ? parseDottedKey(match[1]) : null;
}

const startsWithPath = (candidate: string[], prefix: string[]): boolean => (
  candidate.length >= prefix.length && prefix.every((segment, index) => candidate[index] === segment)
);

const isBlankOrComment = (line: string): boolean => /^\s*(#.*)?$/.test(line);

/** Sets (or, for `undefined`, deletes) the value at a key path of a parsed TOML object, in place. */
function setAtPath(target: Record<string, unknown>, keyPath: string[], value: unknown): void {
  let cursor = target;
  for (const segment of keyPath.slice(0, -1)) {
    const next = readObjectRecord(cursor[segment]);
    if (!next) {
      if (value === undefined) {
        return;
      }
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  const last = keyPath[keyPath.length - 1];
  if (value === undefined) {
    delete cursor[last];
  } else {
    cursor[last] = value;
  }
}

/** Prints `value` as the TOML table at `keyPath`, with its subtables. */
function printTable(keyPath: string[], value: Record<string, unknown>): string {
  const nested: Record<string, unknown> = {};
  setAtPath(nested, keyPath, value);
  return TOML.stringify(nested as never).replace(/\n+$/, '');
}

/**
 * Keeps the line edit when its result parses to `expected`, else prints the
 * whole file from `expected` (losing its comments, never its meaning).
 */
function settle(editedText: string, expected: Record<string, unknown>): string {
  try {
    if (isDeepEqualJson(TOML.parse(editedText), expected)) {
      return editedText;
    }
  } catch {
    // Falls through to printing the whole file.
  }
  console.warn('[Codex] config.toml could not be edited line by line; rewriting it without its comments.');
  return TOML.stringify(expected as never);
}

/**
 * Returns the document's text with the table at `keyPath` (and its subtables)
 * replaced by `value`, or removed when `value` is undefined. A replaced table
 * keeps its place in the file; a new one is appended.
 */
export function replaceCodexTomlTable(
  document: CodexTomlDocument,
  keyPath: string[],
  value: Record<string, unknown> | undefined,
): string {
  const expected = structuredClone(document.data);
  setAtPath(expected, keyPath, value);

  const lines = document.text ? document.text.replace(/\n$/, '').split('\n') : [];
  const headerIndexes = lines
    .map((line, index) => ({ index, headerPath: readHeaderPath(line) }))
    .filter((entry): entry is { index: number; headerPath: string[] } => entry.headerPath !== null);

  const blocks: Array<{ start: number; end: number }> = [];
  headerIndexes.forEach((header, position) => {
    if (!startsWithPath(header.headerPath, keyPath)) {
      return;
    }
    let end = position + 1 < headerIndexes.length ? headerIndexes[position + 1].index : lines.length;
    // Comments right above the next header describe that table, not this one.
    while (end > header.index + 1 && isBlankOrComment(lines[end - 1])) {
      end -= 1;
    }
    blocks.push({ start: header.index, end });
  });

  const printed = value === undefined ? [] : printTable(keyPath, value).split('\n');
  let editedLines: string[];
  if (blocks.length > 0) {
    editedLines = [...lines];
    for (const block of [...blocks].reverse()) {
      editedLines.splice(block.start, block.end - block.start);
    }
    editedLines.splice(blocks[0].start, 0, ...printed);
  } else if (printed.length > 0) {
    editedLines = lines.length > 0 && lines[lines.length - 1].trim() ? [...lines, '', ...printed] : [...lines, ...printed];
  } else {
    editedLines = lines;
  }

  const editedText = editedLines.length > 0 ? `${editedLines.join('\n').replace(/\n{3,}/g, '\n\n')}\n` : '';
  return settle(editedText, expected);
}

/**
 * Returns the document's text with top-level string keys set, or removed when
 * the value is undefined. An existing key is rewritten on its own line; a new
 * one goes at the end of the top-level section, before the first table.
 */
export function setCodexTomlRootKeys(
  document: CodexTomlDocument,
  values: Record<string, string | undefined>,
): string {
  const expected = structuredClone(document.data);
  for (const [key, value] of Object.entries(values)) {
    setAtPath(expected, [key], value);
  }

  const lines = document.text ? document.text.replace(/\n$/, '').split('\n') : [];
  for (const [key, value] of Object.entries(values)) {
    const firstHeader = lines.findIndex((line) => readHeaderPath(line) !== null);
    const rootEnd = firstHeader < 0 ? lines.length : firstHeader;
    const keyPattern = new RegExp(`^\\s*(${key}|"${key}")\\s*=`);
    const existing = lines.slice(0, rootEnd).findIndex((line) => keyPattern.test(line));
    const printed = `${key} = ${JSON.stringify(value)}`;

    if (existing >= 0) {
      if (value === undefined) {
        lines.splice(existing, 1);
      } else {
        lines[existing] = printed;
      }
    } else if (value !== undefined) {
      let insertAt = rootEnd;
      while (insertAt > 0 && !lines[insertAt - 1].trim()) {
        insertAt -= 1;
      }
      // Straight before a table header, a blank line keeps the key visibly top-level.
      const beforeHeader = insertAt < lines.length && readHeaderPath(lines[insertAt]) !== null;
      lines.splice(insertAt, 0, printed, ...(beforeHeader ? [''] : []));
    }
  }

  const editedText = lines.length > 0 ? `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n` : '';
  return settle(editedText, expected);
}

/** Writes a Codex TOML file atomically, never outside `allowedRoot`. */
export async function writeCodexToml(filePath: string, text: string, allowedRoot: string): Promise<void> {
  await writeConfigFileAtomically(filePath, text, { allowedRoot });
}
