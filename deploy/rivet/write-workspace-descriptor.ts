const root = "/opt/pocketcoder";
const artifact = `${root}/packages/rivet-worker/src/worker.ts`;
const command = ["bun", artifact];
const digest = `sha256:${new Bun.CryptoHasher("sha256").update(await Bun.file(artifact).bytes()).digest("hex")}`;

const service = {
  kind: "service",
  baseUrl: "http://127.0.0.1:3284",
  healthPath: "/healthz",
  digest,
  protocol: "pocketcoder.execution/v1",
  artifact,
  capabilities: [
    "unknown-outcome",
    "request-lookup",
    "deduplicated-accept",
    "targeted-cancel",
    "parallel-conversations",
  ],
};

const descriptor = {
  format: "pocketcoder.image/v1",
  codeRoots: [root],
  runtime: {
    digest,
    protocol: "pocketcoder.workload/v1",
    artifact,
    command,
    entrypoint: [],
    capabilities: ["software-packages", "agent-template-content"],
  },
  adapters: {
    session: { ...service, command: [...command, "session", "echo"], environment: [] },
    pi: {
      ...service,
      command: [...command, "session", "pi"],
      capabilities: [
        ...service.capabilities,
        "history-seed",
        "recovery-points",
        "explicit-publication",
        "immutable-inputs",
      ],
      environment: ["PI_GATEWAY_URL", "PI_GATEWAY_MODEL", "PI_GATEWAY_BEARER_FILE", "PI_AGENT_INSTRUCTIONS"],
    },
  },
};

await Bun.write(`${root}/workload.json`, `${JSON.stringify(descriptor, null, 2)}\n`);
