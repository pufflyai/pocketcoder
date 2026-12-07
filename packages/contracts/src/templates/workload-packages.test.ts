import { expect, test } from "bun:test";
import { workloadFixture } from "./workload-fixtures.test";
import { agentSandboxSpec } from "./workload-packages";
import { parseWorkloadTemplate } from "./workload-template";

const DIGEST = `sha256:${"b".repeat(64)}`;

// A template that supplies one CLI to the agent's shell, with a token from its own credential slot.
function withPackage(change: (pkg: Record<string, unknown>) => void = () => {}) {
  const fixture = workloadFixture();
  const pkg: Record<string, unknown> = {
    name: "stand-in-cli",
    version: "1.0.0",
    url: "https://packages.example.com/stand-in-cli-1.0.0.aospkg",
    digest: DIGEST,
    commands: ["stand-in"],
    env: { STAND_IN_API_URL: "https://api.example.com", STAND_IN_TOKEN_FILE: "credentialSlot:cli" },
  };
  change(pkg);
  const spec: Record<string, unknown> = fixture.spec;
  spec.credentialSlots = {
    cli: {
      policyRef: "consumer-cli",
      policyVersion: "1",
      binding: "fixed-scope",
      delivery: "workspace-expiring-file",
      maxLeaseSeconds: 300,
    },
  };
  spec.packages = { cli: pkg };
  return fixture;
}

test("a template pins each package by version and digest, and the digest is part of the template's identity", () => {
  const parsed = parseWorkloadTemplate(withPackage());
  expect(parsed.manifest.spec.packages?.cli).toMatchObject({
    version: "1.0.0",
    digest: DIGEST,
    commands: ["stand-in"],
  });
  const other = parseWorkloadTemplate(
    withPackage((pkg) => {
      pkg.digest = `sha256:${"c".repeat(64)}`;
    }),
  );
  expect(other.digest).not.toBe(parsed.digest);
});

test("a template without packages keeps its earlier identity", () => {
  const parsed = parseWorkloadTemplate(workloadFixture());
  expect(parsed.manifest.spec).not.toHaveProperty("packages");
});

test("refuses packages that are not pinned, not reviewed for download, or that carry credentials", () => {
  const cases: [string, (pkg: Record<string, unknown>) => void][] = [
    ["digest", (pkg) => (pkg.digest = "sha256:short")],
    ["url", (pkg) => (pkg.url = "http://packages.example.com/stand-in.aospkg")],
    ["url", (pkg) => (pkg.url = "file:///opt/stand-in.aospkg")],
    ["commands", (pkg) => (pkg.commands = [])],
    ["commands", (pkg) => (pkg.commands = ["../escape"])],
    ["unknown credential slot", (pkg) => (pkg.env = { STAND_IN_TOKEN_FILE: "credentialSlot:missing" })],
    ["credentialSlot", (pkg) => (pkg.env = { STAND_IN_TOKEN: "a-literal-secret" })],
  ];
  for (const [message, change] of cases) expect(() => parseWorkloadTemplate(withPackage(change))).toThrow(message);
});

test("a mirror on the worker's own loopback may serve packages over plain HTTP", () => {
  for (const url of ["http://127.0.0.1:8080/p.aospkg", "http://localhost/p.aospkg", "http://[::1]:9/p.aospkg"]) {
    expect(() => parseWorkloadTemplate(withPackage((pkg) => (pkg.url = url)))).not.toThrow();
  }
});

test("two packages cannot supply the same command", () => {
  const fixture = withPackage();
  const spec: Record<string, unknown> = fixture.spec;
  const packages = spec.packages as Record<string, object>;
  spec.packages = { ...packages, again: { ...packages.cli, name: "again" } };
  expect(() => parseWorkloadTemplate(fixture)).toThrow("command");
});

test("the agent sandbox gets the network policy and each package with its credential slots as lease paths", () => {
  const { manifest } = parseWorkloadTemplate(withPackage());
  expect(agentSandboxSpec(manifest)).toEqual({
    network: { mode: "restricted", allow: [] },
    packages: [
      {
        name: "stand-in-cli",
        version: "1.0.0",
        url: "https://packages.example.com/stand-in-cli-1.0.0.aospkg",
        digest: DIGEST,
        commands: ["stand-in"],
        env: {
          STAND_IN_API_URL: "https://api.example.com",
          STAND_IN_TOKEN_FILE: "/run/pocketcoder/secrets/leases/consumer-cli",
        },
      },
    ],
  });
});
