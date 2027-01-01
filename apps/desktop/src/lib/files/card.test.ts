import { describe, expect, test } from "bun:test";
import { fileCardState, handOverCardState, onlyShown, speedNote } from "./card";
import type { Transfer } from "./transfers";

const MB = 1024 ** 2;
const transfer = (patch: Partial<Transfer>): Transfer => ({ id: "a", kind: "upload", conversationId: "c", attachmentId: "a", name: "a.zip", size: 100 * MB, doneBytes: 25 * MB, bytesPerSecond: 0, state: "running", waitingFor: null, slowed: false, error: null, path: null, ...patch });
const upload = (patch: Partial<Transfer> = {}) => transfer(patch);
const download = (patch: Partial<Transfer> = {}) => transfer({ id: "d:a", kind: "download", ...patch });
const card = (fileState: string, more: Partial<Parameters<typeof fileCardState>[0]> = {}) => fileCardState({ attachment: { size: 100 * MB, fileState }, mine: false, ...more });

describe("sending, on the computer that sends", () => {
  test("moving, paused, waiting", () => {
    expect(card("uploading", { mine: true, upload: upload() })).toMatchObject({ status: "Sending · 25 MB of 100 MB", announce: "Sending", progress: 0.25, actions: ["pause", "stop"] });
    expect(card("uploading", { mine: true, upload: upload({ state: "queued", doneBytes: 0 }) })).toMatchObject({ status: "Waiting to send · 100 MB", progress: 0 });
    expect(card("uploading", { mine: true, upload: upload({ state: "paused" }) })).toMatchObject({ status: "Paused · 25 MB of 100 MB", actions: ["resume", "stop"] });
    expect(card("uploading", { mine: true, upload: upload({ state: "waiting", waitingFor: "network" }) })).toMatchObject({ status: "Waiting for the network", actions: ["pause", "stop"] });
  });

  test("a failure says why, and offers another try only where one could work", () => {
    expect(card("uploading", { mine: true, upload: upload({ state: "failed", error: { code: "io", message: "Raven could not read or save the file." } }) })).toMatchObject({ status: "Raven could not read or save the file.", failed: true, actions: ["retry", "stop"] });
    expect(card("uploading", { mine: true, upload: upload({ state: "failed", error: { code: "changed", message: "The file changed while it was being sent." } }) }).actions).toEqual(["stop"]);
  });

  test("done here but not heard from the server yet: an ordinary file", () => {
    expect(card("uploading", { mine: true, upload: upload({ state: "complete" }) })).toMatchObject({ status: "100 MB", actions: ["download"] });
  });
});

describe("a file someone sent", () => {
  test("waits to be asked for", () => {
    expect(card("complete")).toMatchObject({ status: "100 MB", actions: ["download"], progress: null, announce: "" });
  });

  test("can be downloaded while it is still being sent, with one bar", () => {
    expect(card("uploading")).toMatchObject({ status: "Still being sent · 100 MB", actions: ["download"], progress: null });
    expect(card("uploading", { download: download() })).toMatchObject({ status: "Still being sent · 25 MB of 100 MB", progress: 0.25, actions: ["pause", "cancel"] });
    expect(card("uploading", { download: download({ state: "waiting", waitingFor: "sender" }) }).status).toBe("Waiting for the sender");
  });

  test("downloading, then saved", () => {
    expect(card("complete", { download: download() })).toMatchObject({ status: "Downloading · 25 MB of 100 MB", actions: ["pause", "cancel"] });
    expect(card("complete", { download: download({ state: "complete" }) })).toMatchObject({ status: "Saved · 100 MB", actions: ["open", "show"], progress: null });
    expect(card("complete", { download: download({ state: "complete", unsaved: true }) })).toMatchObject({ status: "Ready to save · 100 MB", actions: ["open", "show"], progress: null });
    // What is saved is still there after the sender stopped or the message changed.
    expect(card("stopped", { download: download({ state: "complete" }) }).actions).toEqual(["open", "show"]);
  });

  test("stopped by its sender", () => {
    expect(card("stopped")).toMatchObject({ status: "Stopped before it was fully sent", actions: [], failed: false });
    expect(card("stopped", { download: download() }).actions).toEqual(["cancel"]);
    expect(card("stopped", { download: download({ state: "failed" }) }).actions).toEqual([]);
  });
});

