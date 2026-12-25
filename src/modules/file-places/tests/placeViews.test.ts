import assert from 'node:assert/strict';

import { test, vi } from 'vitest';

import { formatAge, formatMode, formatSize } from '@/modules/file-places/dom';
import { readEditorPreferences } from '@/modules/file-places/editorPreferences';
import { renderMarkdown } from '@/modules/file-places/placeEditor';

/** What the views make of a file: its preview, its editor settings and how its details are written. */

test('a Markdown preview runs nothing the file brings', () => {
  const html = renderMarkdown([
    '# Title', '<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '[a](javascript:alert(1))', '[b](JaVaScRiPt&#58;alert(1))',
    '![c](data:text/html;base64,PHNjcmlwdD4=)', '[d](vbscript:x)', '[e](https://example.com "\\" onclick=alert(1)")',
    '```js"><img/src=x>', 'const a = "<b>";', '```', '```js', 'const c = "<i>";', '```',
  ].join('\n\n'));
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<a href="https:\/\/example\.com"[^>]* rel="noopener noreferrer"/);
  // Every tag left is one that Markdown itself makes, with none of the file's attributes on it.
  const tags = [...html.matchAll(/<([a-z0-9]+)([^>]*)>/g)];
  assert.deepEqual([...new Set(tags.map(([, name]) => name))].sort(), ['a', 'code', 'h1', 'p', 'pre', 'span']);
  for (const [, , attributes] of tags) {
    const names = [...attributes.replace(/"[^"]*"/g, '""').matchAll(/([\w-]+)=/g)].map(([, name]) => name);
    assert.ok(names.every((name) => ['href', 'title', 'target', 'rel', 'class'].includes(name)), attributes);
  }
  assert.ok(!/href="\s*(javascript|vbscript|data)/i.test(html));
});

test('sizes, ages and permissions read as in the project\'s tree', () => {
  assert.deepEqual([0, 20, 1024, 1536, 1024 * 1024 - 1, 5 * 1024 ** 3].map(formatSize), ['0 B', '20 B', '1 KB', '1.5 KB', '1 MB', '5 GB']);
  assert.equal(formatMode(0o100754), 'rwxr-xr--');
  const minute = 60_000;
  assert.deepEqual([0, 5, 60, 180, 24 * 60, 29 * 24 * 60].map((minutes) => formatAge(Date.now() - minutes * minute)),
    ['just now', '5 min ago', '1 hour ago', '3 hours ago', '1 day ago', '29 days ago']);
});

test('the editor follows the settings of the project editor\'s', () => {
  let isTouch = false;
  vi.stubGlobal('matchMedia', () => ({ matches: isTouch }));
  const read = (stored: string) => {
    localStorage.setItem('user-preferences', stored);
    return readEditorPreferences();
  };
  const usual = { wordWrap: false, lineNumbers: true, fontSize: 12 };
  for (const stored of ['null', 'broken{', '{}', '{"codeEditorSettings":{"fontSize":"huge"}}']) assert.deepEqual(read(stored), usual);
  const set = JSON.stringify({ codeEditorSettings: { wordWrap: 'true', lineNumbers: false, fontSize: '14' } });
  assert.deepEqual(read(set), { wordWrap: true, lineNumbers: false, fontSize: 14 });
  isTouch = true;
  assert.equal(read(set).fontSize, 16);
  vi.unstubAllGlobals();
  localStorage.clear();
});
