import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseWorkloadTemplate, TemplateListItemSchema, TemplatePageSchema } from "@pstdio/pocketcoder-contracts";
import { loadConfig } from "../config/config";
import { requireEgressImageForRestrictedTemplates } from "../lifecycle/lifecycle-resources";
import { privateGitFixture } from "../testing/private-git-fixture";
import { templateMutationFixture } from "./template-mutation-fixture.test";

test("Git recipes pin Rivet worker, package and resource declarations across versions", async () => {
  const { manifest } = parseWorkloadTemplate(
    await Bun.file(join(import.meta.dir, "../../../../examples/templates/rivet-pi.json")).json(),
  );
  const file = (
    version: string,
    digest: string,
    memory: string,
    commands = ["fixture-tool"],
    services = manifest.spec.services,
  ) =>
    JSON.stringify({
      provider: "rivet",
      manifest: {
        ...manifest,
        kind: "Template",
        spec: {
          ...manifest.spec,
          version,
          services,
          network: { mode: "restricted", allow: [] },
          resources: { cpu: "1", memory },
          packages: {
            cli: {
              name: "fixture-cli",
              version,
              digest,
              commands,
              url: "https://example.test/fixture.aospkg",
              env: {},
            },
          },
        },
      },
    });
  const oldDigest = `sha256:${"a".repeat(64)}`;
  const newDigest = `sha256:${"b".repeat(64)}`;
  const git = await privateGitFixture("127.0.0.1", { "recipe.json": file("1.0.0", oldDigest, "256Mi") });
  git.authorize(() => true);
  try {
    const source = { url: git.url, revision: git.commit, path: "recipe.json" };
    {
      await using f = await templateMutationFixture(
        ["templates:read", "templates:write", "secrets:write"],
        ["*"],
        ["*"],
        undefined,
        {
          repositories: [git.url],
          allowRivet: true,
        },
      );
      const send = (path: string, revision = source.revision) =>
        f.request(path, { method: "POST", body: JSON.stringify({ git: { ...source, revision } }) });
      const validated = await send("/v1/templates/validate");
      expect(validated.status).toBe(200);
      expect(await f.store.listTemplates(null)).toEqual([]);
      const published = await send("/v1/templates");
      expect(published.status).toBe(201);
      const first = TemplateListItemSchema.parse(await published.json());
      expect(first.recipe).toMatchObject({
        source,
        provider: { kind: "rivet", artifact: { kind: "rivet-recipe", id: first.name, build: first.digest } },
        image: manifest.spec.image,
        resources: { cpu: "1", memory: "256Mi" },
        packages: [{ name: "fixture-cli", version: "1.0.0", digest: oldDigest, commands: ["fixture-tool"] }],
      });

      const newer = await git.revise({ "recipe.json": file("2.0.0", newDigest, "512Mi", ["another-tool"]) });
      expect((await send("/v1/templates", newer)).status).toBe(201);
      const republished = await send("/v1/templates");
      expect(republished.status).toBe(200);
      expect(TemplateListItemSchema.parse(await republished.json()).recipe).toEqual(first.recipe);
      const catalog = TemplatePageSchema.parse(await (await f.request("/v1/templates")).json());
      expect(catalog.items.map((row) => row.recipe?.provider.artifact.build)).toEqual(
        catalog.items.map((row) => row.digest),
      );
      expect(catalog.items[0]?.recipe).toEqual(first.recipe);
      expect(catalog.items[1]?.recipe).toMatchObject({
        resources: { cpu: "1", memory: "512Mi" },
        packages: [{ version: "2.0.0", digest: newDigest, commands: ["another-tool"] }],
      });
      await expect(requireEgressImageForRestrictedTemplates(f.store, loadConfig({}))).resolves.toBeUndefined();

      const services = manifest.spec.services;
      const invalid = await git.revise({
        "recipe.json": file("3.0.0", newDigest, "512Mi", undefined, {
          ...services,
          extra: { ...services.session!, baseUrl: "http://127.0.0.1:3285" },
        }),
      });
      for (const route of ["/v1/templates/validate", "/v1/templates"]) {
        expect(await (await send(route, invalid)).json()).toMatchObject({
          error: { code: "template.provider_unsupported", message: "Rivet requires one session service." },
        });
      }
      expect((await f.store.listTemplates(null)).map((row) => row.digest)).toEqual(
        catalog.items.map((row) => row.digest),
      );
    }
    await using disabled = await templateMutationFixture(["templates:write"], ["*"], ["*"], undefined, {
      repositories: [git.url],
    });
    const unavailable = await disabled.request("/v1/templates/validate", {
      method: "POST",
      body: JSON.stringify({ git: source }),
    });
    expect(await unavailable.json()).toMatchObject({ error: { code: "template.provider_unsupported" } });
  } finally {
    await git.close();
  }
});
