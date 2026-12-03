import { expect, test } from "bun:test";
import { e2bTemplateAlias, e2bVmResources } from "./template-recipe";

const workload = `registry.example/workspace@sha256:${"a".repeat(64)}`;
const egress = `registry.example/egress@sha256:${"b".repeat(64)}`;
const vm = { cpuCount: 3, memoryMB: 3072 };

test("names one E2B build per set of digest-pinned workload images and VM size", () => {
  const alias = e2bTemplateAlias([workload, egress], vm);
  expect(alias).toMatch(/^pocketcoder-[0-9a-f]{20}$/);
  expect(e2bTemplateAlias([egress, workload], vm)).toBe(alias);
  expect(e2bTemplateAlias([workload], vm)).not.toBe(alias);
  expect(e2bTemplateAlias([workload, `registry.example/egress@sha256:${"c".repeat(64)}`], vm)).not.toBe(alias);
  expect(e2bTemplateAlias([workload, egress], { ...vm, memoryMB: 4096 })).not.toBe(alias);
});

test("refuses images that a later build could resolve differently", () => {
  expect(() => e2bTemplateAlias(["registry.example/workspace:latest"], vm)).toThrow("digest-pinned");
  expect(() => e2bTemplateAlias([], vm)).toThrow("digest-pinned");
});

test("sizes the VM in whole even CPUs, as E2B requires, with memory beside the workload limit", () => {
  expect(e2bVmResources({ cpu: "2", memory: "2Gi" })).toEqual({ cpuCount: 2, memoryMB: 3072 });
  expect(e2bVmResources({ cpu: "3", memory: "512Mi" })).toEqual({ cpuCount: 4, memoryMB: 1536 });
  expect(e2bVmResources({ cpu: "500m", memory: "513Mi" })).toEqual({ cpuCount: 2, memoryMB: 1538 });
});
