import type { z } from "zod";
import { parseDurationMs } from "../common/duration";
import { PersistenceSpecSchema } from "../persistence/persistence";
import { SecretNameSchema } from "../secrets/secret";
import { SECRET_ENV_PATTERN } from "./template-constants";
import { isNormalizedPath, validateTemplatePersistence } from "./template-validation";
import { workloadSourcePolicy } from "./workload-source";
import type { WorkloadTemplate } from "./workload-template";

type Spec = WorkloadTemplate["spec"];
type Issue = (path: (string | number)[], message: string) => void;

function isWorkloadPath(path: string) {
  return (
    path.startsWith("/") &&
    !/[\\,\s]/.test(path) &&
    !path.includes("//") &&
    !path.endsWith("/") &&
    ![...path].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    }) &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}

function overlaps(left: string, right: string) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function validateProfile(spec: Spec, issue: Issue) {
  const operations = Object.values(spec.operations);
  if (operations.length === 0 && spec.profile !== "service")
    issue(["operations"], "at least one operation is required");
  if (spec.profile === "service" && Object.keys(spec.services).length === 0)
    issue(["services"], "service profile requires declared transport");
  if (
    spec.profile === "finite-process" &&
    (operations.length !== 1 ||
      !Object.hasOwn(spec.adapters, operations[0]?.adapter ?? "") ||
      spec.adapters[operations[0]?.adapter ?? ""]?.kind !== "process")
  ) {
    issue(["operations"], "finite-process requires one process operation");
  }
}

// The engine can make the job root in its VM, where the in-VM egress companion would no longer hold.
function validateContainerEngine(spec: Spec, issue: Issue) {
  if (!spec.containerEngine) return;
  if (spec.profile !== "finite-process")
    issue(["containerEngine"], "a container engine requires the finite-process profile");
  if (spec.network.mode !== "unrestricted")
    issue(["containerEngine"], "a container engine requires unrestricted networking");
}

function validateSecurity(spec: Spec, issue: Issue) {
  if (!spec.security.readOnlyRoot || !spec.security.dropCapabilities.includes("ALL")) {
    issue(["security"], "workload profiles require a read-only root and all capabilities dropped");
  }
  for (const path of spec.security.writableMemoryPaths) {
    if (!isWorkloadPath(path) || ["/run/pocketcoder", "/proc", "/sys", "/dev"].some((root) => overlaps(path, root))) {
      issue(["security", "writableMemoryPaths"], "writable path overlaps protected storage or is not normalized");
    }
  }
}

function validateAdapters(spec: Spec, issue: Issue) {
  for (const [name, adapter] of Object.entries(spec.adapters)) {
    const path = ["adapters", name];
    if (adapter.kind === "service") {
      if (!adapter.service || !Object.hasOwn(spec.services, adapter.service) || adapter.command)
        issue(path, "service adapters require a declared service and no process command");
    } else if (!adapter.command || adapter.service) {
      issue(path, "process and Pi adapters require a command and no service reference");
    }
  }
}

function validateProcessEnvironment(spec: Spec, issue: Issue) {
  const processes = [
    ...(spec.lifecycle?.checkpointHook
      ? [{ path: ["lifecycle", "checkpointHook"], process: spec.lifecycle.checkpointHook }]
      : []),
    ...(spec.terminal ? [{ path: ["terminal"], process: spec.terminal }] : []),
    ...Object.entries(spec.adapters).map(([name, adapter]) => ({ path: ["adapters", name], process: adapter })),
    ...Object.entries(spec.services).flatMap(([name, service]) =>
      service.process ? [{ path: ["services", name, "process"], process: service.process }] : [],
    ),
  ];
  for (const { path, process } of processes) {
    if (process.cwd && process.cwd !== "/" && !isWorkloadPath(process.cwd)) issue(path, "cwd must be normalized");
    validateEnv(spec, process.env, path, issue);
  }
}

