import { expect, test } from "bun:test";
import { providerArtifact } from "./provider-artifact";

test("a provider reference shows the exact artifact its launch used, and nothing before one", () => {
  const artifact = { kind: "e2b-template", id: "template-id", build: "build-id" };
  expect(providerArtifact({ kind: "e2b", id: "sandbox", artifact })).toEqual(artifact);
  expect(providerArtifact({ kind: "docker", id: "container" })).toBeNull();
  expect(providerArtifact(null)).toBeNull();
});
