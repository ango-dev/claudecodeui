import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { ZoomableImage } from '@/shared/ui';

/**
 * Zooming and moving a picture with fingers and a mouse. The picture is laid
 * out 300 by 200 in a frame of 400 by 300 whose corner is the page's.
 */

const onBeside = vi.fn();
let now = 0;

beforeEach(() => {
  onBeside.mockReset();
  now = 1000;
  const size = (image: number, frame: number) => function get(this: HTMLElement) { return this.tagName === 'IMG' ? image : frame; };
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(size(300, 400));
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(size(200, 300));
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => 400);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => 300);
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockImplementation(() => 900);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 400, 300));
});
afterEach(() => { vi.restoreAllMocks(); });

const open = () => {
  render(<div onClick={onBeside}><ZoomableImage src="a.png" alt="A picture" /></div>);
  const image = screen.getByAltText('A picture');
  const pointer = (type: string, x: number, y: number, pointerId = 1, target: Element = image) => {
    now += 20;
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperties(event, { pointerId: { value: pointerId }, pointerType: { value: 'touch' }, timeStamp: { value: now } });
    act(() => { target.dispatchEvent(event); });
  };
  const tap = (x: number, y: number) => { pointer('pointerdown', x, y); pointer('pointerup', x, y); };
  /** [x, y, scale]: where the picture's centre is from the frame's, and how large it is. */
  const place = () => {
    const numbers = (image.style.transform.match(/-?[\d.]+(?=px|\))/g) ?? ['0', '0', '1']).map(Number);
    return numbers.map((value) => Math.round(value * 100) / 100);
  };
  return { image, pointer, tap, place };
};

test('two fingers zoom around the point between them, and never below the whole picture', () => {
  const { pointer, place } = open();
  pointer('pointerdown', 180, 150, 1);
  pointer('pointerdown', 220, 150, 2);
  pointer('pointermove', 160, 150, 1);
  pointer('pointermove', 240, 150, 2);
  assert.deepEqual(place(), [0, 0, 2]);
  assert.ok(screen.getByText('200%'));
  pointer('pointermove', 201, 150, 2);
  pointer('pointermove', 199, 150, 1);
  assert.deepEqual(place(), [0, 0, 1]);
});

test('one finger moves a zoomed picture, up to its edge, and does nothing to a whole one', () => {
  const { pointer, place } = open();
  pointer('pointerdown', 200, 150);
  pointer('pointermove', 100, 150);
  pointer('pointerup', 100, 150);
  assert.deepEqual(place(), [0, 0, 1]);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  // 675 by 450 now: 137.5 to spare to each side, 75 above and below.
  pointer('pointerdown', 200, 150);
  pointer('pointermove', 150, 170);
  assert.deepEqual(place(), [-50, 20, 2.25]);
  pointer('pointermove', -500, 900);
  assert.deepEqual(place(), [-137.5, 75, 2.25]);
});

test('a double tap goes in to the point tapped, and the next one back out', () => {
  const { tap, place } = open();
  tap(230, 150);
  tap(232, 151);
  // The picture has three pixels for each one shown.
  assert.equal(place()[2], 3);
  assert.equal(place()[0], -64, 'the tapped point stays under the finger');
  now += 1000;
  tap(200, 150);
  assert.equal(place()[2], 3, 'one tap is no double tap');
  tap(200, 150);
  assert.deepEqual(place(), [0, 0, 1]);
});

test('two slow taps, or two far apart, are not a double tap', () => {
  const { tap, place } = open();
  tap(200, 150);
  now += 500;
  tap(200, 150);
  now += 500;
  tap(100, 150);
  tap(300, 150);
  assert.deepEqual(place(), [0, 0, 1]);
});

test('the wheel zooms where the mouse points, without scrolling the page', () => {
  const { image, place } = open();
  const wasLeftToBrowser = fireEvent.wheel(image, { deltaY: -100, clientX: 200, clientY: 150 });
  assert.equal(wasLeftToBrowser, false);
  assert.ok(place()[2] > 1.1 && place()[2] < 1.4);
  fireEvent.wheel(image, { deltaY: 5000, clientX: 200, clientY: 150 });
  fireEvent.wheel(image, { deltaY: 5000, clientX: 200, clientY: 150 });
  assert.deepEqual(place(), [0, 0, 1]);
});

test('a click beside the picture goes on to the lightbox; the end of a drag, the picture and the buttons do not', () => {
  const { image, pointer } = open();
  const frame = image.parentElement!;
  fireEvent.click(image);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  pointer('pointerdown', 10, 10, 1, frame);
  pointer('pointermove', 80, 80, 1, frame);
  pointer('pointerup', 80, 80, 1, frame);
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  assert.ok(screen.getByText('225%'), 'a button works right after a drag');
  fireEvent.click(frame);
  assert.equal(onBeside.mock.calls.length, 0);
  pointer('pointerdown', 10, 10, 1, frame);
  pointer('pointerup', 10, 10, 1, frame);
  fireEvent.click(frame);
  assert.equal(onBeside.mock.calls.length, 1);
});
