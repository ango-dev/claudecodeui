import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import FileContextMenu from '@/modules/file-tree/FileContextMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

/**
 * The right-click menu of a file row opens in a portal on <body>, on the
 * shared PopoverSurface, as every other context menu does: rendered in the
 * row, it was a descendant of the tree's scroll container while it grew in.
 */
describe('FileContextMenu', () => {
  it('opens outside the tree, as a shared popover surface', () => {
    const { container } = render(
      <div data-testid="tree" style={{ overflow: 'auto' }}>
        <FileContextMenu item={{ name: 'a.ts', type: 'file', path: '/p/a.ts' }}>
          <div>a.ts</div>
        </FileContextMenu>
      </div>,
    );

    fireEvent.contextMenu(screen.getByText('a.ts'), { clientX: 20, clientY: 30 });

    const menu = screen.getByRole('menu');
    expect(container.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.classList.contains('motion-popover')).toBe(true);
    expect(menu.style.left).toBe('20px');
    expect(menu.style.top).toBe('30px');
  });
});
