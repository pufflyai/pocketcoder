import { randomBytes } from "node:crypto";
import type { SessionRun } from "./producer";
import { PublicationSelectionSchema } from "./publication";

// Pi gets one endpoint per request. Rivet keeps one agent process per conversation, so its
// endpoint follows whichever request of that conversation is running.
export function publicationServer(active: () => SessionRun | undefined) {
  const token = randomBytes(32).toString("base64url");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16384,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/publish" ||
        request.headers.get("authorization") !== `Bearer ${token}`
      )
        return new Response("Forbidden", { status: 403 });
      try {
        const run = active();
        if (!run?.publishFile) throw new Error("No request is running");
        const selection = PublicationSelectionSchema.parse(await request.json());
        if (active() !== run) throw new Error("The publication request is no longer active");
        run.signal.throwIfAborted();
        return Response.json(run.publishFile(selection));
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : "File publication failed" },
          { status: 409 },
        );
      }
    },
  });
  return {
    environment: {
      POCKETCODER_PUBLICATION_URL: `http://127.0.0.1:${server.port}/publish`,
      POCKETCODER_PUBLICATION_TOKEN: token,
    },
    stop: () => server.stop(true),
  };
}

export function publicationInstructions(run: SessionRun) {
  if (!run.publishFile) return "";
  const policy = run.publicationPolicy;
  return `\n\nTo return a generated file, run: pocketcoder-supervisor session publish-file --file <path> --media-type <type>. This stages an immutable snapshot under this request. Its download becomes ready after the controller retains the result. Use --id <new-uuid> for a deliberate revision of an already published path. Allowed output roots: ${JSON.stringify(policy?.roots)}. Total publication limit: ${policy?.bytes} bytes and ${policy?.files} files.`;
}
