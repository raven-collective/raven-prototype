import { describe, expect, test } from "bun:test";
import { FITTED, MAX_SCALE, panBy, settle, wheelRatio, zoomTo, type ZoomFrame } from "./imageZoom";

// The viewer at 1280×820: a 56 px strip above, 40 px of room below and 64 px at each side.
const area = { width: 1280, height: 764 };
const centre = { x: 640, y: 362 };
const tall: ZoomFrame = { picture: { width: 334, height: 724 }, area, centre };
const wide: ZoomFrame = { picture: { width: 1152, height: 450 }, area, centre };

describe("zooming a picture in the viewer", () => {
  test("keeps the point under the pointer where it is", () => {
    const at = { x: 60, y: -120 };
    const view = zoomTo({ scale: 5, x: 20, y: 30 }, 6, at, tall);
    expect((at.x - view.x) / 6).toBeCloseTo((at.x - 20) / 5);
    expect((at.y - view.y) / 6).toBeCloseTo((at.y - 30) / 5);
  });

  test("stays between fitted and the largest scale, and rests when fitted", () => {
    expect(zoomTo(FITTED, 100, { x: 0, y: 0 }, tall).scale).toBe(MAX_SCALE);
    expect(zoomTo({ scale: 3, x: 200, y: 90 }, 0.2, { x: 50, y: 50 }, tall)).toEqual(FITTED);
  });

  test("a picture still narrower than the viewer stays centred across it", () => {
    const view = zoomTo(FITTED, 2, { x: 150, y: 0 }, tall);
    expect(view.x).toBe(0);
  });

  test("cannot be dragged past its edges", () => {
    const view = panBy({ scale: 2, x: 0, y: 0 }, 5000, 5000, wide);
    // Its left and top edges are at the area's.
    expect(centre.x + view.x - 1152).toBe(0);
    expect(centre.y + view.y - 450).toBe(0);
    const back = panBy(view, -9000, -9000, wide);
    expect(centre.x + back.x + 1152).toBe(area.width);
    expect(centre.y + back.y + 450).toBe(area.height);
  });

  test("does not jump as it grows past the viewer's height", () => {
    const fits = area.height / 724;
    const before = settle({ scale: fits - 0.0001, x: 0, y: 0 }, tall);
    const after = settle({ scale: fits + 0.0001, x: 0, y: 0 }, tall);
    expect(Math.abs(after.y - before.y)).toBeLessThan(0.5);
  });

  test("a window made smaller pulls the picture back in", () => {
    const view = settle({ scale: 2, x: 500, y: 60 }, { ...wide, area: { width: 980, height: 644 }, centre: { x: 490, y: 302 }, picture: { width: 852, height: 333 } });
    expect(490 + view.x - 852).toBeLessThanOrEqual(0);
  });

  test("the wheel zooms in upwards, a notch or a line at a time, and one event is never a leap", () => {
    expect(wheelRatio({ deltaY: -100, deltaMode: 0, ctrlKey: false })).toBeGreaterThan(1);
    expect(wheelRatio({ deltaY: 3, deltaMode: 1, ctrlKey: false })).toBeLessThan(1);
    expect(wheelRatio({ deltaY: -9999, deltaMode: 0, ctrlKey: false })).toBeLessThan(1.3);
    // A pinch's small steps count for more.
    expect(wheelRatio({ deltaY: -4, deltaMode: 0, ctrlKey: true })).toBeGreaterThan(wheelRatio({ deltaY: -4, deltaMode: 0, ctrlKey: false }));
  });
});
