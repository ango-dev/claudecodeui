/**
 * Working with a reply that is not all there yet: where it can be split into
 * blocks that render independently, where it can be cut while it is revealed,
 * and how to keep a cut prefix proper markdown.
 *
 * Splitting. The realtime handler pushes the whole accumulated reply every
 * 100ms, and the reveal draws a longer prefix of it several times a second, so
 * rendering it as one markdown document re-parses the entire message each time
 * — O(length) per tick and O(length²) over a reply. Splitting at block
 * boundaries lets every finished block render through a memoized
 * <MarkdownBody> whose input no longer changes, so each tick only parses the
 * block being written.
 *
 * Correctness rests on markdown blocks being independent across a blank line:
 * rendering the pieces as separate documents must equal rendering their
 * concatenation. That does NOT hold inside a fenced code block, a display-math
 * block in either `$$` or `\[ … \]` form, a list, a blockquote, a table, an
 * indented code block, or across a link-reference/footnote definition and its
 * usage — the boundary search skips all of them.
 */

import {
  LATEX_DISPLAY_CLOSE_PATTERN,
  LATEX_DISPLAY_OPEN_PATTERN,
} from '@/modules/chat/utils/latexDelimiters';

/** An opening or closing code fence, per CommonMark: up to 3 spaces of indent. */
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

/** A `$$` display-math delimiter. remark-math is configured for block math only. */
const MATH_DELIMITER_PATTERN = /^ {0,3}\$\$/;

/**
 * Block starters whose meaning depends on the surrounding lines, checked on both
 * sides of a candidate blank line.
 *
 * Three of these are demonstrably load-bearing, each with a fixture in
 * streamingMarkdownComponent.test.tsx that renders differently if its arm is
 * removed: a blank line between list items makes the list loose (every item
 * gains a <p>), a blank line inside an indented code block does not end it, and
 * a reference definition split away from the text that uses it leaves the link
 * unresolved.
 *
 * The blockquote and table arms are conservative. CommonMark and GFM end both
 * blocks at a blank line, and no input has been found where splitting there
 * renders differently — they are kept because the cost of being wrong is a
 * visible layout break and the cost of being cautious is one more block staying
 * in the pending half for one tick.
 */
const CONTEXT_SENSITIVE_LINE = new RegExp([
  '^\\s*([-*+]|\\d+[.)])\\s',      // list item
  '^( {2,}|\\t)\\S',               // indented continuation or indented code
  '^\\s*>',                        // blockquote
  '^\\s*\\|',                      // table row
  '^ {0,3}\\[[^\\]]*\\]:',         // link reference or footnote definition
].join('|'));

export type StreamingMarkdownSplit = {
  /** Complete blocks. Stable between ticks, so its markdown parse is memoizable. */
  settled: string;
  /** The block still streaming. Re-parsed every tick, but bounded by one block. */
  pending: string;
};

/** The fence currently open, so only a matching marker closes it. */
type OpenFence = { marker: string; length: number };

/** What the block scan below found: where the text can be split, and what it ends inside. */
type BlockScan = {
  lines: string[];
  /** Offset of each line's first character, so a split is an exact slice. */
  lineOffsets: number[];
  /** Index of every blank line the text can safely be split after, ascending. */
  boundaryLines: number[];
};

