import { useEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { attachImageZoom } from '@/shared/ui/imageZoom';
import type { ImageZoom } from '@/shared/ui/imageZoom';

type ZoomableImageProps = {
  src: string;
  alt: string;
  /** The frame's size and place. It clips the picture, so it is also how far a zoomed one can spread. */
  className?: string;
  /** The picture's size and look while it is not zoomed. */
  imageClassName?: string;
};

const BUTTON_CLASS = 'flex h-9 min-w-9 items-center justify-center rounded-full px-2 transition-colors hover:bg-white/20 disabled:opacity-40 disabled:hover:bg-transparent touch:h-11 touch:min-w-11';

/**
 * A picture that can be zoomed and moved with fingers, a mouse or its
 * buttons (see attachImageZoom). A click beside the picture goes on to
 * whatever is around it, so a lightbox can close on it; one that ends a drag
 * does not. Used by the chat's image lightbox, the file tree's image viewer
 * and the code editor's preview.
 */
export function ZoomableImage({ src, alt, className, imageClassName }: ZoomableImageProps) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const zoomRef = useRef<ImageZoom | null>(null);
  const [scale, setScale] = useState(1);

  // Anew for another picture, which starts out whole.
  useEffect(() => {
    const zoom = attachImageZoom(frameRef.current!, imageRef.current!, setScale);
    zoomRef.current = zoom;
    return () => {
      zoom.destroy();
      setScale(1);
    };
  }, [src]);

  return (
    <div
      ref={frameRef}
      className={cn('relative flex select-none items-center justify-center overflow-hidden', className)}
      // React passes these on to where the lightbox was opened from, and the transcript would take them for its own scrolling.
      onWheel={(event) => event.stopPropagation()}
      onTouchMove={(event) => event.stopPropagation()}
    >
      <img
        ref={imageRef}
        src={src}
        alt={alt}
        onClick={(event) => event.stopPropagation()}
        className={cn('max-h-full max-w-full object-contain', imageClassName)}
      />
      <div
        role="group"
        aria-label={t('imageZoom.label', { defaultValue: 'Zoom' })}
        onClick={(event) => event.stopPropagation()}
        className="absolute bottom-[max(0.75rem,env(safe-area-inset-bottom,0px))] left-1/2 flex -translate-x-1/2 items-center rounded-full bg-black/70 text-xs font-medium text-white shadow-lg"
      >
        <button type="button" onClick={() => zoomRef.current?.zoomOut()} disabled={scale <= 1} aria-label={t('imageZoom.out', { defaultValue: 'Zoom out' })} className={BUTTON_CLASS}>
          <Minus className="h-4 w-4" />
        </button>
        <button type="button" onClick={() => zoomRef.current?.reset()} disabled={scale <= 1} aria-label={t('imageZoom.reset', { defaultValue: 'Show the whole picture' })} className={cn(BUTTON_CLASS, 'w-14 tabular-nums disabled:opacity-100')}>
          {Math.round(scale * 100)}%
        </button>
        <button type="button" onClick={() => zoomRef.current?.zoomIn()} aria-label={t('imageZoom.in', { defaultValue: 'Zoom in' })} className={BUTTON_CLASS}>
          <Plus className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
