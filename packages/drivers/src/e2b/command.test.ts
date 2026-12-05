import { expect, test } from "bun:test";
import { shellCommand } from "./command";

test("preserves Docker argument boundaries through the sandbox shell", async () => {
  const args = ["a b", "apostrophe's", "$(printf changed)", "line\nbreak", ""];
  const command = shellCommand(["printf", "<%s>\n", ...args]);
  const { stdout, exited } = Bun.spawn(["sh", "-c", command], { stdout: "pipe" });
  expect(await new Response(stdout).text()).toBe(args.map((value) => `<${value}>\n`).join(""));
  expect(await exited).toBe(0);
});
