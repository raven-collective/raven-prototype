import { describe, expect, test } from "bun:test";
import { attachmentLimits, canShow } from "../chat/attachments";
import { loadOutbox, saveOutbox } from "../chat/outbox";
import { canCopy } from "../chat/selection";
import { TrayStore } from "../chat/tray";
import type { PendingMessage } from "../chat/types";
import { fileProblems, sendLimits } from "./limits";

const GB = 1024 ** 3;
const announced = (on: boolean) => ({ chat: { attachments: {
  kinds: { file: { variants: {}, maxBytes: 2 * GB, chunkSize: 4 * 1024 ** 2 } },
  sources: on ? ["stored", "handover"] : ["stored"],
  maxPerMessage: 10,
  ...(on ? { handOver: { days: 7 } } : {}),
} } });
const limits = (on: boolean, direct: boolean) => sendLimits(attachmentLimits(announced(on)), { maxFilesGb: 5 }, direct)!;

describe("handing a file over", () => {
  test("is offered between two people, where the server has it on", () => {
    expect(limits(true, true).handOver).toEqual({ days: 7 });
    expect(limits(true, false).handOver).toBeNull();
    expect(limits(false, true).handOver).toBeNull();
  });

  test("has no size limit and takes no space, and is suggested when those are in the way", () => {
    const usage = { usedBytes: 5 * GB, limitBytes: 5 * GB, allowed: true };
    expect(fileProblems([{ id: "a", size: 40 * GB, handOver: true }], limits(true, true), usage).size).toBe(0);
    expect(fileProblems([{ id: "a", size: 40 * GB }], limits(true, true), usage).get("a")?.text).toContain("Hand it over instead");
    expect(fileProblems([{ id: "a", size: 40 * GB }], limits(true, false), usage).get("a")?.text).not.toContain("Hand it over");
    expect(fileProblems([{ id: "a", size: 1, handOver: true }], limits(true, true), { ...usage, allowed: false }).size).toBe(1);
  });

  test("is chosen file by file, off at first, and survives a restart", async () => {
    const tray = new TrayStore({ prepare: async () => { throw new Error("not a photo"); }, discard: async () => undefined, ready: async () => undefined });
    const file = (name: string) => ({ as: "file" as const, source: { kind: "path" as const, path: name, file: { path: name, name, size: 1, modifiedMs: 1, contentType: "" } } });
    tray.add("c", [file("a"), file("b")], 10);
    await Bun.sleep(1);
    tray.setHandOver("c", tray.get("c").items[1].id, true);
    const taken = tray.take("c");
    expect(taken.map((each) => each.handOver)).toEqual([undefined, true]);
    const saved = new Map<string, string>();
    const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value), removeItem: (key: string) => void saved.delete(key) };
    const pending = { clientMessageId: "m", conversationId: "c", body: "", createdAt: "", state: "queued", attempts: 0, attachments: taken.map((description, index) => ({ handle: "", clientUploadId: `u${index}`, kind: "file", description, uploaded: [] })) } as PendingMessage;
    saveOutbox(storage, "me", [pending]);
    expect(loadOutbox(storage, "me")[0].attachments?.map(({ description }) => description.handOver)).toEqual([undefined, true]);
  });

  test("is shown, and can't be forwarded or saved", () => {
    expect(canShow({ kind: "file", source: "handover" })).toBe(true);
    expect(canShow({ kind: "image", source: "handover" })).toBe(false);
    const attachment = { id: "a", kind: "file", source: "handover", contentType: "", size: 1, variants: [], fileState: "received" };
    expect(canCopy({ attachments: [attachment] })).toBe(false);
  });
});
