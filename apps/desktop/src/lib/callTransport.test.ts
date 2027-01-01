import { expect, test } from "bun:test";
import { fellBack, transportExplanation } from "./callTransport";

const tcp = { transport: "tcp", relayed: false } as const;

test("TCP is called a fallback only when UDP was wanted", () => {
  expect(fellBack(tcp, "udp")).toBe(true);
  expect(fellBack(tcp, "tcp")).toBe(false);
  expect(fellBack({ transport: "udp", relayed: false }, "udp")).toBe(false);
  expect(fellBack(null, "udp")).toBe(false);
});

test("the explanation says why the call is on TCP", () => {
  expect(transportExplanation(tcp, "udp")).toContain("didn’t get through");
  expect(transportExplanation({ transport: "udp", relayed: false }, "tcp")).toContain("TCP didn’t get through");
  expect(transportExplanation(tcp, "tcp")).toContain("You chose this");
  expect(transportExplanation({ transport: "tcp", relayed: true }, "udp")).toContain("relay");
});