// Package commands share one PATH, so two packages must never claim the same command.
function validatePackages(spec: Spec, issue: Issue) {
  const commands = new Set<string>();
  for (const [name, pkg] of Object.entries(spec.packages ?? {})) {
    validateEnv(spec, pkg.env, ["packages", name], issue);
    for (const command of pkg.commands) {
      if (commands.has(command)) issue(["packages", name, "commands"], `command ${command} is supplied twice`);
      commands.add(command);
    }
  }
}

function validateEnv(spec: Spec, env: Record<string, string>, path: string[], issue: Issue) {
  for (const [key, value] of Object.entries(env)) {
    if (value.startsWith("credentialSlot:")) {
      if (!Object.hasOwn(spec.credentialSlots, value.slice(15)))
        issue([...path, "env", key], "unknown credential slot");
    } else if ((SECRET_ENV_PATTERN.test(key) && value !== "") || value.startsWith("secretRef:")) {
      issue([...path, "env", key], "runtime credentials require a credentialSlot: reference");
    }
    if (spec.network.mode === "restricted" && /^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(key)) {
      issue([...path, "env", key], "proxy variables are reserved by restricted networking");
    }
  }
}

function validateOperations(spec: Spec, issue: Issue) {
  for (const [name, operation] of Object.entries(spec.operations)) {
    const adapter = Object.hasOwn(spec.adapters, operation.adapter) ? spec.adapters[operation.adapter] : undefined;
    if (!adapter) issue(["operations", name, "adapter"], "operation must name a pinned adapter");
    if (spec.profile === "cloud-interactive" && adapter?.kind === "process")
      issue(["operations", name], "cloud-interactive requires request-aware adapters");
    validateOutputRoots(spec, name, operation.outputRoots, issue);
  }
}

function validateOutputRoots(spec: Spec, name: string, roots: string[], issue: Issue) {
  const path = ["operations", name, "outputRoots"];
  for (const root of roots) {
    if (!isWorkloadPath(root) || ["/run", "/proc", "/sys", "/dev"].some((base) => overlaps(base, root)))
      issue(path, "output roots must be normalized and outside protected storage");
    if (spec.lifecycle?.persistence.mounts.some((mount) => overlaps(mount.target, root)))
      issue(path, "output roots must not overlap checkpoint storage");
    if (roots.some((other) => other !== root && overlaps(root, other))) issue(path, "output roots must not overlap");
  }
}

