import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Every menu, dropdown, listbox and context menu opens on the one path that
 * WebKit keeps on the compositor: the shared PopoverSurface (directly, through
 * the chat composer's ComposerMenuSurface, or through ActionMenu), which grows
 * in with `.motion-popover`. On that path the surface element carries nothing
 * else that animates or samples the page behind it: WebKit runs all of an
 * element's animations on the main thread if any one of them cannot run on
 * the compositor, and a backdrop blur on a surface that scales is re-sampled
 * on every frame. These read the source, since the test DOM runs no
 * animations.
 */

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      return name === 'tests' ? [] : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const files = sourceFiles('src').map((path) => ({ path, source: readFileSync(path, 'utf8') }));

/** The props of each `<Tag …>` opening tag, skipping `=>` and anything inside braces. */
function openingTags(source: string, tag: string): string[] {
  const tags: string[] = [];
  const pattern = new RegExp(`<${tag}\\b`, 'g');
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    let depth = 0;
    let index = match.index + match[0].length;
    for (; index < source.length; index += 1) {
      const character = source[index];
      if (character === '{') depth += 1;
      else if (character === '}') depth -= 1;
      else if (character === '>' && depth === 0 && source[index - 1] !== '=') break;
    }
    tags.push(source.slice(match.index, index));
  }
  return tags;
}

const SURFACE_TAGS = ['PopoverSurface', 'ComposerMenuSurface'];

describe('dropdown surfaces', () => {
  it('builds every menu, listbox and context menu on the shared PopoverSurface', () => {
    const menuFiles = files.filter(({ source }) => /\srole="(menu|listbox)"/.test(source));
    expect(menuFiles.length).toBeGreaterThan(5);
    for (const { path, source } of menuFiles) {
      expect(/\b(PopoverSurface|ComposerMenuSurface)\b/.test(source), `${path} renders a menu without PopoverSurface`).toBe(true);
    }
  });

  it('applies `motion-popover` only through PopoverSurface', () => {
    for (const { path, source } of files) {
      if (path.endsWith(join('shared', 'ui', 'Popover.tsx'))) continue;
      const classStrings = source.match(/className=(?:"[^"]*"|\{[^}]*\})/g) ?? [];
      for (const classString of classStrings) {
        expect(classString, `${path} sets motion-popover itself`).not.toMatch(/\bmotion-popover\b/);
      }
    }
  });

  it('puts no transition, animation, will-change or backdrop blur on a surface itself', () => {
    let surfaces = 0;
    for (const { path, source } of files) {
      const classLists = [
        ...SURFACE_TAGS.flatMap((tag) => openingTags(source, tag)),
        // ActionMenu hands this to its PopoverSurface.
        ...(source.match(/menuClassName=(?:"[^"]*"|\{[^}]*\})/g) ?? []),
      ];
      for (const classList of classLists) {
        surfaces += 1;
        expect(classList, `${path}: ${classList.slice(0, 80)}`).not.toMatch(/\b(transition(-[\w[\]-]+)?|animate-[\w-]+|will-change-[\w-]+|backdrop-blur(?!-none)[\w-]*)\b/);
      }
    }
    expect(surfaces).toBeGreaterThan(10);
  });

  it('frosts a surface that moves in only once it has landed', () => {
    let frosted = 0;
    for (const { path, source } of files) {
      const classStrings = [
        ...(source.match(/className=(?:"[^"]*"|\{`[^`]*`\})/g) ?? []).filter((classString) => /\bmotion-(dialog|popover|toast|rise|chip)\b/.test(classString)),
        // DialogContent adds `motion-dialog` itself.
        ...openingTags(source, 'DialogContent'),
      ];
      for (const classString of classStrings) {
        if (!/\bbackdrop-blur(?!-none)/.test(classString)) {
          continue;
        }
        frosted += 1;
        expect(classString, `${path} blurs a surface while it moves in`).toMatch(/\bmotion-glass\b/);
        expect(source, `${path} never marks its frosted surface settled`).toMatch(/onAnimationEnd=\{markMotionSettled\}/);
      }
    }
    // The auth and onboarding cards and the command-result dialog.
    expect(frosted).toBeGreaterThanOrEqual(3);
  });
});
