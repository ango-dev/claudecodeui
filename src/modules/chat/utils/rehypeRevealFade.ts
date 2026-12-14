import type { Element, ElementContent, Root, RootContent, Text } from 'hast';

/** A word and the space after it; leading space joins the first word. */
const WORD_PATTERN = /\s*\S+\s*/g;
/** Scripts written without spaces fade a few characters at a time, as they are revealed. */
const UNSPACED_SCRIPT_PATTERN = /[⺀-￿]/;
const UNSPACED_SCRIPT_CHUNK_PATTERN = /[\s\S]{1,3}(?![\udc00-\udfff])/g;

/** Class of a phrase (or an inline code span) that fades in as it is inserted; see index.css. */
const WORD_CLASS = 'text-reveal-word';
/** Class of a list item that is new: its number or bullet fades in with its first words. */
const ITEM_CLASS = 'text-reveal-item';
/** Class of the wrapper whose block (a code block, a table and its rows) fades in as it is inserted. */
const BLOCK_CLASS = 'text-reveal-block';

type RevealFadeOptions = {
  /**
   * Offset in the markdown source from which text is new. Earlier text is
   * left exactly as it would render without this plugin.
   */
  from: number;
  /**
   * The steps the text was drawn in, as `from:to:durationMs` joined by commas
   * (offsets in the same source). Text is drawn a step ahead of the reveal,
   * so each word waits the share of its step's duration that lies before it.
   */
  steps?: string;
};

type FadeStep = { from: number; to: number; durationMs: number };

/**
 * Words whose turns fall within the same beat of their step fade in together,
 * as one span. A span per word made a long reply some hundreds of animated
 * inline boxes, each styled, laid out and painted on its own while in flight;
 * a phrase every beat reads as the same flow for a fraction of that work.
 *
 * A beat is a small part of the fade (`--motion-text-reveal` in index.css), so
 * over a dozen phrases are part of the way in at once and neighbours differ by
 * a few percent of opacity: the edge of the text is a gradient, not steps.
 */
const FADE_BEAT_MS = 30;

const parseSteps = (steps: string | undefined): FadeStep[] => (steps ?? '')
  .split(',')
  .map((step) => step.split(':').map(Number))
  .filter((parts) => parts.length === 3 && parts.every(Number.isFinite))
  .map(([from, to, durationMs]) => ({ from, to, durationMs }));

/** When text at `offset` fades in: which step drew it and which beat of that step reaches it. */
type FadeTurn = { stepIndex: number; beat: number };

function readFadeTurn(steps: FadeStep[], offset: number): FadeTurn {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (offset >= step.from && offset < step.to) {
      const delay = ((offset - step.from) / (step.to - step.from)) * step.durationMs;
      return { stepIndex: index, beat: Math.floor(delay / FADE_BEAT_MS) };
    }
  }
  // Drawn by no recorded step (text a stream added between steps): at once.
  return { stepIndex: -1, beat: 0 };
}

/** The wait before a turn's fade, as an inline style, or nothing for the first beat. */
const delayStyle = (turn: FadeTurn): { style: string } | null =>
  (turn.beat > 0 ? { style: `animation-delay:${turn.beat * FADE_BEAT_MS}ms` } : null);

const startOffset = (node: { position?: { start: { offset?: number } } }): number | null =>
  node.position?.start.offset ?? null;

