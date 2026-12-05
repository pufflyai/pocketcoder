import type { TemplateRow } from "@pstdio/pocketcoder-runtime-core";
import type { WorkspaceProvider } from "../workspaces/provider-operations";

export function safeTemplateItem(row: TemplateRow, provider: WorkspaceProvider) {
  return {
    name: row.name,
    version: row.version,
    digest: row.digest,
    ...(row.description ? { description: row.description } : {}),
    status: row.status,
    provider: provider.summary(),
  };
}
