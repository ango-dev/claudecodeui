import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import {
  closeOpenInlineMarkdown,
  listRevealStops,
  splitMarkdownBlocks,
} from '@/modules/chat/utils/streamingMarkdown';

/**
 * A reply is revealed by drawing longer and longer prefixes of it. Every one
 * of those prefixes is rendered as markdown, so each has to be markdown that
 * renders properly: no asterisks waiting for their closing pair, no link
 * source, no row of pipes that is not a table yet, no half formula.
 */

const REPLY = [
  'Sure — here **is how** I would `do it`, and *why it matters* for the parser.',
  '',
  '1. **Parse** the [input docs](https://example.test/docs) once',
  '2. Keep `snake_case_names` as they are',
  '',
  '```ts',
  'const a = "**not bold**";',
  'const b = [1, 2];',
  '```',
  '',
  '| Option | Risk |',
  '|---|---|',
  '| Rewrite | **high** |',
  '| Split | low |',
  '',
  '$$',
  'x^2 + y^2',
  '$$',
  '',
  'Done ~~for now~~ and __really__ done.',
].join('\n');

const prefixesShown = (content: string, isComplete = true) =>
  listRevealStops(content, isComplete).map((stop) => closeOpenInlineMarkdown(content.slice(0, stop)));

describe('the stops a reply is revealed through', () => {
  it('end at the end of the reply, in order', () => {
    const stops = listRevealStops(REPLY, true);

    assert.equal(stops[stops.length - 1], REPLY.length);
    assert.deepEqual(stops, [...stops].sort((a, b) => a - b));
    assert.equal(new Set(stops).size, stops.length);
  });

  it('step a word at a time in prose and a line at a time in code', () => {
    const stops = listRevealStops('One two three.\n\n```js\nlet a = 1;\nlet b = 2;\n```\n', true);
    const pieces = stops.map((stop, index) => 'One two three.\n\n```js\nlet a = 1;\nlet b = 2;\n```\n'.slice(stops[index - 1] ?? 0, stop));

    assert.deepEqual(pieces, ['One ', 'two ', 'three.\n', '\n', '```js\n', 'let a = 1;\n', 'let b = 2;\n', '```\n']);
  });

  it('show a table\'s header with its delimiter row, then a row at a time', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n';
    const stops = listRevealStops(table, true);

    assert.deepEqual(stops.map((stop, index) => table.slice(stops[index - 1] ?? 0, stop)), [
      '| a | b |\n|---|---|\n', '| 1 | 2 |\n', '| 3 | 4 |\n',
    ]);
  });

  it('take a link, a code span and a display formula whole', () => {
    const pieces = (content: string) => {
      const stops = listRevealStops(content, true);
      return stops.map((stop, index) => content.slice(stops[index - 1] ?? 0, stop));
    };

    assert.deepEqual(pieces('see [the two docs](https://x.test/a b) now'), ['see ', '[the two docs](https://x.test/a b) ', 'now']);
    assert.deepEqual(pieces('run `npm run build` now'), ['run ', '`npm run build` ', 'now']);
    assert.deepEqual(pieces('$$\na + b\n$$\nend'), ['$$\na + b\n$$\n', 'end']);
  });

  it('keep a list bullet or a heading marker with its first word', () => {
    const stops = listRevealStops('- first item\n## Title here\n', true);

    assert.deepEqual(stops.map((stop, index) => '- first item\n## Title here\n'.slice(stops[index - 1] ?? 0, stop)), [
      '- first ', 'item\n', '## Title ', 'here\n',
    ]);
  });

  it('hold back what may still change while more text can arrive', () => {
    assert.deepEqual(listRevealStops('Hello wor', false), [6], 'a word still being written');
    assert.deepEqual(listRevealStops('| a | b |\n', false), [], 'a header whose delimiter row has not arrived');
    assert.deepEqual(listRevealStops('see [the li', false), [4], 'a link still being written');
    assert.deepEqual(listRevealStops('run `npm ru', false), [4], 'a code span still being written');
    assert.deepEqual(listRevealStops('```js\nlet a', false), [6], 'a code line still being written');
    assert.equal(listRevealStops('Hello wor', true).at(-1), 9, 'all of it once the reply is complete');
  });

  it('step through text written without spaces a few characters at a time', () => {
    const stops = listRevealStops('日本語のテキストです。', true);

    assert.ok(stops.length >= 3);
    assert.equal(stops.at(-1), 11);
  });
});

