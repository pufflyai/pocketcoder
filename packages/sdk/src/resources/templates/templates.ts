import {
  type GitTemplateSource,
  type TemplateListItem,
  TemplateListItemSchema,
  type TemplateManifest,
  TemplatePageSchema,
  type TemplateUsageKind,
  TemplateUsagePageSchema,
  type WorkloadTemplate,
} from "@pstdio/pocketcoder-contracts";
import { type CursorListQuery, page, queryString } from "../../transport/common";
import type { PocketCoderTransport, RequestOptions } from "../../transport/transport";

export type TemplateSummary = TemplateListItem;
export type { GitTemplateSource };

export class TemplatesApi {
  constructor(private readonly transport: PocketCoderTransport) {}

  async page(query: CursorListQuery = {}, options: RequestOptions = {}) {
    const body = await this.transport.request(
      `/v1/templates?${queryString({ limit: query.limit ?? 100, cursor: query.cursor })}`,
      TemplatePageSchema,
      options,
    );
    return page(body);
  }

  async list(options: RequestOptions = {}) {
    const items: TemplateListItem[] = [];
    let cursor: string | undefined;
    do {
      const result = await this.page({ cursor }, options);
      items.push(...result.items);
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    return items;
  }

  async publish(manifest: TemplateManifest | WorkloadTemplate, options: RequestOptions = {}) {
    return this.transport.request("/v1/templates", TemplateListItemSchema, {
      ...options,
      method: "POST",
      body: JSON.stringify({ manifest }),
    });
  }

  async validateGit(git: GitTemplateSource, options: RequestOptions = {}) {
    return this.transport.request("/v1/templates/validate", TemplateListItemSchema.omit({ status: true }), {
      ...options,
      method: "POST",
      body: JSON.stringify({ git }),
    });
  }

  async publishGit(git: GitTemplateSource, options: RequestOptions = {}) {
    return this.transport.request("/v1/templates", TemplateListItemSchema, {
      ...options,
      method: "POST",
      body: JSON.stringify({ git }),
    });
  }

  async usage(
    name: string,
    version: string,
    query: CursorListQuery & { kind?: TemplateUsageKind } = {},
    options: RequestOptions = {},
  ) {
    const params = queryString({ kind: query.kind, limit: query.limit, cursor: query.cursor });
    const body = await this.transport.request(
      `/v1/templates/${encodeURIComponent(name)}/${encodeURIComponent(version)}/usage?${params}`,
      TemplateUsagePageSchema,
      options,
    );
    return page(body);
  }

  async retire(name: string, version: string, options: RequestOptions = {}) {
    return this.transport.request(
      `/v1/templates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      TemplateListItemSchema,
      {
        ...options,
        method: "DELETE",
      },
    );
  }
}
