import { expect, test } from "bun:test";
import { rivetRunner } from "./rivet";

// Without a pinned binary the Rivet SDK lets Bun fetch an unpinned CLI package at run time.
test("refuses to start Rivet without the image's pinned sandbox-agent binary", () => {
  expect(() => rivetRunner("/tmp/pocketcoder-rivet-test", { RIVET_AGENT: "pi" })).toThrow("SANDBOX_AGENT_BIN");
});
