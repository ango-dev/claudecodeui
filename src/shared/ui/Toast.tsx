import * as React from 'react';

import { cn } from '@/shared/utils';
import { useExitMotion } from '@/shared/hooks/useExitMotion';

/**
 * The animated shell of a toast: it rises into its corner and sinks away when
 * dismissed (see `.motion-toast` in src/index.css). Placement, colour and
 * timing stay with the caller, which must make it `fixed`.
 *
 * Used by the file-tree and task-master modules for their operation notices
 * and by the shared LazyPanel for its "reload the page" notice.
 */
export const ToastSurface = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => {
    const exitRef = useExitMotion<HTMLDivElement>(ref);
    return <div ref={exitRef} className={cn('motion-toast', className)} {...props} />;
  },
);
ToastSurface.displayName = 'ToastSurface';
