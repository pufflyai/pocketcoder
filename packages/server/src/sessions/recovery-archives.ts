import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type CheckpointArchiveHeader,
  type ExecutionRecord,
  RECOVERY_POINT_LIMITS,
  type RecoveryRestoreGrant,
  type RecoveryUploadGrant,
} from "@pstdio/pocketcoder-contracts";
import {
  createCheckpointArchivePublication,
  createVerifiedCheckpointArchive,
} from "@pstdio/pocketcoder-db/checkpoints";
import type { Store, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { z } from "zod";

const GRANT_MS = 60 * 60_000;
const UUID = z.uuid();
// `<session ID>-<point ID>.tar`. Uploads in flight are staged under a name that starts with a dot.
const ARCHIVE_NAME = /^[^.].*-([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.tar$/;