function splitIntoFadingPhrases(node: Text, from: number, steps: FadeStep[]): ElementContent[] {
  const nodeStart = startOffset(node);
  if (nodeStart === null || !node.value.trim()) {
    return [node];
  }
  const pieces = node.value.match(WORD_PATTERN) ?? [node.value];
  const result: ElementContent[] = [];
  let unchanged = '';
  let phrase = '';
  let phraseTurn: FadeTurn | null = null;
  const closePhrase = () => {
    if (phrase && phraseTurn) {
      result.push({
        type: 'element',
        tagName: 'span',
        properties: { className: [WORD_CLASS], ...delayStyle(phraseTurn) },
        children: [{ type: 'text', value: phrase }],
      });
    }
    phrase = '';
  };
  let position = 0;
  for (const piece of pieces) {
    // Offsets in the rendered text track the source closely enough (an escape
    // or an entity shifts them by a character) to tell old words from new.
    if (nodeStart + position < from) {
      unchanged += piece;
      position += piece.length;
      continue;
    }
    // Text written without spaces is one long "word": it joins its phrases a
    // few characters at a time, as it was revealed.
    const chunks = UNSPACED_SCRIPT_PATTERN.test(piece) ? piece.match(UNSPACED_SCRIPT_CHUNK_PATTERN) ?? [piece] : [piece];
    for (const chunk of chunks) {
      const turn = readFadeTurn(steps, nodeStart + position);
      if (!phraseTurn || turn.stepIndex !== phraseTurn.stepIndex || turn.beat !== phraseTurn.beat) {
        closePhrase();
        phraseTurn = turn;
      }
      phrase += chunk;
      position += chunk.length;
    }
  }
  closePhrase();
  if (unchanged) {
    result.unshift({ type: 'text', value: unchanged });
  }
  return result;
}

function fadeChildren(parent: Root | Element, from: number, steps: FadeStep[]) {
  const children: Array<RootContent | ElementContent> = [];
  for (const child of parent.children) {
    if (child.type === 'text') {
      children.push(...splitIntoFadingPhrases(child, from, steps));
      continue;
    }
    if (child.type !== 'element') {
      children.push(child);
      continue;
    }
    const childStart = startOffset(child);
    const isNew = childStart !== null && childStart >= from;
    if (child.tagName === 'pre' || child.tagName === 'table') {
      // Their own renderers take no class, so a wrapper marks a new one: the
      // block fades in when it is inserted, and so does each table row added
      // to it afterwards. Their text is never split.
      children.push(isNew ? {
        type: 'element',
        tagName: 'div',
        properties: { className: [BLOCK_CLASS], ...delayStyle(readFadeTurn(steps, childStart ?? 0)) },
        children: [child],
      } : child);
      continue;
    }
    if (child.tagName === 'code') {
      // Inline code appears whole; math is still a code node at this point and is left alone.
      const classes = Array.isArray(child.properties.className) ? child.properties.className : [];
      if (isNew && !classes.some((name) => String(name).startsWith('language-math') || String(name).startsWith('math'))) {
        child.properties = { ...child.properties, className: [...classes, WORD_CLASS], ...delayStyle(readFadeTurn(steps, childStart ?? 0)) };
      }
      children.push(child);
      continue;
    }
    if (child.tagName === 'li' && isNew) {
      // The marker is not text of the item, so no phrase span holds it: left
      // alone it would stand at full strength beside words still faint.
      const classes = Array.isArray(child.properties.className) ? child.properties.className : [];
      child.properties = { ...child.properties, className: [...classes, ITEM_CLASS], ...delayStyle(readFadeTurn(steps, childStart ?? 0)) };
    }
    if (child.tagName !== 'svg' && child.tagName !== 'img') {
      fadeChildren(child, from, steps);
    }
    children.push(child);
  }
  parent.children = children as typeof parent.children;
}

/**
 * Makes the text a reply gains while it is revealed fade in: new words are
 * wrapped, a phrase at a time, in spans whose CSS animation runs once, when
 * the span is inserted, after the delay that puts the phrase in its turn.
 *
 * Used by chat's MarkdownBody for the blocks of a reply being revealed
 * (StreamingMarkdown's `revealFrom` and `revealSteps`). A rehype plugin, so it
 * runs on what markdown made of the text and never sees a raw marker. Phrases
 * keep their place in the tree, and their delay, as text is added after them,
 * so React leaves their spans alone and nothing fades twice. Nothing is animated here by script: the spans
 * are plain inline text to selection, copy and layout.
 */
export function rehypeRevealFade({ from, steps }: RevealFadeOptions) {
  const fadeSteps = parseSteps(steps);
  return (tree: Root) => {
    fadeChildren(tree, from, fadeSteps);
  };
}