function scanBlockBoundaries(content: string): BlockScan {
  const lines = content.split('\n');
  let openFence: OpenFence | null = null;
  let insideMath = false;
  let insideLatexDisplay = false;
  const boundaryLines: number[] = [];

  let offset = 0;
  const lineOffsets: number[] = [];
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];

    const fence = readFence(line);
    if (fence) {
      if (!openFence) {
        openFence = fence;
      } else if (closesFence(openFence, fence, line)) {
        // CommonMark: only the same marker, at least as long, with no info string.
        openFence = null;
      }
      continue;
    }

    if (!openFence && !insideLatexDisplay && MATH_DELIMITER_PATTERN.test(line)) {
      // A self-contained `$$x$$` line opens and closes in one go; toggling on it
      // would leave the tracker stuck open and suppress every later boundary.
      if (countMathDelimiters(line) % 2 === 1) {
        insideMath = !insideMath;
      }
      continue;
    }

    // `\[ … \]` becomes a `$$` fence in normalizeLatexDelimiters, so the split
    // must treat it as one block here too. A one-line `\[x\]` closes itself.
    if (insideLatexDisplay) {
      if (LATEX_DISPLAY_CLOSE_PATTERN.test(line)) {
        insideLatexDisplay = false;
      }
      continue;
    }
    if (!openFence && !insideMath && LATEX_DISPLAY_OPEN_PATTERN.test(line)) {
      insideLatexDisplay = !LATEX_DISPLAY_CLOSE_PATTERN.test(line);
      continue;
    }

    if (openFence || insideMath || line.trim() !== '') {
      continue;
    }

    // Nothing settled yet: a leading blank line has no block before it.
    const previous = previousNonBlank(lines, index);
    if (previous === null || CONTEXT_SENSITIVE_LINE.test(lines[previous])) {
      continue;
    }

    // When a block follows, it must not be one whose meaning spans the blank
    // line. When nothing follows, the pending half is empty and the split is
    // trivially safe.
    const next = nextNonBlank(lines, index);
    if (next !== null && CONTEXT_SENSITIVE_LINE.test(lines[next])) {
      continue;
    }

    boundaryLines.push(index);
  }

  return { lines, lineOffsets, boundaryLines };
}

/**
 * The two-way form of the split: everything before the last safe boundary, and
 * the block after it. StreamingMarkdown renders every block on its own
 * (splitMarkdownBlocks); this is what the boundary tests read the rule through.
 */
export function splitStreamingMarkdown(content: string): StreamingMarkdownSplit {
  if (!content) {
    return { settled: '', pending: '' };
  }

  const { lines, lineOffsets, boundaryLines } = scanBlockBoundaries(content);
  if (boundaryLines.length === 0) {
    return { settled: '', pending: content };
  }

  const boundaryLine = boundaryLines[boundaryLines.length - 1];
  const splitAt = lineOffsets[boundaryLine] + lines[boundaryLine].length + 1;
  return {
    settled: content.slice(0, splitAt),
    pending: content.slice(splitAt),
  };
}

/** One independently rendered piece of a reply: where it starts in the reply, and its markdown. */
export type MarkdownBlock = { start: number; text: string };

/**
 * Splits a reply at every safe block boundary rather than only the last one.
 *
 * Used by StreamingMarkdown for a reply that is being written or revealed: each
 * piece renders through its own memoized markdown body, keyed by where it
 * starts, so only the last piece is parsed again as text is added and a piece
 * keeps its DOM when the piece after it begins. The boundaries are the ones
 * splitStreamingMarkdown may choose, so the pieces rendered side by side equal
 * the whole reply rendered once. Blank lines stay with the piece before them.
 */
export function splitMarkdownBlocks(content: string): MarkdownBlock[] {
  if (!content) {
    return [];
  }

  const { lines, lineOffsets, boundaryLines } = scanBlockBoundaries(content);
  const blocks: MarkdownBlock[] = [];
  let blockStart = 0;
  for (let index = 0; index < boundaryLines.length; index++) {
    // Of a run of blank lines only the last splits; the run belongs to one piece.
    if (boundaryLines[index + 1] === boundaryLines[index] + 1) {
      continue;
    }
    const boundaryLine = boundaryLines[index];
    const splitAt = Math.min(content.length, lineOffsets[boundaryLine] + lines[boundaryLine].length + 1);
    if (splitAt > blockStart) {
      blocks.push({ start: blockStart, text: content.slice(blockStart, splitAt) });
      blockStart = splitAt;
    }
  }
  if (blockStart < content.length) {
    blocks.push({ start: blockStart, text: content.slice(blockStart) });
  }
  return blocks;
}