function serviceUrl(value: string) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackService(url: URL) {
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

function validateServices(spec: Spec, issue: Issue) {
  for (const [name, service] of Object.entries(spec.services)) {
    if (service.autostart === false && service.required)
      issue(["services", name], "manual services cannot be required for initial readiness");
    const url = serviceUrl(service.baseUrl);
    if (!url || !isLoopbackService(url)) {
      issue(["services", name], "service must use loopback HTTP without credentials or a path");
      continue;
    }
    validateServiceRoutes(name, service, issue);
    const privateTransport = Object.values(spec.adapters).some((adapter) => adapter.service === name);
    for (const [previewName, preview] of Object.entries(spec.previews)) {
      if (privateTransport && preview.port === Number(url.port || 80))
        issue(["previews", previewName], "preview port is reserved by a service");
    }
  }
}

function validateServiceRoutes(name: string, service: Spec["services"][string], issue: Issue) {
  const routes = new Set<string>();
  if (!isNormalizedPath(service.healthPath)) issue(["services", name, "healthPath"], "health path must be normalized");
  for (const route of service.routes) {
    const key = `${route.method} ${route.path}`;
    if (!isNormalizedPath(route.path) || routes.has(key))
      issue(["services", name, "routes"], "routes must be normalized and unique");
    routes.add(key);
  }
}

function validateHostedFields(spec: Spec, issue: Issue) {
  if (spec.profile === "service") {
    for (const [name, adapter] of Object.entries(spec.adapters)) {
      if (adapter.kind !== "service" || adapter.protocol !== "pocketcoder.execution/v1")
        issue(["adapters", name], "service templates require a request-aware service adapter");
    }
  }
  for (const [name, slot] of Object.entries(spec.credentialSlots)) {
    if (slot.binding !== "fixed-scope")
      issue(["credentialSlots", name, "binding"], "requires a fixed-scope credential");
    if (!SecretNameSchema.safeParse(slot.policyRef).success)
      issue(["credentialSlots", name, "policyRef"], "must name a credential issuer");
  }
}

function validateTemplateKind({ kind, spec }: WorkloadTemplate, issue: Issue) {
  if (kind === "Template") return;
  validateHostedFields(spec, issue);
  if (spec.imagePullSecret) issue(["imagePullSecret"], "requires a public image");
  if (spec.lifecycle?.checkpointHook)
    issue(["lifecycle", "checkpointHook"], "checkpoints are unavailable on this runtime");
  const mounts = spec.lifecycle?.persistence.mounts ?? [];
  if (mounts.some((mount) => kind === "agent" || mount.name !== spec.source?.destinationMount))
    issue(["lifecycle", "persistence", "mounts"], "only workloads may mount their source checkout");
  if (kind === "workload") {
    if (spec.profile === "cloud-interactive") issue(["profile"], "workloads use a service or finite-process profile");
    if (spec.packages) issue(["packages"], "packages are only available on agent templates");
    if (spec.agentContent) issue(["agentContent"], "instructions and skills are only available on agent templates");
    return;
  }
  validateAgentFields(spec, issue);
}

function validateAgentFields(spec: Spec, issue: Issue) {
  if (spec.profile !== "service") issue(["profile"], "agent templates require a service profile");
  if (Object.keys(spec.services).length !== 1) issue(["services"], "agent templates require one session service");
  if (Object.keys(spec.previews).length) issue(["previews"], "previews are only available on workloads");
  if (spec.terminal) issue(["terminal"], "terminals are only available on workloads");
  if (spec.display) issue(["display"], "displays are only available on workloads");
  if (spec.source) issue(["source"], "source checkouts are only available on workloads");
  if (spec.resources.ephemeralStorage) issue(["resources", "ephemeralStorage"], "agent storage is managed by Rivet");
  if (spec.network.mode === "restricted" && spec.network.allow.some((rule) => rule.allowPrivate))
    issue(["network", "allow"], "agents cannot access private network addresses");
  const [service] = Object.values(spec.services);
  const pi = service?.process?.command.at(-1) === "pi";
  if (spec.agentContent && !pi) issue(["agentContent"], "instructions and skills require a Pi session service");
  for (const [name, operation] of Object.entries(spec.operations)) {
    if (operation.outputRoots.some((root) => !pi || root !== "/workspace"))
      issue(["operations", name, "outputRoots"], "agent file publication requires Pi and the /workspace output root");
  }
}

export function validateWorkloadTemplate(manifest: WorkloadTemplate, ctx: z.RefinementCtx) {
  const spec = manifest.spec;
  const issue: Issue = (path, message) => ctx.addIssue({ code: "custom", path: ["spec", ...path], message });
  validateTemplatePersistence(
    {
      security: spec.security,
      source: spec.source ? workloadSourcePolicy(spec.source) : null,
      persistence: spec.lifecycle?.persistence ?? PersistenceSpecSchema.parse({}),
    },
    ctx,
  );
  const timeouts = spec.lifecycle?.timeouts;
  if (
    timeouts &&
    (parseDurationMs(timeouts.maxAge) > spec.limits.deadlineSeconds * 1000 ||
      parseDurationMs(timeouts.terminateGrace) > spec.limits.finalizationSeconds * 1000)
  )
    issue(["lifecycle", "timeouts"], "Lifecycle timeouts exceed the workload limits.");
  validateTemplateKind(manifest, issue);
  validateProfile(spec, issue);
  validateContainerEngine(spec, issue);
  validateSecurity(spec, issue);
  validateAdapters(spec, issue);
  validateProcessEnvironment(spec, issue);
  validatePackages(spec, issue);
  validateOperations(spec, issue);
  validateServices(spec, issue);
  for (const [name, slot] of Object.entries(spec.credentialSlots)) {
    if (slot.maxLeaseSeconds > spec.limits.deadlineSeconds)
      issue(["credentialSlots", name], "credential lifetime exceeds the workspace deadline");
  }
}
