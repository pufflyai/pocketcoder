import { createHmac, timingSafeEqual } from "node:crypto";
import {
  executionInputManifestId,
  type SessionInputGrant,
  type WorkloadAcceptance,
} from "@pstdio/pocketcoder-contracts";
import type { Store, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { z } from "zod";
import type { InputStorage } from "./input-storage";

const Id = z.uuid();
const route = "/v1/agent/session-inputs";
const tokenPattern = /^([0-9]{1,16})\.([a-zA-Z0-9_-]{43})$/;

export function rivetInputs({
  store,
  inputs,
  agentUrl,
  key,
  transferMs,
}: {
  store: Store;
  inputs: InputStorage;
  agentUrl: string;
  key: string;
  transferMs: number;
}) {
  const sign = (id: string, expires: number) =>
    createHmac("sha256", key).update(`pocketcoder.session-inputs/v1:${id}:${expires}`).digest("base64url");
  return {
    route: `${route}/:manifestId/:fileId` as const,
    grant(
      acceptance: Pick<WorkloadAcceptance, "execution" | "callerPrincipalId">,
      workspace: Pick<WorkspaceRow, "deadlineAt">,
    ): SessionInputGrant {
      const id = executionInputManifestId(acceptance);
      const expires = Math.min(Date.now() + transferMs, workspace.deadlineAt.getTime());
      return {
        url: `${agentUrl.replace(/\/$/, "")}${route}/${id}`,
        token: `${expires}.${sign(id, expires)}`,
      };
    },
    async download(request: Request, manifestId: string, fileId: string) {
      const denied = () => new Response(null, { status: 401 });
      const auth = request.headers.get("authorization");
      const match = auth?.startsWith("Bearer ") && tokenPattern.exec(auth.slice(7));
      if (!match || !Id.safeParse(manifestId).success || !Id.safeParse(fileId).success) return denied();
      const [, expiry, signature] = match;
      const expires = Number(expiry);
      if (
        !signature ||
        expires <= Date.now() ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(manifestId, expires)))
      )
        return denied();
      const row = await store.inputs.getManifest(manifestId);
      const reference = row?.manifest.objects.find((object) => object.fileId === fileId);
      if (!row || row.finalizedAt || !reference) return denied();
      const workspace = await store.getWorkspace(row.manifest.workspaceId);
      if (
        !workspace ||
        workspace.deadlineAt.getTime() <= Date.now() ||
        workspace.purgeRequestedAt ||
        (workspace.state !== "ready" && workspace.state !== "connected") ||
        workspace.runtimeRegistration?.endedAt ||
        workspace.runtimeRegistration?.incarnationId !== row.manifest.incarnationId
      )
        return denied();
      const body = await inputs.readPinned(reference);
      return new Response(body, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(reference.sizeBytes),
          "cache-control": "private, no-store",
        },
      });
    },
  };
}

export type RivetInputs = ReturnType<typeof rivetInputs>;
