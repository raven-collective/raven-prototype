import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { CLICK_SCALE, FITTED, MAX_SCALE, panBy, SCALE_STEP, settle, wheelRatio, zoomTo, type Point, type ZoomFrame, type ZoomView } from "@/lib/imageZoom";

/** A press that moves further than this is a drag, and its click does nothing. */
const DRAG_SLOP = 4;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_REACH = 30;
/** How far an arrow key moves a zoomed picture. */
const PAN_STEP = 80;

const between = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const apart = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Zoom and pan for the image viewer. `stage` is the area the picture may fill; `holder` is
 * what gets the transform, with the picture as its only child. `picture` names the picture
 * shown: another one starts fitted.
 */
export function useImageZoom(picture: string | number) {
  // State, not refs: the dialog mounts them in its portal after the first effects have run.
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const holder = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ZoomView>(FITTED);
  // A click, a button and a key glide there; a wheel, a pinch and a drag follow the hand.
  const [glide, setGlide] = useState(false);
  const [shown, setShown] = useState(picture);
  if (shown !== picture) {
    setShown(picture);
    setView(FITTED);
    setGlide(false);
  }

  const measure = useCallback((): ZoomFrame | null => {
    const box = holder.current;
    const content = box?.firstElementChild;
    if (!stage || !box || !content?.matches("img, :has(img)")) return null;
    const { offsetWidth: width, offsetHeight: height } = content as HTMLElement;
    return {
      picture: { width, height },
      area: { width: stage.clientWidth, height: stage.clientHeight },
      centre: { x: box.offsetLeft + box.offsetWidth / 2, y: box.offsetTop + box.offsetHeight / 2 },
    };
  }, [stage]);

  /** A place on the screen, from the picture's resting centre. */
  const from = useCallback((clientX: number, clientY: number, { centre }: ZoomFrame): Point => {
    const corner = stage!.getBoundingClientRect();
    return { x: clientX - corner.left - centre.x, y: clientY - corner.top - centre.y };
  }, [stage]);

  const change = useCallback((smooth: boolean, next: (view: ZoomView, frame: ZoomFrame) => ZoomView) => {
    const frame = measure();
    if (!frame) return;
    setGlide(smooth);
    setView((current) => next(current, frame));
  }, [measure]);

  const step = useCallback((ratio: number) => change(true, (current, frame) => zoomTo(current, current.scale * ratio, { x: 0, y: 0 }, frame)), [change]);
  const zoomIn = useCallback(() => step(SCALE_STEP), [step]);
  const zoomOut = useCallback(() => step(1 / SCALE_STEP), [step]);

  const pointers = useRef(new Map<number, Point>());
  const press = useRef({ type: "mouse", at: { x: 0, y: 0 }, moved: false });
  const lastTap = useRef({ time: 0, at: { x: 0, y: 0 } });

  useEffect(() => {
    if (!stage) return;
    // React listens to the wheel passively, which could not stop the page zooming too.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (!event.deltaY) return;
      change(false, (current, frame) => zoomTo(current, current.scale * wheelRatio(event), from(event.clientX, event.clientY, frame), frame));
    };
    // A trackpad pinch on macOS. An iPhone sends these as well as the two fingers themselves.
    let pinched = 1;
    const onGesture = (event: Event) => {
      event.preventDefault();
      const { scale, clientX, clientY } = event as Event & { scale: number; clientX: number; clientY: number };
      if (event.type === "gesturestart") pinched = 1;
      if (event.type !== "gesturechange" || pointers.current.size > 0) return;
      const ratio = scale / pinched;
      pinched = scale;
      change(false, (current, frame) => zoomTo(current, current.scale * ratio, from(clientX, clientY, frame), frame));
    };
    // Followed on the window, so a drag goes on outside the picture and the viewer.
    const onMove = (event: PointerEvent) => {
      const held = pointers.current;
      const before = held.get(event.pointerId);
      if (!before) return;
      const now = { x: event.clientX, y: event.clientY };
      if (!press.current.moved && held.size === 1 && apart(press.current.at, now) <= DRAG_SLOP) return;
      press.current.moved = true;
      const other = [...held].find(([id]) => id !== event.pointerId)?.[1];
      held.set(event.pointerId, now);
      if (!other) {
        change(false, (current, frame) => panBy(current, now.x - before.x, now.y - before.y, frame));
        return;
      }
      const middle = between(now, other);
      const was = between(before, other);
      const ratio = apart(now, other) / Math.max(1, apart(before, other));
      change(false, (current, frame) => {
        const moved = { ...current, x: current.x + middle.x - was.x, y: current.y + middle.y - was.y };
        return zoomTo(moved, current.scale * ratio, from(middle.x, middle.y, frame), frame);
      });
    };
    const onRelease = (event: PointerEvent) => void pointers.current.delete(event.pointerId);
    const onResize = () => change(false, settle);

    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    stage.addEventListener("wheel", onWheel, { passive: false });
    for (const name of gestures) stage.addEventListener(name, onGesture, { passive: false });
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onRelease);
    window.addEventListener("pointercancel", onRelease);
    window.addEventListener("resize", onResize);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      for (const name of gestures) stage.removeEventListener(name, onGesture);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onRelease);
      window.removeEventListener("resize", onResize);
      pointers.current.clear();
    };
  }, [stage, change, from]);

  const onPointerDown = (event: ReactPointerEvent) => {
    const at = { x: event.clientX, y: event.clientY };
    if (event.isPrimary) {
      pointers.current.clear();
      press.current = { type: event.pointerType, at, moved: false };
    }
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    pointers.current.set(event.pointerId, at);
  };

  /** A click that only ended a drag or a pinch is nobody else's. */
  const onClickCapture = (event: ReactMouseEvent) => {
    if (!press.current.moved) return;
    press.current.moved = false;
    event.preventDefault();
    event.stopPropagation();
  };

  /** A click zooms to where it was, or back; on a touch screen that takes two taps. */
  const onPictureClick = (event: ReactMouseEvent) => {
    const at = { x: event.clientX, y: event.clientY };
    if (press.current.type === "touch") {
      const last = lastTap.current;
      const second = event.timeStamp - last.time < DOUBLE_TAP_MS && apart(last.at, at) < DOUBLE_TAP_REACH;
      lastTap.current = { time: second ? 0 : event.timeStamp, at };
      if (!second) return;
    }
    change(true, (current, frame) => (current.scale > 1 ? FITTED : zoomTo(current, CLICK_SCALE, from(at.x, at.y, frame), frame)));
  };

  /** True when the key was for zooming or moving the picture. */
  const onKey = (event: KeyboardEvent): boolean => {
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === "+" || event.key === "=") zoomIn();
    else if (event.key === "-") zoomOut();
    else if (event.key === "0") change(true, () => FITTED);
    else if (view.scale > 1 && event.key.startsWith("Arrow")) {
      const dx = event.key === "ArrowLeft" ? PAN_STEP : event.key === "ArrowRight" ? -PAN_STEP : 0;
      const dy = event.key === "ArrowUp" ? PAN_STEP : event.key === "ArrowDown" ? -PAN_STEP : 0;
      change(true, (current, frame) => panBy(current, dx, dy, frame));
    } else return false;
    return true;
  };

  return {
    setStage,
    holder,
    transform: view.scale > 1 ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})` : "none",
    glide,
    zoomed: view.scale > 1,
    canZoomIn: view.scale < MAX_SCALE,
    zoomIn,
    zoomOut,
    onPointerDown,
    onClickCapture,
    onPictureClick,
    onKey,
  };
}
