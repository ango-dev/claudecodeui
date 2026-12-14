import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, RotateCwIcon } from 'lucide-react';

import { cn } from '@/shared/utils';
import type { AttachmentUploadState } from '@/shared/types';

/**
 * How long an upload runs before its ring appears. Most attachments (a pasted
 * text, a screenshot on a LAN) are up sooner, and a ring that appears and
 * goes again within a frame or two reads as a flicker, not as progress.
 */
const UPLOAD_RING_DELAY_MS = 150;

// The ring is drawn in a 36-unit box; a radius of 15 leaves room for the stroke.
const RING_RADIUS = 15;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
// The arc a ring spins with when the progress is not known, as a share of the circle.
const SPINNING_ARC = 0.25;

type AttachmentUploadRingProps = {
  upload: AttachmentUploadState | undefined;
  /** Names the attachment to assistive technology and in the failure's tooltip. */
  fileName: string;
  /**
   * `badge`: the ring sits on a small disc centred over the content (an image
   * thumbnail, a pasted-text card). `frame`: the ring is drawn around the
   * content itself (a file chip's icon tile).
   */
  variant: 'badge' | 'frame';
  /** Offered on a failed upload, beside the chip's own remove control. */
  onRetry?: () => void;
  children: ReactNode;
  className?: string;
};

type RingPhase = 'hidden' | 'uploading' | 'done' | 'failed';

/**
 * How an uploading ring is drawn: `indeterminate` before the browser reports
 * any progress, `determinate` while the file's bytes go out, and `finishing`
 * once all of them are out but the server has not answered yet. That last
 * wait is real and can last seconds: the browser counts bytes handed to the
 * connection's buffers, which on a fast link take megabytes the server is
 * still reading. A full ring that just sat there would look stuck.
 */
type RingStyle = 'indeterminate' | 'determinate' | 'finishing';

/**
 * Rendered by chat's ComposerAttachment and PastedTextAttachment around an
 * attachment's preview while a send uploads it: a progress ring (spinning
 * until the browser reports progress, then filling), a check that fades
 * once it is stored, or a red ring with a retry button when it failed. The
 * content under an unfinished upload is dimmed.
 */
export default function AttachmentUploadRing({
  upload,
  fileName,
  variant,
  onRetry,
  children,
  className,
}: AttachmentUploadRingProps) {
  const { t } = useTranslation('chat');
  // Whether this upload has run past UPLOAD_RING_DELAY_MS, so its ring shows.
  // It stays set once the upload is done, so the check that ends a shown ring
  // plays, while a quicker upload finishes with no ring (and no check) at all.
  const [revealed, setRevealed] = useState(false);
  const isUploading = upload?.status === 'uploading';
  const hasUpload = upload !== undefined;

  // The attachment is idle again: its next upload waits out the delay too.
  // Adjusted while rendering, so a stale ring never paints for a frame.
  if (!hasUpload && revealed) {
    setRevealed(false);
  }

  useEffect(() => {
    if (!isUploading || revealed) {
      return;
    }
    const timer = window.setTimeout(() => setRevealed(true), UPLOAD_RING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isUploading, revealed]);

  let phase: RingPhase = 'hidden';
  if (upload?.status === 'failed') {
    // A failure always shows: it needs the user to retry or remove it.
    phase = 'failed';
  } else if (upload && revealed) {
    phase = upload.status;
  }

  const progress = upload?.status === 'uploading' ? upload.progress : null;
  let ringStyle: RingStyle = 'determinate';
  if (phase === 'uploading' && progress === null) {
    ringStyle = 'indeterminate';
  } else if (phase === 'uploading' && progress === 100) {
    ringStyle = 'finishing';
  }
  const isSpinning = ringStyle !== 'determinate';
  const isIndeterminate = ringStyle === 'indeterminate';
  let filled = 1;
  if (isSpinning) {
    filled = SPINNING_ARC;
  } else if (phase === 'uploading') {
    filled = (progress ?? 0) / 100;
  }
  const failureMessage = upload?.status === 'failed' ? upload.message : '';
  const ringLabel = t('input.upload.uploading', { fileName, defaultValue: 'Uploading {{fileName}}' });
  const retryLabel = t('input.upload.retry', { fileName, defaultValue: 'Retry uploading {{fileName}}' });

  return (
    <div className={cn('relative', className)} data-upload-status={phase}>
      <div
        className={cn(
          'h-full w-full transition-opacity duration-[var(--motion-base)] ease-[var(--motion-ease)]',
          (phase === 'uploading' || phase === 'failed') && 'opacity-50',
        )}
      >
        {children}
      </div>
      {phase !== 'hidden' && (
        <div
          className={cn(
            'pointer-events-none absolute inset-0 flex items-center justify-center',
            phase === 'done' && 'motion-upload-done',
          )}
        >
          <div
            role={phase === 'uploading' ? 'progressbar' : undefined}
            aria-label={phase === 'uploading' ? ringLabel : undefined}
            aria-valuemin={phase === 'uploading' && !isIndeterminate ? 0 : undefined}
            aria-valuemax={phase === 'uploading' && !isIndeterminate ? 100 : undefined}
            aria-valuenow={phase === 'uploading' && !isIndeterminate ? progress ?? 0 : undefined}
            title={failureMessage || undefined}
            className={cn(
              'relative flex items-center justify-center rounded-full',
              variant === 'badge'
                ? 'h-9 w-9 bg-background/85 p-0.5 shadow-sm ring-1 ring-border/40 backdrop-blur-sm'
                : 'h-full w-full',
              phase === 'failed' ? 'text-destructive' : 'text-primary',
            )}
          >
            <svg
              viewBox="0 0 36 36"
              aria-hidden
              data-upload-ring={ringStyle}
              className={cn(
                'h-full w-full -rotate-90',
                // Reduced motion: no spin, the arc just sits there (the global
                // reduced-motion rule would also stop it after one frame).
                isSpinning && 'motion-safe:animate-spin',
              )}
            >
              <circle
                cx="18"
                cy="18"
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                className={ringStyle === 'finishing' ? 'opacity-40' : 'opacity-25'}
              />
              <circle
                cx="18"
                cy="18"
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={RING_CIRCUMFERENCE * (1 - filled)}
                className="transition-[stroke-dashoffset] duration-[var(--motion-base)] ease-[var(--motion-ease)]"
              />
            </svg>
            {phase === 'done' && (
              <CheckIcon className="absolute h-3.5 w-3.5" strokeWidth={3} aria-hidden />
            )}
          </div>
          {phase === 'failed' && (
            <button
              type="button"
              onClick={onRetry}
              disabled={!onRetry}
              aria-label={retryLabel}
              title={failureMessage ? `${failureMessage}\n${retryLabel}` : retryLabel}
              className={cn(
                'pointer-events-auto absolute flex h-7 w-7 items-center justify-center rounded-full text-destructive transition-colors hover:bg-destructive hover:text-destructive-foreground focus:outline-none focus:ring-2 focus:ring-destructive/50 disabled:cursor-default',
                // A badge's disc is already under it; a frame's icon is not.
                variant === 'frame' && 'bg-background shadow-sm',
              )}
            >
              <RotateCwIcon className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
