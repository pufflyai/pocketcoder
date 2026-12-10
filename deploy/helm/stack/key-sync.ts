// The seed writes this file atomically on the E2B control node. The job
// copies it into one controller-only Secret without printing it.
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const source = Bun.file("/seed/team-api-key");
const deadline = Date.now() + 840_000;
let key = "";
while (!key && Date.now() < deadline) {
  if (await source.exists()) key = (await source.text()).trim();
  if (!key) await Bun.sleep(2000);
}
if (!key) throw new Error("E2B did not seed a team key.");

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
    headers: {
      authorization: `Bearer ${token.trim()}`,
      "content-type": "application/merge-patch+json",
    },
    body: JSON.stringify({ data: { "team-api-key": Buffer.from(key).toString("base64") } }),
    tls: { ca },
  },
);
if (!result.ok) throw new Error(`The API rejected the E2B team Secret update with HTTP ${result.status}.`);
