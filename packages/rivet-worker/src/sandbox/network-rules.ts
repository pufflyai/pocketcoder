// The template's network policy as agentOS network permissions. agentOS blocks private and
// loopback addresses on its own, so even an unrestricted agent cannot reach the worker's
// neighbours, such as the controller, the Engine or a cloud metadata service.
import type { NetworkPolicy } from "@pstdio/pocketcoder-contracts";
import type { NetworkPermissions } from "@rivet-dev/agentos-core";

export function sandboxNetwork(policy: NetworkPolicy): NetworkPermissions {
  if (policy.mode === "unrestricted") return "allow";
  if (!policy.allow.length) return "deny";
  // agentOS matches the host name the agent asked for, wildcards included.
  const patterns = policy.allow.flatMap((rule) => [
    `dns://${rule.domain}`,
    ...rule.ports.map((port) => `tcp://${rule.domain}:${port}`),
  ]);
  return { default: "deny", rules: [{ mode: "allow", patterns }] };
}
