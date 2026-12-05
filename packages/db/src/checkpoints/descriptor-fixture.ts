import { fstatSync, readdirSync } from "node:fs";

function openDescriptorIdentities() {
  const identities = new Set<string>();
  for (const descriptor of readdirSync("/dev/fd")) {
    try {
      const stat = fstatSync(Number(descriptor), { bigint: true });
      identities.add(`${descriptor}:${stat.dev}:${stat.ino}:${stat.mode}`);
    } catch (error) {
      // The enumeration descriptor or another owner's descriptor may have closed.
      if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
    }
  }
  return identities;
}

export function trackNewDescriptors() {
  const before = openDescriptorIdentities();
  return () => openDescriptorIdentities().difference(before);
}
