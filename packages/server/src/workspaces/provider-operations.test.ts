import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { managed } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { authed, createTestServer } from "../testing/test-server.test";

const createStore = createTestStoreFactory();
const LACKING = ["attachments", "previews", "terminals", "displays"] as const;

async function providerServer() {
  const store = await createStore();
  const server = await createTestServer(store);
  const caller = await store.getMachineKeyWithPrincipal(server.keyId);
  if (!caller) throw Error("Missing caller");
  await store.managed.profiles.reconcile(
    caller.principal.id,
    { chat: managed.ProfileConfigSchema.parse({ template: "fixture-echo" }) },
    {},
  );
  await store.updatePrincipal(
    caller.principal.id,
    [
      "templates:read",
      "workspaces:create",
      "workspaces:read",
      "sessions:read",
      "sessions:write",
      "previews:open",
      "display:view",
      "terminal:attach",
    ],
    ["*"],
  );
  const request = (path: string, init: RequestInit = {}) => server.app.request(path, authed(server.token, init));
  const json = (path: string, method: string, body: unknown, headers: Record<string, string> = {}) =>
    request(path, { method, headers, body: JSON.stringify(body) });
  return { server, request, json };
}

async function refusal(response: Response) {
  return { status: response.status, body: (await response.json()) as { error: Record<string, unknown> } };
}

const unsupported = (operation: string) => ({
  status: 409,
  body: {
    error: expect.objectContaining({
      code: "operation.unsupported",
      details: { provider: "fake", operation },
    }),
  },
});

test("the template catalog names the provider and the operations it lacks", async () => {
  const { server, request } = await providerServer();
  const listed = async () => ((await (await request("/v1/templates")).json()) as { items: unknown[] }).items[0];
  expect(await listed()).toMatchObject({ provider: { kind: "fake", unsupportedOperations: [] } });
  server.driver.unsupportedOperations = [...LACKING];
  expect(await listed()).toMatchObject({ provider: { kind: "fake", unsupportedOperations: [...LACKING] } });
  const versions = (await (await request("/v1/templates/fixture-echo")).json()) as { versions: unknown[] };
  expect(versions.versions[0]).toMatchObject({ provider: { kind: "fake", unsupportedOperations: [...LACKING] } });
});

test("a session refuses attachments and previews its provider lacks, and still takes plain requests", async () => {
  const { server, request, json } = await providerServer();
  server.driver.unsupportedOperations = [...LACKING];
  const sessionId = randomUUID();
  expect((await json("/v1/sessions", "POST", { sessionId, profile: "chat", owner: "alice" })).status).toBe(200);
  const upload = await request(`/v1/sessions/${sessionId}/inputs/${randomUUID()}`, {
    method: "PUT",
    headers: { "content-type": "text/plain", "x-pocketcoder-file-name": "brief.txt" },
    body: "brief",
  });
  expect(await refusal(upload)).toMatchObject(unsupported("attachments"));
  const submit = (attachments: string[]) =>
    json(`/v1/sessions/${sessionId}/requests`, "POST", { requestId: randomUUID(), message: "hi", attachments });
  expect(await refusal(await submit([randomUUID()]))).toMatchObject(unsupported("attachments"));
  expect((await submit([])).status).toBe(200);
  const preview = await json(`/v1/sessions/${sessionId}/previews/web`, "POST", {});
  expect(await refusal(preview)).toMatchObject(unsupported("previews"));
});

test("a workspace refuses previews, displays and terminals its provider lacks", async () => {
  const { server, request, json } = await providerServer();
  const created = await json(
    "/v1/workspaces",
    "POST",
    { external_id: randomUUID(), template: { name: "fixture-echo" } },
    { "idempotency-key": randomUUID() },
  );
  const { id } = (await created.json()) as { id: string };
  const preview = () => json(`/v1/workspaces/${id}/previews/web`, "POST", {});
  // Without the provider refusal, the ordinary checks answer.
  expect((await refusal(await preview())).body.error.code).not.toBe("operation.unsupported");
  server.driver.unsupportedOperations = [...LACKING];
  expect(await refusal(await preview())).toMatchObject(unsupported("previews"));
  const display = await json(`/v1/workspaces/${id}/display`, "POST", {});
  expect(await refusal(display)).toMatchObject(unsupported("displays"));
  const terminal = await request(`/v1/workspaces/${id}/terminal`, { headers: { upgrade: "websocket" } });
  expect(await refusal(terminal)).toMatchObject(unsupported("terminals"));
});
