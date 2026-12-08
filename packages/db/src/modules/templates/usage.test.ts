import { expect, test } from "bun:test";
import { managed } from "@pstdio/pocketcoder-contracts";
import { bindCompute, managedFixture, provision } from "../managed/fixture.test";

test("template usage follows the session's current profile permission", async () => {
  const f = await managedFixture();
  try {
    await provision(f);
    await bindCompute(f);
    const usage = (templateNames: string[]) =>
      f.store.listTemplateUsage(f.principal.id, f.template, { kind: "session", templateNames, limit: 10 });
    expect(await usage([f.template.name])).toMatchObject([{ kind: "session", id: f.sessionId }]);

    const hidden = await f.store.publishTemplate(f.keyId, {
      ...f.parsed.manifest,
      metadata: { name: "private-profile-template" },
    });
    await f.store.managed.profiles.reconcile(
      f.principal.id,
      { [f.profile.name]: managed.ProfileConfigSchema.parse({ template: hidden.row.name }) },
      {},
    );
    expect(await usage([f.template.name])).toEqual([]);
    expect(await usage(["*"])).toMatchObject([{ kind: "session", id: f.sessionId }]);
  } finally {
    await f.dispose();
  }
});
