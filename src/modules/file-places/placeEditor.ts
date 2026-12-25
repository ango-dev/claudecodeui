/**
 * The text editor and the Markdown preview, built as a file of their own
 * (dist/editor.js) and loaded the first time a file is opened: they are many
 * times the size of the rest. Set up like the editor of CloudCLI's Files tab.
 */

import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { yaml } from '@codemirror/lang-yaml';
import {
  LanguageSupport, StreamLanguage, bracketMatching, defaultHighlightStyle, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting,
} from '@codemirror/language';
import type { Language } from '@codemirror/language';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { goToNextChunk, unifiedMergeView } from '@codemirror/merge';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Text } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers,
} from '@codemirror/view';
import { classHighlighter, highlightCode } from '@lezer/highlight';
import MarkdownIt from 'markdown-it';

import type { EditorPreferences } from '@/modules/file-places/editorPreferences';

function languageOf(name: string): Language | LanguageSupport | null {
  const lower = name.toLowerCase();
  if (/^dockerfile|\.dockerfile$/.test(lower)) return StreamLanguage.define(dockerFile);
  if (/^\.env/.test(lower)) return StreamLanguage.define(properties);
  if (/^\.(bash|zsh|profile)/.test(lower)) return StreamLanguage.define(shell);
  switch (lower.split('.').pop()) {
    case 'js': case 'jsx': case 'mjs': case 'cjs': case 'javascript': return javascript({ jsx: true });
    case 'ts': case 'tsx': case 'mts': case 'cts': case 'typescript': return javascript({ jsx: true, typescript: true });
    case 'json': case 'jsonc': return json();
    case 'css': case 'scss': case 'less': return css();
    case 'html': case 'htm': case 'vue': case 'svg': case 'xml': return html();
    case 'md': case 'markdown': return markdown();
    case 'py': case 'python': return python();
    case 'yml': case 'yaml': return yaml();
    case 'sh': case 'bash': case 'zsh': case 'shell': return StreamLanguage.define(shell);
    case 'toml': return StreamLanguage.define(toml);
    case 'ini': case 'cfg': case 'service': case 'properties': case 'env': return StreamLanguage.define(properties);
    case 'conf': return StreamLanguage.define(nginx);
    default: return null;
  }
}

export type EditorLook = EditorPreferences & { isDark: boolean };

export type Editor = {
  text(): string;
  find(): void;
  focus(): void;
  setLook(look: EditorLook): void;
  /** Marks what differs from another version, each change with a button that takes that version's; null stops. */
  compareWith(other: string | null): void;
  destroy(): void;
};

export function createEditor({ parent, name, text, look, onChange }: {
  parent: HTMLElement; name: string; text: string; look: EditorLook; onChange: () => void;
}): Editor {
  // Line ends are kept as they are: a file wholly in the Windows style is
  // edited in it, and a stray one in any other file stays where it is.
  const isWindows = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  const lineEnd = isWindows ? '\r\n' : '\n';
  const [appearance, comparison] = [new Compartment(), new Compartment()];

  const appearanceOf = ({ isDark, wordWrap, lineNumbers: numbers, fontSize }: EditorLook): Extension => [
    isDark ? oneDark : [EditorView.theme({ '&': { backgroundColor: '#fff' } }), syntaxHighlighting(defaultHighlightStyle, { fallback: true })],
    numbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
    foldGutter(),
    wordWrap ? EditorView.lineWrapping : [],
    EditorView.theme({ '&': { fontSize: `${fontSize}px`, height: '100%' }, '&.cm-focused': { outline: 'none' } }),
  ];

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: Text.of(text.split(lineEnd)),
      extensions: [
        EditorState.lineSeparator.of(lineEnd),
        appearance.of(appearanceOf(look)),
        comparison.of([]),
        highlightSpecialChars(), history(), drawSelection(), indentOnInput(), bracketMatching(), closeBrackets(), autocompletion(),
        highlightActiveLine(), highlightSelectionMatches(), search({ top: true }), languageOf(name) ?? [],
        EditorView.contentAttributes.of({ autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': `Contents of ${name}` }),
        keymap.of([
          ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab,
        ]),
        EditorView.updateListener.of((update) => { if (update.docChanged) onChange(); }),
      ],
    }),
  });

  return {
    text: () => view.state.sliceDoc(),
    find: () => { openSearchPanel(view); },
    focus: () => view.focus(),
    setLook: (next) => view.dispatch({ effects: appearance.reconfigure(appearanceOf(next)) }),
    compareWith: (other) => {
      view.dispatch({
        effects: comparison.reconfigure(other === null ? [] : unifiedMergeView({
          // Read with this file's line ends, or every line would differ by them.
          original: Text.of(other.split(/\r?\n/)), highlightChanges: true, gutter: true,
          mergeControls: (kind, action) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'sx-merge';
            button.textContent = kind === 'reject' ? 'Use theirs' : 'Keep mine';
            button.addEventListener('mousedown', action);
            return button;
          },
        })),
      });
      if (other !== null) goToNextChunk(view);
    },
    destroy: () => view.destroy(),
  };
}

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Code as marked-up text; every piece of it escaped. */
function paintCode(code: string, language: string): string {
  const found = languageOf(language ? `x.${language}` : '');
  if (!found) return escapeHtml(code);
  const { parser } = found instanceof LanguageSupport ? found.language : found;
  let painted = '';
  highlightCode(code, parser.parse(code), classHighlighter,
    (text, classes) => { painted += classes ? `<span class="${escapeHtml(classes)}">${escapeHtml(text)}</span>` : escapeHtml(text); },
    () => { painted += '\n'; });
  return painted;
}

/**
 * Renders Markdown for reading. The file can come from anywhere, so HTML in it
 * is shown as text (`html: false`), and markdown-it refuses `javascript:`,
 * `vbscript:`, `file:` and all but plain image `data:` addresses.
 */
const reader = new MarkdownIt({ html: false, linkify: true, highlight: paintCode });
reader.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return self.renderToken(tokens, index, options);
};
reader.renderer.rules.table_open = () => '<div class="sx-table"><table>';
reader.renderer.rules.table_close = () => '</table></div>';

export const renderMarkdown = (text: string): string => reader.render(text);
