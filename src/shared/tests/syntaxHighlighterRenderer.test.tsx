import assert from 'node:assert/strict';

import { renderToStaticMarkup } from 'react-dom/server';
import { PrismLight } from 'react-syntax-highlighter';
import { test } from 'vitest';

import { SyntaxHighlighter, warmPrismDark, warmPrismLight } from '@/shared/syntaxHighlighter';

/**
 * SyntaxHighlighter caches each token's style instead of letting the library
 * recompute it per token. The markup must stay exactly PrismLight's, for every
 * theme and for languages with nested tokens (JSX tags, template strings).
 * Importing the module registers the languages on PrismLight itself, so both
 * sides highlight with the same grammars.
 */

const SAMPLES: Array<[string, string]> = [
  ['tsx', 'export function f<T>(x: T): JSX.Element {\n  const s = `a ${x} b`;\n  return <div className="a" onClick={() => g(1)}>{s}</div>;\n}\n'],
  ['python', 'def f(x: int) -> str:\n    """doc"""\n    return f"{x!r}"  # comment\n'],
  ['bash', 'for f in *.ts; do echo "$f" | sed -e \'s/a/b/\'; done\n'],
  ['json', '{"a": [1, 2.5, true, null], "b": {"c": "d"}}'],
  ['diff', '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n'],
  ['css', '.a > .b:hover { color: #fff; margin: 0 auto !important; }'],
  ['text', 'plain text with no grammar'],
  ['not-a-language', 'falls back to plain text'],
];

const THEMES = [['light', warmPrismLight], ['dark', warmPrismDark]] as const;

for (const [themeName, theme] of THEMES) {
  for (const [language, code] of SAMPLES) {
    test(`${language} in the ${themeName} theme renders exactly as PrismLight does`, () => {
      const props = { language, style: theme, customStyle: { margin: 0 }, codeTagProps: { style: { background: 'transparent' } } };
      const expected = renderToStaticMarkup(<PrismLight {...props}>{code}</PrismLight>);
      // Twice: the second render reads every token from the cache.
      assert.equal(renderToStaticMarkup(<SyntaxHighlighter {...props}>{code}</SyntaxHighlighter>), expected);
      assert.equal(renderToStaticMarkup(<SyntaxHighlighter {...props}>{code}</SyntaxHighlighter>), expected);
    });
  }
}

test('class-name output (useInlineStyles off) is unchanged too', () => {
  const [, code] = SAMPLES[0];
  const props = { language: 'tsx', style: warmPrismLight, useInlineStyles: false };
  assert.equal(
    renderToStaticMarkup(<SyntaxHighlighter {...props}>{code}</SyntaxHighlighter>),
    renderToStaticMarkup(<PrismLight {...props}>{code}</PrismLight>),
  );
});
