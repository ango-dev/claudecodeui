import { describe, expect, it } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';

const renderRow = (getArrivalElapsedMs?: (rowIndex: number) => number | null) => {
  const { container } = render(
    <LazyMessageRow
      lazyRows={null}
      timestamp="2026-01-01T00:00:00.000Z"
      initiallyNearViewport
      getArrivalElapsedMs={getArrivalElapsedMs}
      rowIndex={4}
    >
      <p>hello</p>
    </LazyMessageRow>,
  );
  return container.firstElementChild as HTMLElement;
};

describe('LazyMessageRow enter animation', () => {
  it('leaves history rows without the enter class', () => {
    expect(renderRow().classList.contains('motion-rise')).toBe(false);
    expect(renderRow(() => null).classList.contains('motion-rise')).toBe(false);
  });

  it('animates a newly arrived row and drops the class when the animation ends', () => {
    const asked: number[] = [];
    const row = renderRow((rowIndex) => {
      asked.push(rowIndex);
      return 0;
    });

    expect(asked).toEqual([4]);
    expect(row.classList.contains('motion-rise')).toBe(true);
    expect(row.style.animationDelay).toBe('');

    // A spinner inside the row finishing must not end the row's own animation.
    fireEvent.animationEnd(row.querySelector('p') as HTMLElement);
    expect(row.classList.contains('motion-rise')).toBe(true);

    fireEvent.animationEnd(row);
    expect(row.classList.contains('motion-rise')).toBe(false);
  });

  it('resumes part-way through for a row remounted mid-animation', () => {
    const row = renderRow(() => 120);

    expect(row.classList.contains('motion-rise')).toBe(true);
    expect(row.style.animationDelay).toBe('-120ms');

    fireEvent.animationEnd(row);
    expect(row.style.animationDelay).toBe('');
  });
});
