import { defineExtension, packageAsset } from "@pstdio/sdk/extensions";
import { createMachineHarness } from "./src/agent";

export default defineExtension({
  translations: { fr: packageAsset("./l10n/fr.json", import.meta.url) },
  harnesses: [createMachineHarness()],
});
