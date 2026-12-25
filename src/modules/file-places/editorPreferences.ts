/**
 * How CloudCLI's own editor is set up (Settings > Appearance): the page keeps
 * a copy of the user's preferences in localStorage and announces changes.
 */

export type EditorPreferences = { wordWrap: boolean; lineNumbers: boolean; fontSize: number };

export function readEditorPreferences(): EditorPreferences {
  let stored: Record<string, unknown> = {};
  try {
    const all = JSON.parse(localStorage.getItem('user-preferences') ?? '{}') as { codeEditorSettings?: Record<string, unknown> } | null;
    stored = all?.codeEditorSettings ?? {};
  } catch { /* none, or private mode */ }
  const flag = (value: unknown, usual: boolean) => (value === undefined || value === null ? usual : value !== false && value !== 'false');
  const size = Number(stored.fontSize);
  const usable = Number.isFinite(size) && size >= 8 && size <= 40 ? size : 12;
  return {
    wordWrap: flag(stored.wordWrap, false),
    lineNumbers: flag(stored.lineNumbers, true),
    // Below 16px iOS zooms the page to whatever is being typed in.
    fontSize: matchMedia('(pointer: coarse)').matches ? Math.max(16, usable) : usable,
  };
}

export const isDarkPage = (): boolean => document.documentElement.classList.contains('dark');

/** Calls back when those, or the light or dark theme, change. */
export function watchAppearance(onChange: () => void): () => void {
  const theme = new MutationObserver(onChange);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('user-preferences:changed', onChange);
  return () => {
    theme.disconnect();
    window.removeEventListener('user-preferences:changed', onChange);
  };
}
