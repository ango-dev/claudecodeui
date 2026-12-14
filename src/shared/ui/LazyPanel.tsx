import { Suspense } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorBoundary } from 'react-error-boundary';
import type { FallbackProps } from 'react-error-boundary';

import { Button } from '@/shared/ui/Button';
import { ToastSurface } from '@/shared/ui/Toast';

/**
 * Messages the browsers give a dynamic import whose chunk could not be fetched
 * (Chromium, Safari, Firefox) and Vite's for a chunk's stylesheet.
 */
const CHUNK_LOAD_ERROR = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i;

const isChunkLoadError = (error: unknown): boolean =>
  error instanceof Error && CHUNK_LOAD_ERROR.test(error.message);

/**
 * A tab left open across a server update still names the previous build's
 * chunks, which are gone. The page is not reloaded for the user: a reload would
 * drop a running stream's live rows and the composer's attachments, so they
 * choose when. Any other error is not this boundary's to handle and goes on up.
 */
function ChunkLoadFallback({ error }: FallbackProps) {
  const { t } = useTranslation();
  if (!isChunkLoadError(error)) {
    throw error;
  }
  return (
    <ToastSurface role="alert" className="fixed inset-x-0 bottom-4 z-[100] flex justify-center px-4">
      <div className="flex max-w-md items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm text-foreground shadow-lg">
        <span>{t('misc.panelUpdated')}</span>
        <Button size="sm" onClick={() => window.location.reload()}>
          {t('misc.reloadPage')}
        </Button>
      </div>
    </ToastSurface>
  );
}

type LazyPanelProps = {
  children: ReactNode;
  /** What shows while the chunk loads; nothing by default. */
  fallback?: ReactNode;
};

/**
 * Wraps a React.lazy component: Suspense while its chunk loads, and a "reload
 * to update" notice if the chunk no longer exists on the server. Used by the
 * project-workspace, sidebar, auth, code-editor, task-master and provider-auth
 * modules around the panels they load on demand.
 */
export function LazyPanel({ children, fallback = null }: LazyPanelProps) {
  return (
    <ErrorBoundary FallbackComponent={ChunkLoadFallback}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  );
}
