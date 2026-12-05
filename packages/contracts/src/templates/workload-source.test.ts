import { expect, test } from "bun:test";
import { runtimeTemplateDefinition } from "./workload-policy";

// A managed agent template whose workspace starts from a private Git checkout in /srv/app.
async function sourceTemplate() {
  const raw = await Bun.file(new URL("../../../../examples/templates/pi-managed.json", import.meta.url)).json();
  raw.spec.lifecycle = {
    persistence: { mounts: [{ name: "worktree", target: "/srv/app", maxBytes: 1_073_741_824, maxFiles: 100_000 }] },
  };
  raw.spec.source = {
    kind: "git",
    destinationMount: "worktree",
    repositories: { app: { url: "https://git.example.test/acme/app.git", credentialPolicy: "git-setup" } },
  };
  return raw;
}

test("a v1 source names a setup issuer and compiles to the controller's source policy", async () => {
  const parsed = runtimeTemplateDefinition(await sourceTemplate());
  expect(parsed.policy.source).toEqual({
    kind: "git",
    destinationMount: "worktree",
    repositories: { app: { url: "https://git.example.test/acme/app.git", credential: "secretRef:git-setup" } },
    allowedRevision: "branch-tag-or-commit",
  });
});

test("a v1 source must check out into a persistence mount, without credentials in its URL", async () => {
  const missing = await sourceTemplate();
  missing.spec.source.destinationMount = "elsewhere";
  expect(() => runtimeTemplateDefinition(missing)).toThrow("source destinationMount must name a persistence mount");
  const userinfo = await sourceTemplate();
  userinfo.spec.source.repositories.app.url = "https://token@git.example.test/acme/app.git";
  expect(() => runtimeTemplateDefinition(userinfo)).toThrow("must not contain userinfo");
  const path = await sourceTemplate();
  path.spec.source.repositories.app.credentialPolicy = "git/setup";
  expect(() => runtimeTemplateDefinition(path)).toThrow();
});
