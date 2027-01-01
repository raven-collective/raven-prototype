import { describe, expect, it } from "bun:test";
import { pushView } from "./navigation";

describe("MobileNative navigation", () => {
  it("replaces settings sections instead of stacking them", () => {
    expect(pushView([{ kind: "home" }, { kind: "settings", section: "profile" }], { kind: "settings", section: "sessions" }))
      .toEqual([{ kind: "home" }, { kind: "settings", section: "sessions" }]);
  });

  it("opens a settings page over the list of them", () => {
    expect(pushView([{ kind: "home" }, { kind: "settings" }], { kind: "settings", section: "profile" }))
      .toEqual([{ kind: "home" }, { kind: "settings" }, { kind: "settings", section: "profile" }]);
  });

  it("starts over from Home for a tab", () => {
    expect(pushView([{ kind: "home" }, { kind: "messages" }, { kind: "chat", id: "chat-1" }], { kind: "places" })).toEqual([{ kind: "home" }, { kind: "places" }]);
    expect(pushView([{ kind: "home" }, { kind: "places" }, { kind: "tree", id: "tree-1" }], { kind: "home" })).toEqual([{ kind: "home" }]);
  });

  it("stacks a new place on top", () => {
    expect(pushView([{ kind: "home" }], { kind: "tree", id: "tree-1" })).toEqual([{ kind: "home" }, { kind: "tree", id: "tree-1" }]);
  });
});
