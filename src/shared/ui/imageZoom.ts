/** How far a double tap or double click goes in, at the least. */
const DOUBLE_TAP_SCALE = 2.5;
const BUTTON_STEP = 1.5;
/** A pointer that moved less than this was a tap: a finger is never quite still. */
const TAP_SLOP_PX = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DISTANCE_PX = 40;

/** What `attachImageZoom` gives its caller: the actions of its zoom buttons, and the way to let go. */
export type ImageZoom = {
  zoomIn: () => void;
  zoomOut: () => void;
  reset: () => void;
  destroy: () => void;
};

type Point = { x: number; y: number };

/** WebKit's own pinch events, which are all desktop Safari reports of a pinch on a trackpad. */
type WebKitGestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * Lets the user zoom and move a picture: pinch, drag and double tap with
 * fingers; wheel or trackpad pinch, drag and double click with a mouse.
 * `frame` clips the picture, takes the gestures and must have it centred;
 * at scale 1 the picture is as the page laid it out. It never goes smaller,
 * and can be moved no further than its edges.
 *
 * Plain DOM, so that both the React component below it (ZoomableImage) and
 * the file-places module's views use the same gestures.
 */
export function attachImageZoom(
  frame: HTMLElement,
  image: HTMLImageElement,
  onScaleChange: (scale: number) => void = () => {},
): ImageZoom {
  let scale = 1;
  // Of the picture's centre from the frame's.
  let offset: Point = { x: 0, y: 0 };
  const pointers = new Map<string | number, Point>();
  let pressedAt: Point | null = null;
  // Set once the pointers down now have moved or were two: their end is no tap or click.
  let isGesture = false;
  let lastTap: (Point & { time: number }) | null = null;
  let gestureScale = 1;

  const previous = { touchAction: frame.style.touchAction, draggable: image.draggable };
  // The browser must leave every finger to the handlers below, its own page zoom included.
  frame.style.touchAction = 'none';
  image.draggable = false;

  /** Up to twice the picture's own pixels, but always enough to look closer, and to fill the frame. */
  const maxScale = (): number => {
    const { offsetWidth: width, offsetHeight: height } = image;
    if (!width || !height) return 8;
    return Math.max(8, (2 * image.naturalWidth) / width, Math.min(frame.clientWidth / width, frame.clientHeight / height));
  };

  const apply = (isAnimated: boolean) => {
    const reach = (size: number, room: number) => Math.max(0, (size * scale - room) / 2);
    const maxX = reach(image.offsetWidth, frame.clientWidth);
    const maxY = reach(image.offsetHeight, frame.clientHeight);
    offset = { x: clamp(offset.x, -maxX, maxX), y: clamp(offset.y, -maxY, maxY) };
    const isCalm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    image.style.transition = isAnimated && !isCalm ? 'transform 200ms ease-out' : 'none';
    // No `will-change`: Safari would then go on showing the picture as it was drawn at scale 1, blurred.
    image.style.transform = scale === 1 ? '' : `translate(${offset.x}px, ${offset.y}px) scale(${scale})`;
    frame.style.cursor = scale > 1 ? 'grab' : '';
    onScaleChange(scale);
  };

  /** From the frame's centre. */
  const locate = ({ clientX, clientY }: { clientX: number; clientY: number }): Point => {
    const box = frame.getBoundingClientRect();
    return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
  };

  /** Zooms with the point of the picture under `at` staying there. */
  const zoomTo = (wanted: number, at: Point, isAnimated = false) => {
    const next = clamp(wanted, 1, maxScale());
    const ratio = next / scale;
    offset = { x: at.x - (at.x - offset.x) * ratio, y: at.y - (at.y - offset.y) * ratio };
    scale = next;
    apply(isAnimated);
  };

  const center: Point = { x: 0, y: 0 };
  const toggle = (at: Point) => {
    if (scale > 1.01) zoomTo(1, center, true);
    // The picture's own size, where that is a sensible step.
    else zoomTo(clamp(image.naturalWidth / (image.offsetWidth || 1), DOUBLE_TAP_SCALE, 5), at, true);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // Buttons drawn over the picture keep their clicks.
    if ((event.target as Element).closest?.('button, a')) return;
    pointers.set(event.pointerId, locate(event));
    if (pointers.size === 1) {
      isGesture = false;
      pressedAt = locate(event);
    } else {
      isGesture = true;
      lastTap = null;
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    const from = pointers.get(event.pointerId);
    if (!from) return;
    const to = locate(event);
    if (!isGesture && pressedAt && Math.hypot(to.x - pressedAt.x, to.y - pressedAt.y) < TAP_SLOP_PX) return;
    isGesture = true;
    // Only now: a click after a capture would go to the frame, not to what was pressed.
    if (!frame.hasPointerCapture?.(event.pointerId)) {
      try {
        frame.setPointerCapture?.(event.pointerId);
      } catch { /* the pointer is gone already */ }
    }
    pointers.set(event.pointerId, to);
    if (pointers.size === 1) {
      if (scale === 1) return;
      offset = { x: offset.x + to.x - from.x, y: offset.y + to.y - from.y };
      apply(false);
      frame.style.cursor = 'grabbing';
      return;
    }
    const other = [...pointers].find(([id]) => id !== event.pointerId)![1];
    const middle = (point: Point): Point => ({ x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 });
    const spread = (point: Point): number => Math.max(1, Math.hypot(point.x - other.x, point.y - other.y));
    const [before, after] = [middle(from), middle(to)];
    // Moves with the fingers while they pinch, as the browser's own zoom does.
    offset = { x: offset.x + after.x - before.x, y: offset.y + after.y - before.y };
    zoomTo(scale * (spread(to) / spread(from)), after);
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (!pointers.delete(event.pointerId) || pointers.size > 0) return;
    frame.style.cursor = scale > 1 ? 'grab' : '';
    if (isGesture || event.type === 'pointercancel') return;
    const at = locate(event);
    const isOnImage = event.target === image;
    const isSecond = isOnImage && lastTap !== null && event.timeStamp - lastTap.time < DOUBLE_TAP_MS
      && Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < DOUBLE_TAP_DISTANCE_PX;
    lastTap = isOnImage && !isSecond ? { ...at, time: event.timeStamp } : null;
    if (isSecond) toggle(at);
  };

  // The click that follows a drag or pinch would close a lightbox.
  const onClick = (event: MouseEvent) => {
    if (!isGesture || (event.target as Element).closest?.('button, a')) return;
    isGesture = false;
    event.stopPropagation();
    event.preventDefault();
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    // A trackpad pinch comes as a wheel with Ctrl held, in much smaller steps.
    const lines = event.deltaMode === 1 ? 16 : 1;
    const change = clamp(event.deltaY * lines, -120, 120) * (event.ctrlKey ? 0.01 : 0.002);
    zoomTo(scale * Math.exp(-change), locate(event));
  };

  // iOS sends these beside the fingers' own events, which already do the work.
  const onGesture = (event: Event) => {
    event.preventDefault();
    if (pointers.size > 0) return;
    const gesture = event as WebKitGestureEvent;
    if (event.type === 'gesturestart') gestureScale = scale;
    else zoomTo(gestureScale * gesture.scale, locate(gesture));
  };

  // A turned iPad or a resized panel lays the picture out anew.
  const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    if (scale === 1) return;
    scale = clamp(scale, 1, maxScale());
    apply(false);
  });
  resized?.observe(frame);

  frame.addEventListener('pointerdown', onPointerDown);
  frame.addEventListener('pointermove', onPointerMove);
  frame.addEventListener('pointerup', onPointerEnd);
  frame.addEventListener('pointercancel', onPointerEnd);
  frame.addEventListener('click', onClick, true);
  frame.addEventListener('wheel', onWheel, { passive: false });
  frame.addEventListener('gesturestart', onGesture);
  frame.addEventListener('gesturechange', onGesture);

  return {
    zoomIn: () => zoomTo(scale * BUTTON_STEP, center, true),
    zoomOut: () => zoomTo(scale / BUTTON_STEP, center, true),
    reset: () => zoomTo(1, center, true),
    destroy: () => {
      resized?.disconnect();
      frame.removeEventListener('pointerdown', onPointerDown);
      frame.removeEventListener('pointermove', onPointerMove);
      frame.removeEventListener('pointerup', onPointerEnd);
      frame.removeEventListener('pointercancel', onPointerEnd);
      frame.removeEventListener('click', onClick, true);
      frame.removeEventListener('wheel', onWheel);
      frame.removeEventListener('gesturestart', onGesture);
      frame.removeEventListener('gesturechange', onGesture);
      frame.style.touchAction = previous.touchAction;
      frame.style.cursor = '';
      image.draggable = previous.draggable;
      image.style.transform = '';
      image.style.transition = '';
    },
  };
}
