import { expect, test } from "bun:test";
import { runtimeTemplateDefinition } from "./workload-policy";

// A CI job whose tests start their own containers.
async function engineTemplate() {
  const raw = await Bun.file(new URL("../../../../examples/workloads/finite-process.json", import.meta.url)).json();
  raw.spec.network = { mode: "unrestricted" };
  raw.spec.containerEngine = { memory: "2Gi" };
  return raw;
}

test("a CI job may ask for its own container engine", async () => {
  const parsed = runtimeTemplateDefinition(await engineTemplate());
  expect(parsed.workload?.spec.containerEngine).toEqual({ memory: "2Gi" });
});

test("the engine memory meets Docker's minimum", async () => {
  const raw = await engineTemplate();
  for (const memory of ["0Mi", "5Mi", "0Gi"]) {
    raw.spec.containerEngine.memory = memory;
    expect(() => runtimeTemplateDefinition(raw)).toThrow("at least 6Mi");
  }
  raw.spec.containerEngine.memory = "6Mi";
  expect(runtimeTemplateDefinition(raw).workload?.spec.containerEngine?.memory).toBe("6Mi");
});

test("only an unrestricted CI job may ask for a container engine", async () => {
  // The engine can make the job root in its VM, where it could bypass the in-VM egress companion.
  const restricted = await engineTemplate();
  restricted.spec.network = { mode: "restricted", allow: [] };
  expect(() => runtimeTemplateDefinition(restricted)).toThrow("container engine requires unrestricted networking");
  const service = await Bun.file(new URL("../../../../examples/templates/rivet-pi.json", import.meta.url)).json();
  service.spec.network = { mode: "unrestricted" };
  service.spec.containerEngine = { memory: "2Gi" };
  expect(() => runtimeTemplateDefinition(service)).toThrow("container engine requires the finite-process profile");
  const unsized = await engineTemplate();
  unsized.spec.containerEngine = {};
  expect(() => runtimeTemplateDefinition(unsized)).toThrow();
});
