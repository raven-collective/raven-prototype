import { expect, test } from "bun:test";
import { androidUpdate } from "./updates";

const manifest = { version: "0.1.15", notes: "New", platforms: { "android-aarch64": { url: "https://updates.example/0.1.15/Raven_0.1.15_arm64.apk" } } };

test("a newer version is offered with its file", () => {
  expect(androidUpdate(manifest, "0.1.14")?.downloadUrl).toEndWith("_arm64.apk");
  expect(androidUpdate(manifest, "0.1.9")?.version).toBe("0.1.15");
});

test("the same or an older version is not", () => {
  expect(androidUpdate(manifest, "0.1.15")).toBeNull();
  expect(androidUpdate(manifest, "0.2.0")).toBeNull();
});

test("a version without an Android app, or one not served over https, is not", () => {
  expect(androidUpdate({ version: "0.1.15", platforms: { "windows-x86_64": { url: "https://x/y.exe" } } }, "0.1.14")).toBeNull();
  expect(androidUpdate({ ...manifest, platforms: { "android-aarch64": { url: "http://x/y.apk" } } }, "0.1.14")).toBeNull();
});
