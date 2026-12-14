import type rehypeKatex from 'rehype-katex';

/*
 * KaTeX and its stylesheet are ~80 KB gzipped and almost no message has math,
 * so they load the first time a message with a math delimiter renders. Until
 * then that message shows its source text, the way a mermaid block does.
 */

let loadedMathPlugin: typeof rehypeKatex | null = null;
let mathRendererLoad: Promise<void> | null = null;

/** The rehype-katex plugin once loadMathRenderer has finished, else null. Read by Markdown on each render. */
export function getLoadedMathPlugin(): typeof rehypeKatex | null {
  return loadedMathPlugin;
}

/**
 * Loads rehype-katex and the KaTeX stylesheet once for the whole page and
 * resolves when math can render. Used by Markdown when a message first needs
 * it, and by the transcript HTML export, whose static render cannot wait for a
 * re-render and whose copied styles must already include KaTeX's.
 */
export function loadMathRenderer(): Promise<void> {
  mathRendererLoad ??= Promise.all([import('rehype-katex'), import('katex/dist/katex.min.css')])
    .then(([rehypeKatexModule]) => {
      loadedMathPlugin = rehypeKatexModule.default;
    })
    .catch((error: unknown) => {
      // Let the next math message try again rather than caching the failure.
      mathRendererLoad = null;
      throw error;
    });
  return mathRendererLoad;
}
