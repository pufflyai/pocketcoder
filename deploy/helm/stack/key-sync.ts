// The seed writes this file atomically on the E2B control node. The job
// copies it into one controller-only Secret without printing it.
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
export async function waitForSeededKey(path: string, deadline: number, intervalMs: number) {
  while (Date.now() < deadline) {
    const source = Bun.file(path);
    if (await source.exists()) {
      const key = (await source.text()).trim();
      if (key) return key;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error("E2B did not seed a team key.");
}

if (import.meta.main) {
  const key = await waitForSeededKey("/seed/team-api-key", Date.now() + 840_000, 2000);
  const namespace = Bun.env.POCKETCODER_NAMESPACE;
  if (!namespace) throw new Error("Set POCKETCODER_NAMESPACE to the controller namespace.");
  const [token, ca] = await Promise.all([
    Bun.file(`${serviceAccount}/token`).text(),
    Bun.file(`${serviceAccount}/ca.crt`).text(),
  ]);
  const result = await fetch(
    `https://kubernetes.default.svc/api/v1/namespaces/${namespace}/secrets/pocketcoder-e2b-team-key`,
    {
      method: "PATCH",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${token.trim()}`,
        "content-type": "application/merge-patch+json",
      },
      body: JSON.stringify({ data: { "team-api-key": Buffer.from(key).toString("base64") } }),
      tls: { ca },
    },
  );
  if (!result.ok) throw new Error(`The API rejected the E2B team Secret update with HTTP ${result.status}.`);
}
