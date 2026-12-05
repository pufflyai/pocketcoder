import {
  AttachLeaseSchema,
  IssuedAttachLeaseSchema,
  SessionTargetAttachSchema,
  SessionTargetViewSchema,
} from "@pstdio/pocketcoder-contracts";
import type { z } from "zod";
import type { PocketCoderTransport, RequestOptions } from "../../transport/transport";
import { sessionPath } from "../sessions/sessions";

const leasesPath = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/attach-leases`;

// Leases on the controller that runs a workspace. A lease lets one agent session on another
// controller work in the workspace's checkout until it expires, is revoked, or the workspace
// stops or is replaced. The token is returned once, by `create`.
export class AttachLeasesApi {
  constructor(private readonly transport: PocketCoderTransport) {}

  create(workspaceId: string, input: { session: string; ttlSeconds?: number }, options: RequestOptions = {}) {
    return this.transport.request(leasesPath(workspaceId), IssuedAttachLeaseSchema, {
      ...options,
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  get(workspaceId: string, leaseId: string, options: RequestOptions = {}) {
    return this.transport.request(
      `${leasesPath(workspaceId)}/${encodeURIComponent(leaseId)}`,
      AttachLeaseSchema,
      options,
    );
  }

  revoke(workspaceId: string, leaseId: string, options: RequestOptions = {}) {
    return this.transport.request(
      `${leasesPath(workspaceId)}/${encodeURIComponent(leaseId)}/revoke`,
      AttachLeaseSchema,
      { ...options, method: "POST" },
    );
  }
}

// A managed session's target, on the controller that runs the session's agent. While attached,
// the agent's file and shell tools work in the target workspace's checkout.
export class SessionTargetsApi {
  constructor(private readonly transport: PocketCoderTransport) {}

  attach(sessionId: string, input: z.input<typeof SessionTargetAttachSchema>, options: RequestOptions = {}) {
    return this.transport.request(`${sessionPath(sessionId)}/target`, SessionTargetViewSchema, {
      ...options,
      method: "PUT",
      body: JSON.stringify(SessionTargetAttachSchema.parse(input)),
    });
  }

  get(sessionId: string, options: RequestOptions = {}) {
    return this.transport.request(`${sessionPath(sessionId)}/target`, SessionTargetViewSchema, options);
  }

  // Revokes the lease. The session's next tool call fails until it is attached again.
  detach(sessionId: string, options: RequestOptions = {}) {
    return this.transport.request(`${sessionPath(sessionId)}/target`, SessionTargetViewSchema, {
      ...options,
      method: "DELETE",
    });
  }
}
