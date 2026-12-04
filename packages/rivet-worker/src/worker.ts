// The PocketCoder Rivet worker. It connects out to the Rivet Engine and runs workspace actors.
// RIVET_ENDPOINT, RIVET_NAMESPACE and RIVET_POOL select the Engine pool.
import { readFileSync } from "node:fs";
import { setup } from "rivetkit";
import { workspace } from "./workspace-actor";

// The token comes from a mounted file, not the environment, so nothing the worker starts inherits it.
const token = readFileSync(process.env.RIVET_TOKEN_FILE ?? "/run/secrets/rivet/token", "utf8").trim();
setup({ use: { workspace }, token }).start();
