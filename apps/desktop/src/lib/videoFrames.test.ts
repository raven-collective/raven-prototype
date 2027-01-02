import { describe, expect, test } from "bun:test";
import {
  acquireVideoContext,
  liveVideoContexts,
  MAX_VIDEO_CONTEXTS,
  parseFrame,
  parseFrameHeader,
  rawStreamUrl,
  releaseVideoContext,
  streamUrlForView,
} from "./videoFrames";

function header(width: number, height: number, payload = (width * height * 3) / 2) {
  const bytes = new Uint8Array(16);
  bytes.set([0x52, 0x56, 0x46, 0x31]);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, width, true);
  view.setUint32(8, height, true);
  view.setUint32(12, payload, true);
  return bytes;
}

describe("raw video frames", () => {
  test("parses a valid header", () => {
    expect(parseFrameHeader(header(1280, 720))).toEqual({ width: 1280, height: 720, payload: 1382400 });
  });

  test("accepts odd sizes with chroma rounded up", () => {
    // 427x241: chroma planes are 214x121.
    expect(parseFrameHeader(header(427, 241, 427 * 241 + 2 * 214 * 121))).toEqual({
      width: 427,
      height: 241,
      payload: 427 * 241 + 2 * 214 * 121,
    });
  });

  test("rejects bad magic and wrong lengths", () => {
    const badMagic = header(4, 2);
    badMagic[0] = 0;
    expect(parseFrameHeader(badMagic)).toBeNull();
    expect(parseFrameHeader(header(5, 2, 15))).toBeNull();
    expect(parseFrameHeader(header(4, 2, 11))).toBeNull();
    expect(parseFrameHeader(header(0, 0, 0))).toBeNull();
    expect(parseFrameHeader(new Uint8Array(8))).toBeNull();
  });

  test("raw frames come over a WebSocket at the same address", () => {
    expect(rawStreamUrl("http://127.0.0.1:1/tok/abc-1.mjpg")).toBe("ws://127.0.0.1:1/tok/abc-1.i420");
  });

  test("a view's box travels in the stream URL", () => {
    const url = streamUrlForView("ws://127.0.0.1:1/tok/abc-1.i420", { id: "v3", window: "main", width: 208, height: 208, cover: true });
    expect(url).toBe("ws://127.0.0.1:1/tok/abc-1.i420?view=v3&win=main&w=208&h=208&fit=cover");
    expect(rawStreamUrl(url.replace(".i420", ".mjpg"))).toBe(url);
  });

  test("context budget is capped and released", () => {
    const start = liveVideoContexts();
    let taken = 0;
    while (acquireVideoContext()) taken += 1;
    expect(liveVideoContexts()).toBe(MAX_VIDEO_CONTEXTS);
    expect(taken).toBe(MAX_VIDEO_CONTEXTS - start);
    for (let i = 0; i < taken; i += 1) releaseVideoContext();
    expect(liveVideoContexts()).toBe(start);
  });

  test("takes a whole frame from one message, and nothing else", () => {
    const message = new Uint8Array(16 + 12);
    message.set(header(4, 2));
    message.set([1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3], 16);
    expect(parseFrame(message.buffer)).toEqual({ width: 4, height: 2, planes: Uint8Array.of(1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3) });
    expect(parseFrame(message.slice(0, 27).buffer)).toBeNull();
    expect(parseFrame("")).toBeNull();
  });
});
