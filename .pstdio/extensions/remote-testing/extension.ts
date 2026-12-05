import { defineExtension, defineSkill, packageAsset } from "@pstdio/sdk/extensions";
import { cancel, listRuns, run, showRun, status } from "./src/commands";
import { connection } from "./src/connection";
import { settingsSchema } from "./src/settings";

export default defineExtension({
  settings: { properties: settingsSchema },
  connections: [connection],
  commands: [status, run, showRun, listRuns, cancel],
  skills: [
    defineSkill({
      id: "run-tests-remotely",
      title: "Run tests remotely",
      description: "Run a repository's tests on a pushed commit in an isolated PocketCoder workspace.",
      source: packageAsset("./skills/run-tests-remotely", import.meta.url),
    }),
  ],
});
