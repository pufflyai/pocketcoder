import { expect, test } from "bun:test";
import { sha256Hex } from "../common/canonical";
import { AgentContentSchema } from "./agent-content";

test("template skills are pinned to their exact UTF-8 bytes", () => {
  const text = "# Reviewing the résumé\n";
  const digest = `sha256:${sha256Hex(new TextEncoder().encode(text))}`;
  expect(AgentContentSchema.parse({ skills: { review: { text, digest } } })).toEqual({
    skills: { review: { text, digest } },
  });
  const result = AgentContentSchema.safeParse({ skills: { review: { text: text.trimEnd(), digest } } });
  expect(result.error?.issues[0]?.path).toEqual(["skills", "review", "digest"]);
});