test("sent from another of my devices, it can be stopped from here", () => {
  expect(card("uploading", { mine: true }).actions).toEqual(["download", "stop"]);
});

test("the note gives the speed, and the call when that is what slows it", () => {
  expect(speedNote(card("complete", { download: download({ bytesPerSecond: 2 * MB, slowed: true }) }))).toBe("2 MB per second. Slower while you’re in a call");
  expect(speedNote(card("complete", { download: download({ state: "paused", bytesPerSecond: 2 * MB, slowed: true }) }))).toBe("");
});

describe("where this app cannot move files", () => {
  test("a file is shown with where to get it, and nothing to press", () => {
    const card = onlyShown(fileCardState({ attachment: { size: 2048 }, mine: false }));
    expect(card.status).toEndWith(" · Download it in Raven for desktop");
    expect(card.actions).toEqual([]);
  });

  test("a stopped file has nowhere to be downloaded from", () => {
    const card = onlyShown(fileCardState({ attachment: { size: 2048, fileState: "stopped" }, mine: false }));
    expect(card.status).toBe("Stopped before it was fully sent");
  });
});

describe("a file that is handed over", () => {
  const over = (fileState: string, more: Partial<Parameters<typeof handOverCardState>[0]> = {}) => handOverCardState({ attachment: { size: 100 * MB, fileState }, mine: false, senderName: "Sara", ...more });
  const plain = (text: string | undefined) => (text ?? "").replace(/[\u2066-\u2069]/g, "");

  test("says that it is not stored, when it can be had, and who could read it", () => {
    const offer = over("offered");
    expect(offer).toMatchObject({ status: "100 MB", actions: ["receive"] });
    expect(plain(offer.note)).toBe("Not stored. Available while Sara is online. It isn’t end-to-end encrypted yet: the server, and any network service in front of it, could read it as it passes.");
  });

  test("where it can't be received there is no button, and the card says why", () => {
    const offer = over("offered", { limit: 50 * MB });
    expect(offer.actions).toEqual([]);
    expect(offer.note).toContain("too large to receive");
    expect(over("offered", { limit: 100 * MB }).actions).toEqual(["receive"]);
  });

  test("the sender's side", () => {
    expect(over("offered", { mine: true, upload: upload({ state: "waiting", waitingFor: "receiver", doneBytes: 0 }) })).toMatchObject({ status: "Waiting to be received · 100 MB", actions: ["stop"], progress: null });
    expect(over("offered", { mine: true, upload: upload() })).toMatchObject({ status: "Handing over · 25 MB of 100 MB", progress: 0.25, actions: ["pause", "stop"] });
    expect(over("offered", { mine: true })).toMatchObject({ actions: ["stop"] });
    expect(over("received", { mine: true, upload: upload({ state: "complete" }) })).toMatchObject({ status: "Received · 100 MB", actions: [] });
    expect(over("stopped", { mine: true, upload: upload({ state: "failed", error: { code: "changed", message: "The file changed." } }) })).toMatchObject({ status: "The file changed.", failed: true, actions: [] });
  });

  test("waiting for someone who left, and for tomorrow", () => {
    expect(plain(over("offered", { download: download({ state: "waiting", waitingFor: "sender" }) }).status)).toBe("Waiting for Sara");
    expect(over("offered", { download: download({ state: "waiting", waitingFor: "limit" }) }).status).toContain("It goes on tomorrow");
    expect(over("offered", { download: download({ state: "complete" }) })).toMatchObject({ actions: ["open", "show"] });
  });

  test("over", () => {
    expect(over("stopped").actions).toEqual([]);
    expect(over("expired").status).toBe("Not received in time");
    expect(over("something newer").actions).toEqual([]);
  });
});
