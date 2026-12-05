import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { join } from "node:path";
import { parseWorkloadTemplate, TemplateListItemSchema, TemplatePageSchema } from "@pstdio/pocketcoder-contracts";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { privateGitFixture } from "../testing/private-git-fixture";
import { createTemplateMutationFixture } from "./template-mutation-fixture.test";

const templateMutationFixture = createTemplateMutationFixture();

test("resolves and publishes an exact Git recipe and preserves it when a newer revision is published", async () => {
  const { manifest } = parseWorkloadTemplate(
    await Bun.file(join(import.meta.dir, "../../../../examples/templates/rivet-pi.json")).json(),
  );
  manifest.spec.network = { mode: "unrestricted" };
  const git = await privateGitFixture("127.0.0.1", {
    "recipe.json": JSON.stringify({ provider: "e2b", manifest }),
    "other.json": JSON.stringify({ provider: "e2b", manifest }),
    "bad.json": JSON.stringify({
      provider: "e2b",
      manifest: { ...manifest, spec: { ...manifest.spec, resources: { cpu: "0", memory: "0Mi" } } },
    }),
  });
  git.authorize(() => true);
  let build = "old";
  const f = await templateMutationFixture(
    ["templates:read", "templates:write", "secrets:write"],
    ["*"],
    ["*"],
    undefined,
    {
      repositories: [git.url],
      resolveE2b: async () => ({
        kind: "e2b",
        build_tag: `pc-build-${"a".repeat(20)}-${"b".repeat(24)}`,
        vm: { cpu_count: 2, memory_mib: 3072, disk_mib: 10240 },
        base_image: `ubuntu@sha256:${"f".repeat(64)}`,
        artifact: { kind: "e2b-template", id: "template", build },
      }),
    },
  );
  const source = { url: git.url, revision: git.commit, path: "recipe.json" };
  const send = (path: string, value: typeof source) =>
    f.request(path, { method: "POST", body: JSON.stringify({ git: value }) });
  try {
    const validation = await send("/v1/templates/validate", source);
    expect(validation.status).toBe(200);
    expect(await f.store.listTemplates(null)).toEqual([]);
    const created = await send("/v1/templates", source);
    expect(created.status).toBe(201);
    const old = TemplateListItemSchema.parse(await created.json());
    const checked = TemplateListItemSchema.omit({ status: true }).parse(await validation.json());
    expect(old.recipe).toMatchObject({
      source,
      provider: { kind: "e2b", artifact: { build: "old" } },
      resources: { cpu: "2", memory: "2Gi" },
      runtime: manifest.spec.runtime,
    });
    expect(checked.recipe).toEqual(old.recipe);
    expect((await send("/v1/templates", { ...source, path: "other.json" })).status).toBe(409);
    const revision = await git.revise({
      "recipe.json": JSON.stringify({
        provider: "e2b",
        manifest: {
          ...manifest,
          spec: { ...manifest.spec, version: "2.0.0", resources: { cpu: "1", memory: "512Mi" } },
        },
      }),
    });
    build = "new";
    expect((await send("/v1/templates", { ...source, revision })).status).toBe(201);
    expect((await send("/v1/templates", source)).status).toBe(200);
    const response = await f.request("/v1/templates");
    const page = TemplatePageSchema.parse(await response.json());
    expect(page.items.map((row) => row.recipe?.provider.artifact.build)).toEqual(["old", "new"]);
    const [previous] = page.items;
    ok(previous);
    expect(previous.recipe).toEqual(old.recipe);
    for (const invalid of [
      { ...source, revision: "main" },
      { ...source, revision: "1".repeat(40) },
      { ...source, path: "bad.json" },
      { ...source, path: "../recipe.json" },
      { ...source, url: `${git.url}/other` },
    ]) {
      expect((await send("/v1/templates/validate", invalid)).status).toBe(400);
    }
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch });
    try {
      const sdk = new PocketCoderClient({ baseUrl: server.url.origin, apiKey: f.key.token });
      expect(await sdk.templates.list()).toEqual(page.items);
      expect(await sdk.templates.validateGit(source)).toEqual(checked);
      expect(await sdk.templates.publishGit(source)).toEqual(previous);
      const cli = Bun.spawn(["bun", "--no-env-file", "packages/cli/src/index.ts", "templates", "list", "--json"], {
        cwd: join(import.meta.dir, "../../../.."),
        env: { ...process.env, POCKETCODER_URL: server.url.origin, POCKETCODER_KEY: f.key.token },
        stdout: "pipe",
        stderr: "ignore",
      });
      const stdout = await new Response(cli.stdout).text();
      expect(await cli.exited).toBe(0);
      expect(JSON.parse(stdout)).toEqual(page.items);
    } finally {
      await server.stop(true);
    }
  } finally {
    await git.close();
  }
}, 30_000);
