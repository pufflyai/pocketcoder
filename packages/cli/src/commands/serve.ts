import type { Argv } from "yargs";
import { addAction } from "./command";

export function addServeCommand(parser: Argv) {
  return addAction(
    parser,
    "serve",
    "Start the server with one private data folder",
    (command) =>
      command
        .option("dir", { type: "string", description: "Data folder (default: ./pc_data)" })
        .option("http", { type: "string", description: "Operator bind address (default: 127.0.0.1:8090)" }),
    async (flags) => {
      const [{ loadConfig }, { runPocketCoderServerUntilSignal }, { storeKind }] = await Promise.all([
        import("@pstdio/pocketcoder-server/config"),
        import("@pstdio/pocketcoder-server/lifecycle"),
        import("@pstdio/pocketcoder-server/store-config"),
      ]);
      const env = { ...process.env };
      // The embedded store keeps its keys in the data folder. PostgreSQL needs the pepper its
      // key digests were written with, so it comes from the environment.
      if (storeKind(env) === "pglite") {
        delete env.POCKETCODER_AUTH_PEPPER;
        delete env.POCKETCODER_EVENT_SIGNING_KEY;
      }
      if (typeof flags.dir === "string") env.POCKETCODER_DIR = flags.dir;
      if (typeof flags.http === "string") env.POCKETCODER_HTTP = flags.http;
      await runPocketCoderServerUntilSignal(loadConfig(env));
    },
  );
}
