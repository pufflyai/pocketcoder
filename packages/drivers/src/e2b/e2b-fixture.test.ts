import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { normalizeTemplateSnapshot, parseWorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import { FilesystemInputStorage } from "../filesystem/filesystem-inputs";

export const buildId = "8fda75cd-f265-499d-bc3a-f5f89fc8acf1";
export const egressImage = `registry.example/egress@sha256:${"e".repeat(64)}`;

export function inputs(root: string) {
  return {
    root: join(root, "projections"),
    storage: new FilesystemInputStorage(join(root, "canonical"), []),
    capacity: { bytes: 1024, files: 16 },
    privateRoots: [join(root, "canonical")],
    probeImage: `example.invalid/probe@sha256:${"0".repeat(64)}`,
  };
}

export async function rivetLaunch(change: (source: { spec: Record<string, unknown> }) => void = () => {}) {
  const source = await Bun.file(new URL("../../../../examples/templates/rivet-pi.json", import.meta.url)).json();
  change(source);
  const parsed = parseWorkloadTemplate(source);
  const templateSnapshot = normalizeTemplateSnapshot({
    name: parsed.manifest.metadata.name,
    version: parsed.manifest.spec.version,
    digest: parsed.digest,
    spec: undefined as never,
    manifest: parsed.manifest,
  });
  const id = randomUUID();
  return {
    workspace: {
      id,
      launchAttempts: 1,
      templateDigest: parsed.digest,
      templateSnapshot,
      deadlineAt: new Date(Date.now() + 600_000),
      sourceDescriptor: null,
    },
    input: {
      workspace_id: id,
      server_url: "https://agents.example.test",
      registration_secret: "registration",
      template_digest: parsed.digest,
    },
    mounts: [],
    secrets: [],
  } as unknown as WorkspaceLaunch;
}

// A CI job: one finite process that exits with the job's status.
export function finiteProcess(source: { spec: Record<string, unknown> }) {
  const digest = (source.spec.adapters as { session: { digest: string } }).session.digest;
  source.spec.profile = "finite-process";
  source.spec.adapters = { main: { kind: "process", digest, protocol: "ci/v1", command: ["sh", "-c", "exit 3"] } };
  source.spec.operations = {
    run: {
      adapter: "main",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      requiredCapabilities: [],
      outputRoots: ["/workspace/artifacts"],
    },
  };
  source.spec.services = {};
}

// A local stand-in for the self-hosted E2B control API. It records sandbox creates and refuses them.
// A failed build can keep its alias and its default tag.
export function fakeE2bApi(build: "missing" | "failed" | "built", createStatus = 507) {
  const tags: Record<string, string> = { default: buildId };
  let aliasLookups = 0;
  const creates: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/templates/aliases/")) {
        aliasLookups++;
        return build === "missing"
          ? Response.json({ code: 404, message: "not found" }, { status: 404 })
          : Response.json({ templateID: "template", public: false });
      }
      // E2B tags a build when it is requested, so a failed build still has the "default" tag.
      if (path === "/templates/template/tags") {
        return Response.json(
          Object.entries(tags).map(([tag, buildID]) => ({ tag, buildID, createdAt: new Date().toISOString() })),
        );
      }
      if (path === `/templates/template/builds/${buildId}/status`) {
        const status = build === "built" ? "ready" : "error";
        return Response.json({ templateID: "template", buildID: buildId, status, logs: [], logEntries: [] });
      }
      if (request.method === "POST" && path === "/v2/sandboxes") {
        creates.push((await request.json()) as Record<string, unknown>);
        return Response.json({ code: createStatus, message: "Test provider refused" }, { status: createStatus });
      }
      // No sandbox exists: the fake never creates one.
      if (path.startsWith("/sandboxes/")) return Response.json({ code: 404, message: "not found" }, { status: 404 });
      return new Response(null, { status: 404 });
    },
  });
  return { server, creates, tags, aliasLookups: () => aliasLookups };
}
