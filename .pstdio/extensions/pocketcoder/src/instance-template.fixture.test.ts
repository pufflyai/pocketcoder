export async function legacyInstanceTemplate() {
  const manifest = await Bun.file(
    new URL("../../../../examples/workloads/finite-process.json", import.meta.url),
  ).json();
  return { ...manifest, kind: "Template" };
}
