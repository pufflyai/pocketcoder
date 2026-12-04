import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderNotSubmittedError } from "@pstdio/pocketcoder-runtime-core";
import { E2bDriver } from "./e2b";
import { egressImage, fakeE2bApi, inputs, rivetLaunch } from "./e2b-fixture.test";

// A workspace that starts from a private Git checkout. The supervisor fetches it inside the VM,
// so its folder is an empty VM folder, never the controller folder that storage allocated.
async function sourceLaunch(root: string) {
  const launch = await rivetLaunch((source) => {
    source.spec.lifecycle = {
      persistence: { mounts: [{ name: "worktree", target: "/srv/app", maxBytes: 1_048_576, maxFiles: 100 }] },
    };
    source.spec.source = {
      kind: "git",
      destinationMount: "worktree",
      repositories: { app: { url: "https://git.example.test/app.git", credentialPolicy: "git-setup" } },
    };
  });
  Object.assign(launch.workspace, {
    launchMode: "create",
    sourceDescriptor: { kind: "git", repository: "app", revision: "main" },
  });
  launch.mounts.push({ name: "worktree", target: "/srv/app", source: { kind: "host-path", path: root } });
  return launch;
}

test("E2B launches a workspace that checks out a private source into a VM folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built");
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const launch = await sourceLaunch(root);
    // The launch reaches the provider; the fake API then refuses the create.
    await expect(driver.create(launch)).rejects.toThrow("Test provider refused");
    expect(api.creates).toHaveLength(1);

    // A restore has no source to fetch: its files come from the saved workspace.
    const restored = await sourceLaunch(root);
    restored.input.restore = { mode: "restore" } as never;
    await expect(driver.create(restored)).rejects.toBeInstanceOf(ProviderNotSubmittedError);
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
