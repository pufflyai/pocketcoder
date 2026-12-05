import type { ProtocolVersion, ProxyResponse } from "@pstdio/pocketcoder-contracts";
import type { WSContext } from "hono/ws";
import type { RelayStreamChannel } from "../relay/relay-stream-channel";
import type { AttachmentChannel } from "./hub-attachments";

// Agents send a heartbeat this often. Three missed ones mean the agent is frozen or cut off.
export const HEARTBEAT_SECONDS = 15;
export const SILENT_MS = 3 * HEARTBEAT_SECONDS * 1000;

export interface LiveConnection {
  workspaceId: string;
  connectionId: string;
  epoch: number;
  ws: WSContext;
  lastSeqIn: number;
  // When the agent last sent any frame.
  lastSeenAt: Date;
  seqOut: number;
  inflight: Map<string, PendingRelay>;
  streams: Map<string, RelayStreamChannel>;
  registered: boolean;
  restoreInstalled: boolean;
  harnessRunning: boolean;
  protocolVersion: ProtocolVersion;
  checkpoints: Map<string, PendingCheckpoint>;
  attachments: Map<string, AttachmentChannel>;
  // Session leases this supervisor confirmed writing; a new connection starts empty.
  installedLeases?: Set<string>;
}

export interface PendingRelay {
  control?: boolean;
  resolve: (res: ProxyResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PendingCheckpoint {
  resolve: (quiesced: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}
