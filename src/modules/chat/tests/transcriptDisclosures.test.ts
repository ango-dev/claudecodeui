import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Every disclosure in the transcript opens and closes through one primitive,
 * the shared DisclosureBody (directly, through the shared Collapsible, or
 * through chat's TranscriptDetails), so none of them snaps while the others
 * animate, and none grows its height frame by frame (which lays out the whole
 * transcript on the main thread; see "Disclosures in the flow" in
 * src/index.css). These read the sources, since what is guarded is how each
 * one is built.
 */
const TRANSCRIPT_DIRECTORIES = ['src/modules/chat/transcript', 'src/modules/chat/tools'];
/** Part of the chat's flow though it lives with the composer: a tool awaiting approval. */
const EXTRA_FILES = ['src/modules/chat/composer/PermissionRequestsBanner.tsx'];

function listSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'tests' ? [] : listSources(path);
    }
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

const sources = [...TRANSCRIPT_DIRECTORIES.flatMap(listSources), ...EXTRA_FILES].map((path) => ({
  path,
  // Comments may name what is not allowed; only code counts.
  code: readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
}));

/** What a disclosure's body may be built on. */
const SHARED_DISCLOSURE = /<DisclosureBody\b|<CollapsibleContent\b|<ReasoningContent\b|<TranscriptDetails\b|<CollapsibleSection\b|<CollapsibleDisplay\b/;
/** Menus and popovers have their own shared motion (PopoverSurface). */
const POPOVER = /<PopoverSurface\b|<ActionMenu\b/;

describe('transcript disclosures share one motion', () => {
  it('finds the transcript’s sources', () => {
    expect(sources.length).toBeGreaterThan(20);
  });

  it('builds every toggled body on the shared disclosure primitive', () => {
    const toggles = sources.filter(({ code }) => /aria-expanded=|<CollapsibleTrigger\b/.test(code) && !POPOVER.test(code));
    expect(toggles.map(({ path }) => path)).toEqual(expect.arrayContaining([
      'src/modules/chat/transcript/ToolGroupContainer.tsx',
      'src/modules/chat/tools/BashCommandDisplay.tsx',
      'src/modules/chat/tools/SubagentPanel.tsx',
    ]));
    for (const { path, code } of toggles) {
      expect(code, `${path} toggles a body it does not build on DisclosureBody`).toMatch(SHARED_DISCLOSURE);
    }
  });

  it('uses no native <details> on screen, which snaps and cannot fade out', () => {
    for (const { path, code } of sources) {
      if (path.endsWith('/TranscriptDetails.tsx')) {
        continue;
      }
      expect(code, `${path} renders a native <details>`).not.toMatch(/<details\b/);
    }
  });

  it('has no one-off reveal animations, and none that animates a height', () => {
    for (const { path, code } of sources) {
      expect(code, `${path} animates a reveal of its own`).not.toMatch(/settings-content-enter|motion-collapse|grid-rows-\[0fr\]|transition-\[(grid-template-rows|height|max-height)\]/);
    }
  });

  it('builds the shared Collapsible’s body on DisclosureBody', () => {
    const collapsible = readFileSync('src/shared/ui/Collapsible.tsx', 'utf8');
    expect(collapsible).toMatch(/<DisclosureBody\b[\s\S]*keepMounted/);
    expect(collapsible).not.toMatch(/grid-template-rows|grid-rows-/);
  });

  it('moves a disclosure by keyframes only, never by a transition of its layout', () => {
    const css = readFileSync('src/index.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]*\.motion-disclosure[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(3);
    for (const [, selector, body] of rules) {
      expect(body, selector.trim()).not.toMatch(/transition|height|grid/);
    }
    expect(css).toMatch(/@keyframes motion-disclosure-in\b/);
    expect(css).toMatch(/@keyframes motion-disclosure-out\b/);
  });
});
