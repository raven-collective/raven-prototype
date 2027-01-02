// Where a zoomed picture sits in the image viewer. Offsets are from where the picture rests
// when it is fitted, in CSS pixels; a scale of 1 is the fitted size.

export interface Point {
  x: number;
  y: number;
}

export interface ZoomView extends Point {
  scale: number;
}

/** Sizes the viewer measures: the fitted picture, the area it may fill, and its resting centre in it. */
export interface ZoomFrame {
  picture: { width: number; height: number };
  area: { width: number; height: number };
  centre: Point;
}

export const FITTED: ZoomView = { scale: 1, x: 0, y: 0 };
export const MAX_SCALE = 8;
/** What a click or a double tap zooms to. */
export const CLICK_SCALE = 2.5;
/** One press of a button or key. */
export const SCALE_STEP = 1.5;

/** Along one side: a picture larger than the area always covers it; a smaller one rests. */
function hold(offset: number, size: number, area: number, centre: number): number {
  const far = area - size / 2 - centre;
  const near = size / 2 - centre;
  // Smaller than the area, it stays at rest, moved only as far as keeps it whole.
  if (size <= area) return Math.min(Math.max(0, near), far);
  return Math.min(Math.max(offset, far), near);
}

/** The same view with the picture pulled back to where no empty edge shows. */
export function settle(view: ZoomView, { picture, area, centre }: ZoomFrame): ZoomView {
  if (view.scale <= 1) return FITTED;
  return {
    scale: view.scale,
    x: hold(view.x, picture.width * view.scale, area.width, centre.x),
    y: hold(view.y, picture.height * view.scale, area.height, centre.y),
  };
}

/** Zooms so that what is under `at` (measured from the resting centre) stays under it. */
export function zoomTo(view: ZoomView, scale: number, at: Point, frame: ZoomFrame): ZoomView {
  const next = Math.min(MAX_SCALE, Math.max(1, scale));
  const ratio = next / view.scale;
  return settle({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, frame);
}

export function panBy(view: ZoomView, dx: number, dy: number, frame: ZoomFrame): ZoomView {
  return settle({ scale: view.scale, x: view.x + dx, y: view.y + dy }, frame);
}

/**
 * How much one wheel event zooms. A trackpad pinch arrives as a wheel with Ctrl held and
 * much smaller steps than a scroll.
 */
export function wheelRatio(event: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  const pixels = event.deltaMode === 0 ? event.deltaY : event.deltaY * 16;
  const capped = Math.min(120, Math.max(-120, pixels));
  return Math.exp(-capped * (event.ctrlKey ? 0.01 : 0.002));
}