describe('emphasis a cut falls inside', () => {
  it('is closed for the cut, before its trailing space', () => {
    assert.equal(closeOpenInlineMarkdown('here **is '), 'here **is** ');
    assert.equal(closeOpenInlineMarkdown('an *italic and **bold '), 'an *italic and **bold*** ');
    assert.equal(closeOpenInlineMarkdown('gone ~~for '), 'gone ~~for~~ ');
    assert.equal(closeOpenInlineMarkdown('really __done '), 'really __done__ ');
  });

  it('leaves alone what is not open emphasis', () => {
    for (const text of [
      'plain words ',
      'closed **bold** and ',
      'a snake_case_name and ',
      '* a bullet ',
      'code `a * b` and ',
      '2 * 3 = 6 and ',
      'Intro.\n\n```md\n**raw ',
    ]) {
      assert.equal(closeOpenInlineMarkdown(text), text);
    }
  });

  it('does not reach back across a blank line', () => {
    assert.equal(closeOpenInlineMarkdown('odd ** one\n\nnext **bold '), 'odd ** one\n\nnext **bold** ');
  });

  it('hides a marker that has no text yet', () => {
    assert.equal(closeOpenInlineMarkdown('here **'), 'here ');
  });
});

describe('every prefix a reply is revealed through', () => {
  it('renders as proper markdown: no raw markers, link source or pipes', () => {
    for (const prefix of prefixesShown(REPLY)) {
      const { container, unmount } = render(<Markdown>{prefix}</Markdown>);
      // Code keeps its characters (and math its source, until KaTeX has
      // loaded); everything else must have been parsed.
      container.querySelectorAll('pre, code').forEach((node) => node.remove());
      const text = (container.textContent ?? '').replace(/\$\$[\s\S]*?\$\$/g, '');

      assert.doesNotMatch(text, /\*\*|__|~~|`|\]\(/, `raw markdown after ${JSON.stringify(prefix.slice(-40))}`);
      assert.doesNotMatch(text, /\|/, `a table drawn as pipes after ${JSON.stringify(prefix.slice(-40))}`);
      assert.doesNotMatch(text, /(^|\s)\*\S/, `an open asterisk after ${JSON.stringify(prefix.slice(-40))}`);
      unmount();
    }
  });

  it('ends as the reply itself', () => {
    assert.equal(prefixesShown(REPLY).at(-1), REPLY);
  });
});

describe('a reply split into blocks', () => {
  it('is every character of the reply, in order', () => {
    const content = 'First.\n\nSecond.\n\n\n\n- a\n- b\n\nThird.\n\n```js\nlet a;\n\nlet b;\n```\n\nEnd.';
    const blocks = splitMarkdownBlocks(content);

    assert.equal(blocks.map((block) => block.text).join(''), content);
    assert.deepEqual(blocks.map((block) => block.start), blocks.map((_, index) => blocks.slice(0, index).reduce((sum, block) => sum + block.text.length, 0)));
    assert.ok(blocks.length >= 3, 'paragraphs are blocks of their own');
  });

  it('keeps a block\'s start as text is added after it', () => {
    const before = splitMarkdownBlocks('First.\n\nSecond paragraph is');
    const after = splitMarkdownBlocks('First.\n\nSecond paragraph is longer now.\n\nThird.');

    assert.deepEqual(before.map((block) => block.start), [0, 8]);
    assert.deepEqual(after.map((block) => block.start).slice(0, 2), [0, 8]);
  });

  it('is nothing for an empty reply', () => {
    assert.deepEqual(splitMarkdownBlocks(''), []);
  });
});
