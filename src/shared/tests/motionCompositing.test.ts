import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The shared motion in src/index.css has to stay on the compositor in every
 * engine, or a menu opens at a lower frame rate than the fades around it.
 * These read the stylesheet, since no test DOM runs animations.
 */
const css = readFileSync('src/index.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('shared motion stays compositor-friendly', () => {
  it('eases with curves Core Animation can run, never linear()', () => {
    // WebKit runs an animation eased with linear() on the main thread.
    expect(css).not.toMatch(/\blinear\(/);
    expect(css).toMatch(/--motion-spring:\s*cubic-bezier\(/);
  });

  it('fades a menu in with its own curve, beside the spring that scales it', () => {
    const popover = /\.motion-popover \{([^}]*)\}/.exec(css)?.[1] ?? '';
    // Half the spring's time: seven frames at 60 Hz, done as the spring lands.
    expect(popover).toMatch(/motion-popover-in var\(--motion-base\) var\(--motion-spring\) backwards,\s*motion-fade calc\(var\(--motion-base\) \/ 2\) ease-out backwards/);

    // A fade inside the spring's keyframes is eased by the spring, and is over in three frames.
    const growth = /@keyframes motion-popover-in \{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? '';
    expect(growth).toMatch(/scale:/);
    expect(growth).not.toMatch(/opacity/);
  });

  it('animates only transforms and opacity in the surfaces’ keyframes', () => {
    const surfaceKeyframes = [...css.matchAll(/@keyframes (motion-[\w-]+) \{([\s\S]*?\})\s*\}/g)];
    expect(surfaceKeyframes.length).toBeGreaterThan(5);
    for (const [, name, body] of surfaceKeyframes) {
      const properties = [...body.matchAll(/([a-z-]+):/g)].map((match) => match[1]);
      for (const property of properties) {
        expect(['opacity', 'scale', 'translate', 'transform'], `${name} animates ${property}`).toContain(property);
      }
    }
  });
});
