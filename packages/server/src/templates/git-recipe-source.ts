import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, type GitTemplateSource } from "@pstdio/pocketcoder-contracts";
import { fetch as fetchGit, type HttpClient, init, readBlob, readCommit } from "isomorphic-git";

const PACK_BYTES = 16 * 1024 * 1024;
const RECIPE_BYTES = 1024 * 1024;

async function* boundedBody(body: ReadableStream<Uint8Array>) {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > PACK_BYTES) throw new Error("Git response exceeds the recipe repository limit.");
    yield chunk;
  }
}

function gitHttp(repository: string): HttpClient {
  const signal = AbortSignal.timeout(15_000);
  return {
    async request({ url, method, headers, body }) {
      // Only Git's two read endpoints on the operator-approved repository may be contacted.
      if (url !== `${repository}/info/refs?service=git-upload-pack` && url !== `${repository}/git-upload-pack`)
        throw new Error("Unexpected Git endpoint.");
      const response = await fetch(url, {
        method,
        headers,
        body: body && Buffer.concat(await Array.fromAsync(body)),
        redirect: "error",
        signal,
      });
      return {
        url,
        method,
        headers: Object.fromEntries(response.headers),
        statusCode: response.status,
        statusMessage: response.statusText,
        body: response.body ? boundedBody(response.body) : undefined,
      };
    },
  };
}

export async function readGitRecipe(source: GitTemplateSource) {
  const dir = await mkdtemp(join(tmpdir(), "pocketcoder-recipe-"));
  try {
    await init({ fs, dir });
    await fetchGit({
      fs,
      dir,
      http: gitHttp(source.url),
      url: source.url,
      remoteRef: source.revision,
      depth: 1,
      singleBranch: true,
    });
    await readCommit({ fs, dir, oid: source.revision });
    const { blob } = await readBlob({ fs, dir, oid: source.revision, filepath: source.path });
    if (blob.byteLength > RECIPE_BYTES) throw new Error("Git recipe exceeds the file size limit.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob)) as unknown;
  } catch {
    // Git errors may include response bodies. Keep remote content out of API errors and logs.
    throw new ApiError("validation.invalid", "Could not read the JSON recipe at the pinned Git commit.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
