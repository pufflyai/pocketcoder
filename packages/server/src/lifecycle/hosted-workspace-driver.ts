import { ApiError, type RuntimeTemplatePolicy, type WorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import type { E2bDriver, RivetDriver } from "@pstdio/pocketcoder-drivers";
import { ProviderNotSubmittedError, type ProviderRef, type WorkspaceDriver } from "@pstdio/pocketcoder-runtime-core";

export function templateProviderKind(template: { spec?: RuntimeTemplatePolicy; manifest?: WorkloadTemplate | null }) {
  if (template.manifest?.kind === "agent") return "rivet";
  if (template.manifest?.kind === "workload") return "e2b";
  return template.spec?.recipe?.provider.kind;
}

export function hostedWorkspaceDriver(e2b: E2bDriver, rivet: RivetDriver): WorkspaceDriver {
  function forProvider(kind: string) {
    if (kind === "e2b") return e2b;
    if (kind === "rivet") return rivet;
    throw new Error(`No configured runtime owns a ${kind} workspace.`);
  }

  const fromRef = (ref: ProviderRef) => forProvider(ref.kind);

  function workloadDriver(ref: ProviderRef, operation: string) {
    if (ref.kind === "e2b") return e2b;
    throw new ApiError("operation.unsupported", `Workspaces on ${ref.kind} do not support ${operation}.`, {
      provider: ref.kind,
      operation,
    });
  }

  function forTemplate(template: Parameters<typeof templateProviderKind>[0]) {
    const kind = templateProviderKind(template);
    return kind ? forProvider(kind) : undefined;
  }

  return {
    kind: "hosted",
    forTemplate,
    forProvider,
    async create(launch) {
      const driver = forTemplate(launch.workspace.templateSnapshot);
      if (!driver)
        throw new ProviderNotSubmittedError(new Error("Template kind is required to launch on this controller."));
      return driver.create(launch);
    },
    createWarm: () => e2b.createWarm(),
    listWarm: () => e2b.listWarm(),
    list: async () => (await Promise.all([e2b.list(), rivet.list()])).flat(),
    async uncommittedProvider(workspace, at) {
      const kind = workspace.providerKind ?? templateProviderKind(workspace.templateSnapshot);
      if (kind) return forProvider(kind).uncommittedProvider(workspace, at);
      // Old untyped launches could belong to either runtime. Release capacity only after both prove absence.
      const refs = (
        await Promise.all([e2b.uncommittedProvider(workspace, at), rivet.uncommittedProvider(workspace, at)])
      ).filter((ref) => ref !== null);
      if (refs.length > 1) throw new Error("More than one runtime claims this workspace.");
      return refs[0] ?? null;
    },
    inspect: (ref) => fromRef(ref).inspect(ref),
    inspectState: (ref) => fromRef(ref).inspectState(ref),
    pause: (ref) => workloadDriver(ref, "pause").pause(ref),
    resume: (ref, deadline) => workloadDriver(ref, "resume").resume(ref, deadline),
    publishInputs: (ref, inputs) => workloadDriver(ref, "attachments").publishInputs(ref, inputs),
    releaseInputProjection: (ref, manifestId) =>
      workloadDriver(ref, "attachments").releaseInputProjection(ref, manifestId),
    workspaceTools: (ref) => workloadDriver(ref, "attach").workspaceTools(ref),
    stop: (ref, graceSeconds) => {
      const driver: WorkspaceDriver = fromRef(ref);
      return driver.stop(ref, graceSeconds);
    },
    remove: (ref) => fromRef(ref).remove(ref),
    purgeInput: (workspaceId) => e2b.purgeInput(workspaceId),
  };
}
