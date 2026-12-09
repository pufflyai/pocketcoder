// Software a template adds to the agent's shell in a lightweight (agentOS) workspace, such as a
// consumer's CLI. Each package is an agentOS `.aospkg` file pinned by version and SHA-256 digest,
// so a template revision always installs the same bytes. Its commands land on the shell's PATH.
import { z } from "zod";
import { NetworkPolicySchema } from "../network/network";
import { AgentContentSchema } from "./agent-content";
import { materializeSlotEnv } from "./runtime-credentials";
import { HarnessSchema } from "./template-alpha-schema";
import { WorkloadDigestSchema } from "./workload-capabilities";
import type { WorkloadTemplate } from "./workload-template";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

// The worker downloads packages, never the agent. HTTPS everywhere, or plain HTTP from a mirror on
// the worker's own loopback; the digest checks the bytes either way.
function isPackageUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

export const WorkloadPackageSchema = z.strictObject({
  // The package's own name and version, as built. The worker refuses a package that says otherwise.
  name: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  url: z.string().max(2048).refine(isPackageUrl, "url must use HTTPS, or plain HTTP on loopback"),
  digest: WorkloadDigestSchema,
  // The commands the package must provide, and nothing else, so a review sees every entrypoint.
  commands: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "commands must be plain command names"))
    .min(1, "commands must name at least one command")
    .max(32),
  // Added to every command the agent runs. `credentialSlot:<slot>` becomes the session's lease file.
  env: HarnessSchema.shape.env,
});
export type WorkloadPackage = z.infer<typeof WorkloadPackageSchema>;

// What a lightweight workspace's agent sandbox needs from its template.
export const AgentSandboxSpecSchema = z.strictObject({
  network: NetworkPolicySchema,
  packages: z.array(WorkloadPackageSchema),
  agentContent: AgentContentSchema.optional(),
});
export type AgentSandboxSpec = z.infer<typeof AgentSandboxSpecSchema>;

export function agentSandboxSpec(manifest: WorkloadTemplate): AgentSandboxSpec {
  return {
    network: manifest.spec.network,
    ...(manifest.spec.agentContent ? { agentContent: manifest.spec.agentContent } : {}),
    packages: Object.values(manifest.spec.packages ?? {}).map((pkg) => ({
      ...pkg,
      env: materializeSlotEnv(manifest, pkg.env),
    })),
  };
}
