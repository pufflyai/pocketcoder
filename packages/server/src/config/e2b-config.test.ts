import { expect, test } from "bun:test";
import { loadConfig } from "./config";

test("requires an HTTPS agent callback when E2B hosts the workspace", () => {
  expect(() => loadConfig({ POCKETCODER_DRIVER: "e2b" })).toThrow("HTTPS agent callback");
});
