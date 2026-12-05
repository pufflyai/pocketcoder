import { expect, test } from "bun:test";
import { runtimeTemplateDefinition } from "./workload-policy";

// A CI job whose tests start their own containers.
async function engineTemplate() {
  const raw = await Bun.file(new URL("../../../../examples/workloads/finite-process.json", import.meta.url)).json();
  raw.spec.network = { mode: "unrestricted" };
  raw.spec.containerEngine = { memory: "2Gi", diskBytes: 8 * 1024 ** 3 };
  return raw;
}

test("a CI job may ask for its own container engine", async () => {
  const parsed = runtimeTemplateDefinition(await engineTemplate());
  expect(parsed.workload?.spec.containerEngine).toEqual({ memory: "2Gi", diskBytes: 8 * 1024 ** 3 });
});

test("only an unrestricted CI job may ask for a container engine", async () => {
  // The engine can make the job root in its VM, where it could bypass the in-VM egress companion.
  const restricted = await engineTemplate();
  restricted.spec.network = { mode: "restricted", allow: [] };
  expect(() => runtimeTemplateDefinition(restricted)).toThrow("container engine requires unrestricted networking");
  const service = await Bun.file(new URL("../../../../examples/templates/rivet-pi.json", import.meta.url)).json();
  service.spec.network = { mode: "unrestricted" };
  service.spec.containerEngine = { memory: "2Gi", diskBytes: 1024 ** 3 };
  expect(() => runtimeTemplateDefinition(service)).toThrow("container engine requires the finite-process profile");
  const unsized = await engineTemplate();
  unsized.spec.containerEngine = { memory: "2Gi" };
  expect(() => runtimeTemplateDefinition(unsized)).toThrow();
});
