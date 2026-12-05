import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A short-lived self-signed certificate for a local HTTPS issuer. The controller trusts it through
// POCKETCODER_ISSUER_CA_FILE. host is an extra IP the certificate names, for a remote controller.
export async function localIssuerTls(host = "127.0.0.1") {
  const directory = await mkdtemp(join(tmpdir(), "pc-local-issuer-"));
  const keyPath = join(directory, "key.pem");
  const certificatePath = join(directory, "cert.pem");
  try {
    const child = Bun.spawn(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        `subjectAltName=IP:127.0.0.1,IP:${host},DNS:localhost`,
        "-keyout",
        keyPath,
        "-out",
        certificatePath,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    if (await child.exited) throw new Error("Could not create local issuer certificate");
    await chmod(keyPath, 0o600);
    return { key: await readFile(keyPath, "utf8"), ca: await readFile(certificatePath, "utf8") };
  } finally {
    // The key stays in this process's memory only.
    await rm(directory, { recursive: true, force: true });
  }
}
