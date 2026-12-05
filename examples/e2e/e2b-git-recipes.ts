// Proves both Git commits launch after the newer recipe becomes active.
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { TemplatePageSchema } from "@pstdio/pocketcoder-contracts";
import { type GitTemplateSource, PocketCoderClient, type TemplateSummary } from "@pstdio/pocketcoder-sdk";
import { privateGitFixture } from "@pstdio/pocketcoder-server/testing/git";
import { ApiClient, ConnectionConfig, Sandbox } from "e2b";
import { LOCAL_PI_PRINCIPAL_SCOPES } from "../local/options";
import { issueExampleAccess } from "./administration";
import { e2bLiveFixture, GATEWAY_POLICY } from "./e2b-live-fixture";
import { command, flag, waitFor } from "./local-process";

const customImage = flag("--custom-image");
if (!customImage?.includes("@sha256:")) throw new Error("Provide --custom-image <image@sha256:...>.");
const live = await e2bLiveFixture();
const e2b = new ApiClient(new ConnectionConfig(live.connection));
const name = "recipe-pi";
const recipePath = "recipe.json";
const templateDir = join(live.tempDir, "templates");
let repository: Awaited<ReturnType<typeof privateGitFixture>> | undefined;
const workspaces: string[] = [];
let client: PocketCoderClient | undefined;

