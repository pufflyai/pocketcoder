import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { normalizeTemplateSnapshot, parseWorkloadTemplate, workloadSnapshotOf } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { execSpecOf, sourceCredentialReference } from "./ws-auth";

// A managed agent workspace that starts from a private Git checkout in /srv/app.
async function sourceWorkspace() {
  const raw = await Bun.file(new URL("../../../../examples/templates/pi-managed.json", import.meta.url)).json();
  raw.spec.lifecycle = {
    persistence: { mounts: [{ name: "worktree", target: "/srv/app", maxBytes: 1_048_576, maxFiles: 100 }] },
  };
  raw.spec.source = {
    kind: "git",
    destinationMount: "worktree",
    repositories: { app: { url: "https://git.example.test/acme/app.git", credentialPolicy: "git-setup" } },
  };
  const snapshot = workloadSnapshotOf(parseWorkloadTemplate(raw));
  return {
    id: randomUUID(),
    launchMode: "create",
    launchInput: null,
    sourceDescriptor: { kind: "git", repository: "app", revision: "v1" },
    templateSnapshot: normalizeTemplateSnapshot({
      name: snapshot.name,
      version: snapshot.version,
      digest: snapshot.digest,
      spec: undefined as never,
      manifest: snapshot.manifest,
    }),
    runtimeRegistration: { template: snapshot, incarnationId: "incarnation" },
    restoredFromCheckpointId: null,
    originWorkspaceId: null,
  } as unknown as WorkspaceRow;
}

test("a v1 workspace receives its source with the setup credential from its issuer", async () => {
  const row = await sourceWorkspace();
  expect(sourceCredentialReference(row)).toBe("secretRef:git-setup");
  expect(execSpecOf(row, "setup-credential", "provider_installed").source).toEqual({
    kind: "git",
    repository: "app",
    revision: "v1",
    url: "https://git.example.test/acme/app.git",
    destination: "/srv/app",
    max_bytes: 1_048_576,
    max_files: 100,
    credential: "setup-credential",
    credential_expires_at: null,
  });
});
