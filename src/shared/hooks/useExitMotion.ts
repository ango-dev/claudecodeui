import { useCallback, useRef } from 'react';
import type { MutableRefObject, Ref, RefCallback } from 'react';

/** Marks the stand-in that plays a closed surface's exit; styled in src/index.css. */
const EXIT_ATTRIBUTE = 'data-motion-exit';

/**
 * The classes whose surfaces leave with an animation; each has a
 * `[data-motion-exit]` rule in src/index.css. A surface without one at the
 * moment it closes (the code editor while it is docked, not a modal) is not
 * animated out.
 */
const EXIT_CLASS_SELECTOR = '.motion-popover, .motion-backdrop, .motion-exit-fade, .motion-exit-parts, .motion-tooltip, .motion-toast';

/** Never keep a stand-in longer than this, whatever its animation reports. */
const EXIT_TIMEOUT_MS = 400;

/**
 * A surface closed this soon after it opened is still mostly transparent: it
 * just goes, instead of flashing to full opacity for the start of an exit.
 */
const ARRIVAL_MS = 160;

/**
 * What would make a stand-in count as a live surface: the Escape-layer markers
 * (see ESCAPE_LAYER_SELECTOR), roles and ids that scripts, labels and tests
 * look up, and anything a screen reader would announce.
 */
const LIVE_ATTRIBUTES = ['id', 'role', 'aria-modal', 'aria-label', 'aria-labelledby', 'data-escape-layer', 'data-testid', 'tabindex'];
const LIVE_SELECTOR = LIVE_ATTRIBUTES.map((name) => `[${name}]`).join(',');

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') {
    ref(value);
  } else if (ref) {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

function exitMotionIsAvailable() {
  return typeof window !== 'undefined'
    // Where no animations run (the test DOM), there is no exit to play.
    && typeof Element.prototype.getAnimations === 'function'
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** Where `element` sits under `surface`, as child indexes, so its copy can be found in a clone. */
function pathWithin(surface: Element, element: Element) {
  const path: number[] = [];
  let node = element;
  while (node !== surface) {
    const container = node.parentElement;
    if (!container) {
      return null;
    }
    path.unshift(Array.prototype.indexOf.call(container.children, node));
    node = container;
  }
  return path;
}

/**
 * Leaves a lifeless copy of a surface that React has just removed in its
 * place, for as long as its CSS exit animation takes.
 */
function playExit(surface: HTMLElement, parent: Node, nextSibling: Node | null, scrolled: Map<Element, [number, number]>) {
  const ghost = surface.cloneNode(true) as HTMLElement;
  ghost.setAttribute(EXIT_ATTRIBUTE, '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.setAttribute('inert', '');
  for (const element of [ghost, ...ghost.querySelectorAll(LIVE_SELECTOR)]) {
    for (const name of LIVE_ATTRIBUTES) {
      element.removeAttribute(name);
    }
  }

  parent.insertBefore(ghost, nextSibling && nextSibling.parentNode === parent ? nextSibling : null);

  // A clone starts scrolled to the top; put each list back where it was.
  for (const [scroller, [top, left]] of scrolled) {
    const path = pathWithin(surface, scroller);
    let target: Element | undefined = ghost;
    for (const index of path ?? []) {
      target = target?.children[index];
    }
    if (path && target) {
      target.scrollTop = top;
      target.scrollLeft = left;
    }
  }

  // Every stand-in has an exit animation of its own (the default is a fade),
  // so the end of that one is the end of the exit.
  const timeout = window.setTimeout(() => ghost.remove(), EXIT_TIMEOUT_MS);
  const removeWhenOwnAnimationEnds = (event: AnimationEvent) => {
    if (event.target === ghost) {
      window.clearTimeout(timeout);
      ghost.remove();
    }
  };
  ghost.addEventListener('animationend', removeWhenOwnAnimationEnds);
  ghost.addEventListener('animationcancel', removeWhenOwnAnimationEnds);
}

/**
 * Gives a transient surface (a menu, popover, dialog, toast) an exit animation
 * without keeping it mounted. Pass the returned callback as the surface's
 * `ref`; `forwardedRef` receives the element too.
 *
 * Closing stays as immediate as it was: React removes the surface in the same
 * commit, so focus, Escape layers, outside clicks and the chosen item's action
 * never wait. What animates out is an inert clone left in its place, which
 * the `[data-motion-exit]` rules in src/index.css fade and shrink, and which is
 * removed when its animation ends. It is skipped under reduced motion, where
 * no animations run (tests included), and when the surface's parent went away
 * with it.
 *
 * Nothing here reads layout or computed style: a close must not force the
 * page to be laid out in the middle of React's commit. Scroll positions are
 * therefore noted as they change, not measured at the end.
 *
 * Only for surfaces that are out of the flow (`fixed` or `absolute`): a clone
 * of anything else would hold its space for the length of the exit.
 *
 * Used by the shared PopoverSurface (and so ActionMenu), Dialog, ModalOverlay,
 * Tooltip and ToastSurface primitives, and by the code-editor module, whose
 * editor is a modal only some of the time.
 */
export function useExitMotion<T extends HTMLElement>(forwardedRef?: Ref<T>): RefCallback<T> {
  const surfaceRef = useRef<T | null>(null);
  const attachedAtRef = useRef(0);
  // The surface's scrolled descendants and their offsets, kept up to date by
  // a scroll listener so that closing does not have to measure them.
  const scrolledRef = useRef(new Map<Element, [number, number]>());
  const stopScrollTrackingRef = useRef<(() => void) | null>(null);

  return useCallback((node: T | null) => {
    const surface = surfaceRef.current;
    surfaceRef.current = node;
    assignRef(forwardedRef, node);

    if (node) {
      attachedAtRef.current = performance.now();
      const scrolled = new Map<Element, [number, number]>();
      scrolledRef.current = scrolled;
      const noteScroll = (event: Event) => {
        if (event.target instanceof Element) {
          scrolled.set(event.target, [event.target.scrollTop, event.target.scrollLeft]);
        }
      };
      // Scroll events do not bubble; capturing hears every descendant's.
      node.addEventListener('scroll', noteScroll, { capture: true, passive: true });
      stopScrollTrackingRef.current = () => node.removeEventListener('scroll', noteScroll, true);
      return;
    }

    stopScrollTrackingRef.current?.();
    stopScrollTrackingRef.current = null;
    if (!surface || !exitMotionIsAvailable() || !surface.matches(EXIT_CLASS_SELECTOR)) {
      return;
    }
    if (performance.now() - attachedAtRef.current < ARRIVAL_MS) {
      return;
    }

    // React detaches the ref just before it removes the element, so where it
    // sits can still be read here.
    const parent = surface.parentNode;
    const nextSibling = surface.nextSibling;
    const scrolled = scrolledRef.current;

    // After the commit: a ref that is only being re-attached (strict mode, a
    // new `forwardedRef`) leaves the element in the document, and is not a close.
    queueMicrotask(() => {
      if (surface.isConnected || !parent || !parent.isConnected) {
        return;
      }
      playExit(surface, parent, nextSibling, scrolled);
    });
  }, [forwardedRef]);
}
