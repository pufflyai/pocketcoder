import { randomUUID } from "node:crypto";
import {
  ApiError,
  canonicalJson,
  type GitTemplateRecipe,
  normalizeTemplateSnapshot,
  RuntimeTemplatePolicySchema,
  runtimeTemplateDefinition,
  type TemplateManifest,
  templateCredentialReferences,
  type WorkloadTemplate,
} from "@pstdio/pocketcoder-contracts";
import type { TemplateUpsert } from "@pstdio/pocketcoder-runtime-contracts";
import { assertAuthorityScope } from "@pstdio/pocketcoder-runtime-core";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { type DatabaseContext, lock, type Transaction } from "../../database/context";
import { requiredRow } from "../../database/required-row";
import { lockKeyAuthority } from "../auth/authority";

export function createTemplates({
  db,
  journal,
  schema,
  tables: { templates, principals, machineKeys },
}: DatabaseContext) {
  const fromRow = (row: typeof templates.$inferSelect) => ({
    ...row,
    spec: row.manifest
      ? normalizeTemplateSnapshot({
          name: row.name,
          version: row.version,
          digest: row.digest,
          spec: row.spec,
          manifest: row.manifest,
        }).spec
      : RuntimeTemplatePolicySchema.parse(row.spec),
  });
  async function authorize(tx: Transaction, actorKeyId: string, name: string) {
    const { authority } = await lockKeyAuthority(tx, { principals, machineKeys }, actorKeyId);
    assertAuthorityScope(authority, "templates:write");
    if (!authority.templateNames.includes("*") && !authority.templateNames.includes(name)) {
      throw new ApiError("template.not_authorized", "This key cannot administer this template name.");
    }
    return authority;
  }
  async function upsert(tx: Transaction, input: TemplateUpsert) {
    await lock(tx, `${schema}:template:${input.name}`, 7354);
    const [existing] = await tx
      .select()
      .from(templates)
      .where(and(eq(templates.name, input.name), eq(templates.version, input.version)))
      .for("update");
    if (existing) {
      const row = fromRow(existing);
      const conflict =
        row.digest !== input.digest ||
        canonicalJson(row.spec.recipe ?? null) !== canonicalJson(input.spec.recipe ?? null);
      return { row, created: false, conflict };
    }
    await tx
      .update(templates)
      .set({ status: "available" })
      .where(and(eq(templates.name, input.name), eq(templates.status, "active")));
    const [row] = await tx
      .insert(templates)
      .values({ ...input, id: randomUUID(), status: "active", createdAt: sql`now()` })
      .returning();
    return { row: fromRow(requiredRow(row)), created: true, conflict: false };
  }
  return {
    async upsertTemplate(input: TemplateUpsert) {
      return db.transaction((tx) => upsert(tx, input));
    },
    async publishTemplate(
      actorKeyId: string,
      manifest: TemplateManifest | WorkloadTemplate,
      recipe?: GitTemplateRecipe,
    ) {
      const parsed = runtimeTemplateDefinition(manifest);
      return db.transaction(async (tx) => {
        const { metadata } = parsed.manifest;
        const spec = parsed.policy;
        const authority = await authorize(tx, actorKeyId, metadata.name);
        if (
          spec.imagePullSecret ||
          templateCredentialReferences({ spec, ...(parsed.workload ? { manifest: parsed.workload } : {}) }).length >
            0 ||
          Object.values(spec.source?.repositories ?? {}).some((repository) => repository.credential)
        )
          assertAuthorityScope(authority, "secrets:write");
        const result = await upsert(tx, {
          name: metadata.name,
          version: spec.version,
          digest: parsed.digest,
          description: metadata.description ?? null,
          spec: recipe ? { ...spec, recipe } : spec,
          manifest: parsed.workload,
        });
        if (result.conflict)
          throw new ApiError(
            "template.version_immutable",
            `Template ${metadata.name}@${spec.version} already has different content. Publish a new version.`,
          );
        return { row: result.row, created: result.created };
      });
    },
    async retireTemplate(actorKeyId: string, name: string, version: string) {
      return db.transaction(async (tx) => {
        await authorize(tx, actorKeyId, name);
        const where = and(eq(templates.name, name), eq(templates.version, version));
        const [current] = await tx.select({ name: templates.name }).from(templates).where(where).for("update");
        if (!current) throw new ApiError("template.version_not_found", "Unknown template version.");
        journal?.append({ kind: "template_retired", name, version, at: new Date().toISOString() });
        const [row] = await tx
          .update(templates)
          .set({ status: "retired", retiredAt: sql`coalesce(${templates.retiredAt}, now())` })
          .where(where)
          .returning();
        return fromRow(requiredRow(row));
      });
    },
    async listTemplates(names: string[] | null) {
      const rows = await db
        .select()
        .from(templates)
        .where(names ? inArray(templates.name, names) : undefined)
        .orderBy(asc(templates.name), asc(templates.createdAt));
      return rows.map(fromRow);
    },
    async getTemplate(name: string, version?: string) {
      const [row] = await db
        .select()
        .from(templates)
        .where(and(eq(templates.name, name), version ? eq(templates.version, version) : eq(templates.status, "active")))
        .orderBy(desc(templates.createdAt))
        .limit(1);
      return row ? fromRow(row) : null;
    },
  };
}
