import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import PastedTextAttachment from '@/modules/chat/composer/PastedTextAttachment';
import type { AttachmentUploadState } from '@/shared/types';

/**
 * Each composer attachment shows its upload while a send runs it: nothing for
 * the first 150 ms (most uploads are done by then, and a ring that flashes
 * reads as a glitch), then a spinning ring until the browser reports
 * progress, a filling ring, a check that fades once stored, or a red ring
 * with a retry button when it failed.
 */

const RING_CIRCUMFERENCE = 2 * Math.PI * 15;
const image = new File(['png'], 'shot.png', { type: 'image/png' });
const pdf = new File(['%PDF'], 'report.pdf', { type: 'application/pdf' });

type Chip = 'image' | 'file' | 'pasted';

const renderChip = (chip: Chip, upload: AttachmentUploadState | undefined, onRetryUpload = vi.fn()) => {
  const element = (state: AttachmentUploadState | undefined) => {
    if (chip === 'pasted') {
      return (
        <PastedTextAttachment
          text="A long paste"
          fileName="Pasted text.txt"
          onChange={() => undefined}
          onRemove={() => undefined}
          upload={state}
          onRetryUpload={onRetryUpload}
        />
      );
    }
    return (
      <ComposerAttachment
        file={chip === 'image' ? image : pdf}
        onRemove={() => undefined}
        upload={state}
        onRetryUpload={onRetryUpload}
      />
    );
  };
  const view = render(element(upload));
  return {
    onRetryUpload,
    update: (next: AttachmentUploadState | undefined) => view.rerender(element(next)),
  };
};

const ringStatus = () => document.querySelector('[data-upload-status]')?.getAttribute('data-upload-status');
const ringArc = () => document.querySelectorAll('[data-upload-ring] circle')[1] as SVGCircleElement | undefined;
const filledShare = () => 1 - Number(ringArc()?.getAttribute('stroke-dashoffset')) / RING_CIRCUMFERENCE;
const passRevealDelay = () => act(() => { vi.advanceTimersByTime(150); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: () => 'blob:preview',
    revokeObjectURL: () => undefined,
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each<Chip>(['image', 'file', 'pasted'])('the %s chip\'s upload ring', (chip) => {
  it('shows nothing while the attachment is not being sent', () => {
    renderChip(chip, undefined);
    expect(ringStatus()).toBe('hidden');
    expect(document.querySelector('[data-upload-ring]')).toBeNull();
    expect(document.querySelector('.opacity-50')).toBeNull();
  });

  it('waits 150 ms, then spins until progress is known, without spinning for reduced motion', () => {
    renderChip(chip, { status: 'uploading', progress: null });
    act(() => { vi.advanceTimersByTime(149); });
    expect(ringStatus()).toBe('hidden');
    act(() => { vi.advanceTimersByTime(1); });

    expect(ringStatus()).toBe('uploading');
    const ring = document.querySelector('[data-upload-ring]') as SVGElement;
    expect(ring.getAttribute('data-upload-ring')).toBe('indeterminate');
    // Spins only under `prefers-reduced-motion: no-preference`; otherwise a static arc.
    expect(ring.classList).toContain('motion-safe:animate-spin');
    expect(ring.classList).not.toContain('animate-spin');
    expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
    // The preview underneath is dimmed while it uploads.
    expect(document.querySelector('[data-upload-status] > .opacity-50')).not.toBeNull();
  });

  it.each([0, 40, 99])('fills to %i%% as the upload reports progress', (progress) => {
    renderChip(chip, { status: 'uploading', progress });
    passRevealDelay();

    const ring = document.querySelector('[data-upload-ring]') as SVGElement;
    expect(ring.getAttribute('data-upload-ring')).toBe('determinate');
    expect(ring.classList).not.toContain('motion-safe:animate-spin');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(progress));
    expect(filledShare()).toBeCloseTo(progress / 100);
  });

  it('keeps moving at 100% while the server has yet to answer, rather than looking stuck', () => {
    renderChip(chip, { status: 'uploading', progress: 100 });
    passRevealDelay();

    const ring = document.querySelector('[data-upload-ring]') as SVGElement;
    expect(ring.getAttribute('data-upload-ring')).toBe('finishing');
    expect(ring.classList).toContain('motion-safe:animate-spin');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    expect(document.querySelector('.motion-upload-done')).toBeNull();
  });

  it('ends a shown ring with a check that fades out, and lifts the dim', () => {
    const { update } = renderChip(chip, { status: 'uploading', progress: 70 });
    passRevealDelay();
    update({ status: 'done' });

    expect(ringStatus()).toBe('done');
    expect(document.querySelector('.motion-upload-done')).not.toBeNull();
    expect(filledShare()).toBeCloseTo(1);
    expect(document.querySelector('[data-upload-status] > .opacity-50')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('never shows a ring (or its check) for an upload done within 150 ms', () => {
    const { update } = renderChip(chip, { status: 'uploading', progress: null });
    act(() => { vi.advanceTimersByTime(100); });
    update({ status: 'uploading', progress: 100 });
    update({ status: 'done' });
    act(() => { vi.advanceTimersByTime(500); });
    expect(ringStatus()).toBe('hidden');
    expect(document.querySelector('[data-upload-ring]')).toBeNull();
  });

  it('shows a failure at once, as a red ring with a retry button that says why', () => {
    const { onRetryUpload } = renderChip(chip, { status: 'failed', message: 'Disk full. Reference: abc' });
    expect(ringStatus()).toBe('failed');
    expect(document.querySelector('.text-destructive [data-upload-ring]')).not.toBeNull();
    expect(filledShare()).toBeCloseTo(1);

    const name = chip === 'pasted' ? 'Pasted text.txt' : chip === 'image' ? 'shot.png' : 'report.pdf';
    const retry = screen.getByRole('button', { name: `Retry uploading ${name}` });
    expect(retry.getAttribute('title')).toContain('Disk full. Reference: abc');
    fireEvent.click(retry);
    expect(onRetryUpload).toHaveBeenCalledTimes(1);
    // The chip's own remove control stays alongside.
    expect(screen.getByRole('button', { name: chip === 'pasted' ? 'Remove pasted text' : `Remove ${name}` })).toBeTruthy();
  });

  it('waits out the delay again for the next upload once idle', () => {
    const { update } = renderChip(chip, { status: 'uploading', progress: 10 });
    passRevealDelay();
    update(undefined);
    update({ status: 'uploading', progress: 10 });
    expect(ringStatus()).toBe('hidden');
    passRevealDelay();
    expect(ringStatus()).toBe('uploading');
  });
});
