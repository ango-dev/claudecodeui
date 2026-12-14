import * as React from 'react';

import { cn } from '@/shared/utils';
import { useExitMotion } from '@/shared/hooks/useExitMotion';

type ModalOverlayProps = React.HTMLAttributes<HTMLDivElement> & {
  /**
   * Where the dimming is drawn. `self` (the default): on this layer, which then
   * fades as a whole. `child`: on an element inside it, which must carry
   * `motion-backdrop`; the layer itself stays opaque so that a blurred
   * backdrop keeps blurring the page while it fades.
   */
  backdrop?: 'self' | 'child';
  /**
   * Off for a layer that takes over from another one already on screen (an
   * editor replacing its loading state): it must not dim the page a second
   * time. It still fades out.
   */
  fadeIn?: boolean;
};

/**
 * The full-screen layer of a modal that is not built on the shared Dialog: it
 * fades in with its backdrop and, when the modal closes, fades out while the
 * panel inside (marked `motion-dialog`) shrinks away; see src/index.css.
 * Layout, backdrop colour and dismissal stay with the caller, which must make
 * it `fixed`.
 *
 * Used by the browser-use, chat, code-editor, file-tree, git-panel, mcp,
 * prd-editor, project-creation-wizard, provider-auth, settings, sidebar,
 * task-master and version-upgrade modules for their modals and lightboxes.
 */
export const ModalOverlay = React.forwardRef<HTMLDivElement, ModalOverlayProps>(
  ({ className, backdrop = 'self', fadeIn = true, ...props }, ref) => {
    const exitRef = useExitMotion<HTMLDivElement>(ref);
    const motionClass = backdrop === 'child' ? 'motion-exit-parts' : fadeIn ? 'motion-backdrop' : 'motion-exit-fade';
    return <div ref={exitRef} className={cn(motionClass, className)} {...props} />;
  },
);
ModalOverlay.displayName = 'ModalOverlay';
