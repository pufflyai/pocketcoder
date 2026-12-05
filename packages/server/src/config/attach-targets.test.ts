import { expect, test } from "bun:test";
import { loadConfig } from "./config";

const base = { POCKETCODER_AUTH_PEPPER: "test-pepper" };

test("operators name the controllers whose workspaces sessions may attach to", () => {
  expect(loadConfig(base).attachTargets).toEqual({});
  const targets = JSON.stringify({ dev: "https://dev-controller.internal:8090/" });
  expect(loadConfig({ ...base, POCKETCODER_ATTACH_TARGETS: targets }).attachTargets).toEqual({
    dev: "https://dev-controller.internal:8090",
  });
  for (const url of ["ftp://dev.internal", "https://user:secret@dev.internal", "https://dev.internal/path"])
    expect(() => loadConfig({ ...base, POCKETCODER_ATTACH_TARGETS: JSON.stringify({ dev: url }) })).toThrow(
      "POCKETCODER_ATTACH_TARGETS",
    );
});
