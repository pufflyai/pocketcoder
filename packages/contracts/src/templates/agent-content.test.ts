import { expect, test } from "bun:test";
import { sha256Hex } from "../common/canonical";
import { AgentContentSchema } from "./agent-content";
import { sessionTemplate } from "./session-template";
import { WorkloadTemplateSchema } from "./workload-template";

test("template skills are pinned to their exact UTF-8 bytes", () => {
  const text = "# Reviewing the résumé\n";
  const digest = `sha256:${sha256Hex(new TextEncoder().encode(text))}`;
  expect(AgentContentSchema.parse({ skills: { review: { text, digest } } })).toEqual({
    skills: { review: { text, digest } },
  });
  const result = AgentContentSchema.safeParse({ skills: { review: { text: text.trimEnd(), digest } } });
  expect(result.error?.issues[0]?.path).toEqual(["skills", "review", "digest"]);
});

test("Pi agent templates accept pinned content and explicitly published files", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const text = "Follow the review instructions.";
  const base = sessionTemplate({
    name: "pi",
    version: "1.0.0",
    image: `registry.example/pi@${digest}`,
    runtimeDigest: digest,
    producer: { digest, command: ["session", "pi"] },
  });
  const spec = {
    ...base.spec,
    agentContent: { instructions: { text, digest: `sha256:${sha256Hex(new TextEncoder().encode(text))}` } },
    operations: {
      message: {
        ...base.spec.operations.message,
        requiredCapabilities: ["explicit-publication"],
        outputRoots: ["/workspace"],
      },
    },
  };
  expect(WorkloadTemplateSchema.safeParse({ ...base, kind: "agent", spec }).success).toBe(true);
  const workload = WorkloadTemplateSchema.safeParse({ ...base, kind: "workload", spec });
  expect(workload.error?.issues.map((issue) => issue.path.join("."))).toContain("spec.agentContent");
});

test.each([
  ["echo", "/workspace"],
  ["pi", "/tmp"],
])("a typed %s agent rejects the unsupported export root %s", (runner, outputRoot) => {
  const digest = `sha256:${"a".repeat(64)}`;
  const base = sessionTemplate({
    name: "agent",
    version: "1.0.0",
    image: `registry.example/agent@${digest}`,
    runtimeDigest: digest,
    producer: { digest, command: ["session", runner] },
  });
  base.spec.operations.message?.outputRoots.push(outputRoot);
  const result = WorkloadTemplateSchema.safeParse({ ...base, kind: "agent" });
  expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("spec.operations.message.outputRoots");
});