try {
  const versions = [
    { version: "1.0.0", manifest: await live.rivetManifest(undefined, name, "1.0.0"), cpu: 2, memory: 2048 },
    { version: "2.0.0", manifest: await live.rivetManifest(customImage, name, "2.0.0"), cpu: 1, memory: 1024 },
  ] as const;
  await mkdir(templateDir);
  for (const version of versions) {
    version.manifest.spec.resources = { cpu: String(version.cpu), memory: `${version.memory}Mi` };
  }
  const file = (version: (typeof versions)[number]) => JSON.stringify({ provider: "e2b", manifest: version.manifest });
  repository = await privateGitFixture("127.0.0.1", { [recipePath]: file(versions[0]) });
  repository.authorize(() => true);
  const revisions = [repository.commit, await repository.revise({ [recipePath]: file(versions[1]) })];
  const { baseUrl, ownerKey } = await live.startController(templateDir, {
    POCKETCODER_TEMPLATE_GIT_REPOSITORIES: repository.url,
  });
  const issuer = await fetch(`${baseUrl}/v1/secrets/${GATEWAY_POLICY}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "runtime-issuer", value: live.lease.config }),
  });
  ok(issuer.ok, "Gateway issuer configuration failed");
  const key = await issueExampleAccess(baseUrl, ownerKey, {
    name: `git-recipes-${live.runId}`,
    scopes: [...new Set([...LOCAL_PI_PRINCIPAL_SCOPES, "templates:write", "secrets:write"] as const)],
    templates: [name],
    expiresAt: new Date(Date.now() + 20 * 60_000),
  });
  const sdk = new PocketCoderClient({ baseUrl, apiKey: key });
  client = sdk;
  const published: TemplateSummary[] = [];
  for (const [index, version] of versions.entries()) {
    const path = join(live.tempDir, `recipe-${version.version}.json`);
    await Bun.write(path, file(version));
    await command(["bun", "run", "--cwd", "packages/drivers", "template:e2b", path], { quiet: true });
    const revision = revisions[index];
    ok(revision, "Missing Git commit for the recipe");
    const source: GitTemplateSource = { url: repository.url, revision, path: recipePath };
    const validated = await sdk.templates.validateGit(source);
    const created = await sdk.templates.publishGit(source);
    deepStrictEqual(created.recipe, validated.recipe);
    published.push(created);
  }

  const catalog = await sdk.templates.list();
  const response = await fetch(`${baseUrl}/v1/templates`, { headers: { authorization: `Bearer ${key}` } });
  ok(response.ok, "HTTP catalog failed");
  deepStrictEqual(TemplatePageSchema.parse(await response.json()).items, catalog);
  const cli = await command(["bun", "packages/cli/src/index.ts", "templates", "list", "--json"], {
    env: { POCKETCODER_URL: baseUrl, POCKETCODER_KEY: key },
    quiet: true,
  });
  deepStrictEqual(JSON.parse(cli.stdout), catalog);
  deepStrictEqual(
    catalog.map(({ status }) => status),
    ["available", "active"],
  );

  for (const [index, version] of versions.entries()) {
    const created = await sdk.workspaces.create({
      externalId: `${live.runId}-${version.version}`,
      templateName: name,
      templateVersion: version.version,
    });
    workspaces.push(created.id);
    try {
      await sdk.workspaces.waitForReady(created, 65_000);
      const workspace = await sdk.workspaces.get(created.id);
      const recipe = published[index]?.recipe;
      ok(recipe?.provider.kind === "e2b", "The E2B recipe is missing from the catalog");
      deepStrictEqual(workspace.template.recipe, recipe);
      deepStrictEqual(workspace.provider_artifact, recipe.provider.artifact);
      const [vm] = await Sandbox.list({
        ...live.connection,
        query: { metadata: { "pocketcoder-workspace-id": created.id } },
      }).nextItems();
      ok(vm, "E2B did not report the launched VM");
      deepStrictEqual(vm.templateId, recipe.provider.artifact.id);
      deepStrictEqual(vm.metadata["pocketcoder-template-build"], recipe.provider.artifact.build);
      const { data: details } = await e2b.api.GET("/sandboxes/{sandboxID}", {
        params: { path: { sandboxID: vm.sandboxId } },
      });
      ok(details, "E2B did not report the VM limits");
      deepStrictEqual(
        { cpu_count: details.cpuCount, memory_mib: details.memoryMB, disk_mib: details.diskSizeMB },
        recipe.provider.vm,
      );
      const sandbox = await Sandbox.connect(vm.sandboxId, { ...live.connection, timeoutMs: 1 });
      const inspect = await sandbox.commands.run(
        "docker inspect --format '{{.Config.Image}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}' pocketcoder-workspace",
        { user: "root" },
      );
      deepStrictEqual(
        inspect.stdout.trim(),
        `${version.manifest.spec.image} ${version.cpu * 1e9} ${version.memory * 2 ** 20}`,
      );
      const tool = await sandbox.commands.run(
        "docker exec pocketcoder-workspace sh -c 'bun --version; if command -v recipe-tool >/dev/null; then recipe-tool; fi'",
        { user: "root" },
      );
      const [bun, customTool] = tool.stdout.trim().split("\n");
      ok(/^\d+\.\d+\.\d+/.test(bun ?? ""), "Pi workload lacks Bun");
      deepStrictEqual(customTool, index === 0 ? undefined : "recipe-tool 2.0.0");
      console.log(
        JSON.stringify({
          version: version.version,
          build: workspace.provider_artifact,
          cpu: version.cpu,
          memoryMiB: version.memory,
          vmDiskMiB: details.diskSizeMB,
          bun,
          customTool,
        }),
      );
      await sdk.workspaces.cancel(created.id);
      await waitFor(() => live.gone(vm.sandboxId), 30_000, "E2B workspace cleanup");
    } catch (error) {
      // The controller records provider failures on the workspace even when no VM survives.
      const state = await sdk.workspaces.get(created.id);
      console.error(JSON.stringify({ version: version.version, state: state.state, reason: state.reason_code }));
      throw error;
    }
  }
  ok(published[0]?.recipe?.provider.artifact.build !== published[1]?.recipe?.provider.artifact.build);
} finally {
  await Promise.allSettled(workspaces.map((id) => client?.workspaces.cancel(id)));
  try {
    await waitFor(async () => (await live.vms()).length === 0, 30_000, "E2B recipe VMs to stop");
  } finally {
    await repository?.close();
    await live.close();
  }
}