function countMathDelimiters(line: string): number {
  return line.split('$$').length - 1;
}

function readFence(line: string): OpenFence | null {
  const match = FENCE_PATTERN.exec(line);
  return match ? { marker: match[1][0], length: match[1].length } : null;
}

function closesFence(open: OpenFence, candidate: OpenFence, line: string): boolean {
  if (candidate.marker !== open.marker || candidate.length < open.length) {
    return false;
  }
  // A closing fence carries no info string.
  return line.trim().replace(/^[`~]+/, '').trim() === '';
}

function previousNonBlank(lines: string[], from: number): number | null {
  for (let index = from - 1; index >= 0; index--) {
    if (lines[index].trim() !== '') {
      return index;
    }
  }
  return null;
}

function nextNonBlank(lines: string[], from: number): number | null {
  for (let index = from + 1; index < lines.length; index++) {
    if (lines[index].trim() !== '') {
      return index;
    }
  }
  return null;
}

// ─── Revealing a reply progressively ─────────────────────────────────────────

/** A table row, which is revealed a line at a time. */
const TABLE_LINE_PATTERN = /^\s*\|/;
/** The row of dashes under a table's header; until it is there the header is not a table. */
const TABLE_DELIMITER_PATTERN = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
/** What opens a line's block — list bullets, a heading, a quote — which appears with its first word. */
const LINE_PREFIX_PATTERN = /^\s*(?:(?:[-*+]|\d+[.)]|#{1,6}|>)[ \t]+)+(?:\[[ xX]\][ \t]+)?/;
/** A whole inline link or image, which appears in one step. */
const INLINE_LINK_PATTERN = /^!?\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])/;
/** Scripts written without spaces between words step every few characters instead. */
const UNSPACED_SCRIPT_STEP = 3;
const isUnspacedScriptChar = (code: number): boolean => code >= 0x2e80;

/**
 * Lists the offsets at which a reply may be cut while it is revealed, so every
 * prefix shown on the way renders as proper markdown.
 *
 * Used by chat's useTextReveal. Prose steps a word at a time; a fenced code
 * block and a table step a line at a time; a table's header appears together
 * with its delimiter row, display math with its closing delimiter, and an
 * inline link or code span whole. Emphasis is the one construct a stop can
 * fall inside, and closeOpenInlineMarkdown closes it for the cut.
 *
 * `isComplete` is false while more text may still arrive: the unfinished last
 * word or line is then held back rather than shown and reshaped. The last stop
 * is the end of the text when it is complete.
 */
export function listRevealStops(content: string, isComplete: boolean): number[] {
  const stops: number[] = [];
  const lines = content.split('\n');
  let openFence: OpenFence | null = null;
  let insideMath = false;
  let insideLatexDisplay = false;
  let offset = 0;

  const addStop = (at: number) => {
    const stop = Math.min(at, content.length);
    if (stop > 0 && stop !== stops[stops.length - 1]) {
      stops.push(stop);
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const isLastLine = index === lines.length - 1;
    const lineStart = offset;
    // Past the line's own newline, which a stop takes with it.
    const lineEnd = lineStart + line.length + (isLastLine ? 0 : 1);
    offset = lineEnd;
    // A last line with no newline yet may still be growing.
    const isWholeLine = !isLastLine || isComplete;

    const fence = readFence(line);
    if (fence && !insideMath && !insideLatexDisplay) {
      if (!openFence) {
        openFence = fence;
      } else if (closesFence(openFence, fence, line)) {
        openFence = null;
      }
      if (isWholeLine) addStop(lineEnd);
      continue;
    }
    if (openFence) {
      if (isWholeLine) addStop(lineEnd);
      continue;
    }

    // Display math appears whole: half a formula renders as an error.
    if (!insideLatexDisplay && MATH_DELIMITER_PATTERN.test(line)) {
      if (countMathDelimiters(line) % 2 === 1) {
        insideMath = !insideMath;
      }
      if (!insideMath && isWholeLine) addStop(lineEnd);
      continue;
    }
    if (insideLatexDisplay) {
      if (LATEX_DISPLAY_CLOSE_PATTERN.test(line)) {
        insideLatexDisplay = false;
        if (isWholeLine) addStop(lineEnd);
      }
      continue;
    }
    if (!insideMath && LATEX_DISPLAY_OPEN_PATTERN.test(line)) {
      insideLatexDisplay = !LATEX_DISPLAY_CLOSE_PATTERN.test(line);
      if (!insideLatexDisplay && isWholeLine) addStop(lineEnd);
      continue;
    }
    if (insideMath) {
      continue;
    }

    if (line.trim() === '') {
      if (isWholeLine) addStop(lineEnd);
      continue;
    }

    if (TABLE_LINE_PATTERN.test(line)) {
      const opensTable = index === 0 || !TABLE_LINE_PATTERN.test(lines[index - 1]);
      const nextLine = lines[index + 1];
      // A header alone is a paragraph of pipes; it waits for its delimiter row.
      const nextLineMayStillGrow = !isComplete && index + 1 >= lines.length - 1;
      const isHeaderAwaitingDelimiter = opensTable
        && (nextLineMayStillGrow || (nextLine !== undefined && TABLE_DELIMITER_PATTERN.test(nextLine)));
      if (isWholeLine && !isHeaderAwaitingDelimiter) addStop(lineEnd);
      continue;
    }

    addProseStops(line, lineStart, lineEnd, isWholeLine, addStop);
  }

  if (isComplete) {
    // Math or a fence left open at the end is shown as it stands.
    addStop(content.length);
  }
  return stops;
}

/** Adds a stop after each word of one line of prose (the word's trailing space included). */
function addProseStops(
  line: string,
  lineStart: number,
  lineEnd: number,
  isWholeLine: boolean,
  addStop: (at: number) => void,
) {
  let position = LINE_PREFIX_PATTERN.exec(line)?.[0].length ?? 0;
  const length = line.length;

  while (position < length) {
    while (position < length && /\s/.test(line[position])) position++;
    if (position >= length) break;

    // One word: up to the next space, taking whole any link or code span it holds.
    let unspacedRun = 0;
    while (position < length && !/\s/.test(line[position])) {
      const char = line[position];
      if (char === '`') {
        const run = /^`+/.exec(line.slice(position))![0];
        const close = line.indexOf(run, position + run.length);
        if (close >= 0) {
          position = close + run.length;
          continue;
        }
        // A code span still being written: nothing more of the line shows yet.
        if (!isWholeLine) return;
      } else if (char === '[' || (char === '!' && line[position + 1] === '[')) {
        const link = INLINE_LINK_PATTERN.exec(line.slice(position));
        if (link) {
          position += link[0].length;
          continue;
        }
        // A link still being written, as far as can be told.
        if (!isWholeLine && !line.includes(']', position)) return;
      }
      const code = line.charCodeAt(position);
      position++;
      if (isUnspacedScriptChar(code)) {
        unspacedRun++;
        const nextCode = line.charCodeAt(position);
        const splitsSurrogatePair = nextCode >= 0xdc00 && nextCode <= 0xdfff;
        if (unspacedRun % UNSPACED_SCRIPT_STEP === 0 && position < length && !splitsSurrogatePair && !/\s/.test(line[position])) {
          addStop(lineStart + position);
        }
      }
    }

    const wordEnd = position;
    while (position < length && /\s/.test(line[position])) position++;
    if (position >= length) {
      // The line's last word: whole once a space, its newline or the end follows it.
      if (isWholeLine) addStop(lineEnd);
      else if (position > wordEnd) addStop(lineStart + position);
      return;
    }
    if (position > wordEnd) addStop(lineStart + position);
  }

  if (isWholeLine) addStop(lineEnd);
}

/** The emphasis markers a cut can leave open, longest first. */
const EMPHASIS_MARKER_PATTERN = /\*{1,3}|_{1,3}|~~/y;

/**
 * Closes the emphasis a cut reply ends inside, so `**bold te` renders as bold
 * text rather than showing its asterisks until the rest arrives.
 *
 * Used by chat's useTextReveal on the prefix it shows; cuts come from
 * listRevealStops, so links, code spans, math and tables are never half there
 * and only `*`, `_` and `~~` runs need closing. Only the last paragraph is
 * read — emphasis does not cross a blank line — and nothing is added inside an
 * open code fence. The closers go before the cut's trailing whitespace, where
 * markdown accepts them.
 */
export function closeOpenInlineMarkdown(prefix: string): string {
  const paragraphStart = prefix.lastIndexOf('\n\n') + 1;
  const paragraph = prefix.slice(Math.max(0, paragraphStart));
  if (!/[*_~]/.test(paragraph) || endsInsideFence(prefix)) {
    return prefix;
  }

  const open: string[] = [];
  const lines = paragraph.split('\n');
  for (const [lineIndex, line] of lines.entries()) {
    // A rule (`***`) or a table row is not emphasis; a bullet's own marker is skipped.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
    let position = LINE_PREFIX_PATTERN.exec(line)?.[0].length ?? 0;
    while (position < line.length) {
      const char = line[position];
      if (char === '\\') {
        position += 2;
        continue;
      }
      if (char === '`') {
        const run = /^`+/.exec(line.slice(position))![0];
        const close = line.indexOf(run, position + run.length);
        position = close >= 0 ? close + run.length : position + run.length;
        continue;
      }
      if (char === '[' || char === '!') {
        const link = INLINE_LINK_PATTERN.exec(line.slice(position));
        if (link) {
          // The label can hold emphasis, but it is closed within the link.
          position += link[0].length;
          continue;
        }
      }
      EMPHASIS_MARKER_PATTERN.lastIndex = position;
      const marker = EMPHASIS_MARKER_PATTERN.exec(line)?.[0];
      if (!marker) {
        position++;
        continue;
      }
      const before = position > 0 ? line[position - 1] : ' ';
      const after = line[position + marker.length] ?? ' ';
      position += marker.length;
      const isWordChar = (value: string) => /[\p{L}\p{N}]/u.test(value);
      // Underscores inside a word (snake_case) are text.
      if (marker[0] === '_' && isWordChar(before) && isWordChar(after)) continue;
      const canClose = !/\s/.test(before);
      // A marker the cut ends on opens text that is not there yet.
      const endsTheCut = lineIndex === lines.length - 1 && position >= line.trimEnd().length;
      const canOpen = !/\s/.test(after) || (endsTheCut && /\s/.test(before));
      const openIndex = open.lastIndexOf(marker);
      if (canClose && openIndex >= 0) {
        open.length = openIndex;
      } else if (canOpen) {
        open.push(marker);
      }
    }
  }

  let body = prefix.trimEnd();
  const trailingSpace = prefix.slice(body.length);
  // A marker with nothing after it yet has no text to wrap: it waits unseen.
  while (open.length > 0 && body.endsWith(open[open.length - 1])) {
    body = body.slice(0, body.length - open[open.length - 1].length);
    open.pop();
  }
  if (open.length === 0 && body.length + trailingSpace.length === prefix.length) {
    return prefix;
  }
  return body + open.reverse().join('') + trailingSpace;
}

function endsInsideFence(text: string): boolean {
  let openFence: OpenFence | null = null;
  for (const line of text.split('\n')) {
    const fence = readFence(line);
    if (!fence) continue;
    if (!openFence) {
      openFence = fence;
    } else if (closesFence(openFence, fence, line)) {
      openFence = null;
    }
  }
  return openFence !== null;
}
