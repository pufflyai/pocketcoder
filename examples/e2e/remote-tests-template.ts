// The `remote-tests` CI template that the remote-testing extension runs. Each workspace checks
// out one pinned commit of the template's repository; its one job runs the caller's command
// there and keeps the job log, a report and the named artifacts after the workspace is gone.
import { parseWorkloadTemplate } from "@pstdio/pocketcoder-contracts";

const ROOT = "/workspace";

// Runs as the job. It reads its input with Bun, so the shell never evaluates it, and copies
// the artifacts even when the command fails, times out or is canceled.
export const RUNNER = String.raw`set -u
field() { FIELD="$1" bun -e 'const v = JSON.parse(process.env.POCKETCODER_OPERATION_INPUT)[process.env.FIELD]; process.stdout.write(Array.isArray(v) ? v.join("\n") : String(v ?? ""))'; }
# A cancel signals this whole process group, so the log copy ignores it and keeps the last lines.
exec > >(trap '' TERM INT; exec tee -a /outputs/job.log) 2>&1
tee_pid=$!
cd ${ROOT}
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
revision=$(field revision)
head=$(git rev-parse HEAD)
if [ "$head" != "$revision" ]; then echo "remote-test: checkout is $head, not $revision"; exit 125; fi
base_ref=$(field baseRef)
base_sha=$(field baseSha)
# The base ref points where the caller's own clone has it, so the merge base matches theirs.
git update-ref "refs/remotes/$base_ref" "$base_sha" || { echo "remote-test: base $base_sha is missing"; exit 125; }
# Keep scratch and the checkout on the same disk but outside each other's directory tree.
scratch=$(mktemp -d "${ROOT}/.remote-test.XXXXXX") || exit 125
checkout="$scratch/checkout"
mkdir -p "$checkout" "$scratch/tmp" "$scratch/home" || exit 125
find ${ROOT} -mindepth 1 -maxdepth 1 ! -path "$scratch" -exec mv -t "$checkout" -- {} + || exit 125
cd "$checkout" || exit 125
export HOME="$scratch/home" TMPDIR="$scratch/tmp" BUN_INSTALL_CACHE_DIR="$scratch/bun-cache"
started=$(date -u +%FT%TZ)
echo "remote-test: $head, $base_ref at $base_sha, merge base $(git merge-base HEAD "$base_ref")"
# Keep timeout's own diagnostics apart from command output. Escalate before the VM's grace ends.
timeout_log="$scratch/timeout.stderr"
locale_set=false
job_locale=
if [ -v LC_ALL ]; then locale_set=true; job_locale=$LC_ALL; fi
LC_ALL=C timeout --verbose --kill-after=5s "$(field timeoutSeconds)" bash -c '
  exec 1>&3 2>&4 3>&- 4>&-
  if [ "$1" = true ]; then export LC_ALL="$2"; else unset LC_ALL; fi
  exec bash -c "$3"
' runner "$locale_set" "$job_locale" "$(field command)" 3>&1 4>&2 2>"$timeout_log" &
job=$!
canceled=false
trap 'canceled=true; kill -TERM "$job" 2>/dev/null || true' TERM INT
wait "$job"; code=$?
while kill -0 "$job" 2>/dev/null; do wait "$job"; code=$?; done
# A successful command can leave other processes in its group.
if kill -TERM -- "-$job" 2>/dev/null; then
  sleep 0.2
  kill -KILL -- "-$job" 2>/dev/null || true
fi
timed_out=false
if [ "$canceled" = false ] && grep -q '^timeout: sending signal TERM to command ' "$timeout_log"; then
  timed_out=true
fi
echo "remote-test: exit $code"
# Read the last pattern even if it has no newline. Expand each glob without splitting spaces.
field artifacts | while IFS= read -r pattern || [ -n "$pattern" ]; do
  while IFS= read -r path; do
    [ -e "$path" ] && cp -R --parents -- "$path" /outputs/
  done < <(compgen -G "$pattern")
done
printf '{"head":"%s","baseRef":"%s","baseSha":"%s","mergeBase":"%s","exitCode":%s,"timedOut":%s,"startedAt":"%s","endedAt":"%s"}\n' \
  "$head" "$base_ref" "$base_sha" "$(git merge-base HEAD "$base_ref")" "$code" "$timed_out" "$started" "$(date -u +%FT%TZ)" > /outputs/remote-test.json
exec >&- 2>&-
# A detached writer can still hold the pipe. Give the log reader a bounded drain.
if ! timeout 3s bash -c 'while kill -0 "$1" 2>/dev/null; do sleep 0.05; done' reader "$tee_pid"; then
  kill -KILL "$tee_pid" 2>/dev/null || true
fi
wait "$tee_pid" || true
exit "$code"`;

export interface RemoteTestsOptions {
  image: string;
  runtime: { digest: string; protocol: string };
  adapterDigest: string;
  repositoryUrl: string;
  credentialPolicy?: string;
  resources: { cpu: string; memory: string };
  maxAge: string;
  checkoutBytes: number;
  exportBytes: number;
  exportFiles: number;
}

export function remoteTestsTemplate(options: RemoteTestsOptions) {
  const seconds = Number.parseInt(options.maxAge, 10) * (options.maxAge.endsWith("h") ? 3600 : 60);
  return parseWorkloadTemplate({
    apiVersion: "pocketcoder.dev/v1",
    kind: "Template",
    metadata: { name: "remote-tests" },
    spec: {
      version: "1.0.0",
      image: options.image,
      runtime: options.runtime,
      profile: "finite-process",
      adapters: {
        main: {
          kind: "process",
          digest: options.adapterDigest,
          protocol: "pocketcoder.process/v1",
          command: ["bash", "-c", RUNNER],
          env: { HOME: "/tmp" },
        },
      },
      operations: {
        run: {
          adapter: "main",
          inputSchema: {
            type: "object",
            properties: {
              command: { type: "string" },
              revision: { type: "string" },
              baseRef: { type: "string" },
              baseSha: { type: "string" },
              artifacts: { type: "array", items: { type: "string" } },
              timeoutSeconds: { type: "integer" },
            },
            required: ["command", "revision", "baseRef", "baseSha", "artifacts", "timeoutSeconds"],
            additionalProperties: false,
          },
          requiredCapabilities: [],
          outputRoots: ["/outputs"],
        },
      },
      source: {
        kind: "git",
        destinationMount: "worktree",
        repositories: {
          app: {
            url: options.repositoryUrl,
            ...(options.credentialPolicy ? { credentialPolicy: options.credentialPolicy } : {}),
          },
        },
      },
      services: {},
      previews: {},
      credentialSlots: {},
      resources: options.resources,
      network: { mode: "unrestricted" },
      security: {},
      lifecycle: {
        persistence: {
          mounts: [{ name: "worktree", target: ROOT, maxBytes: options.checkoutBytes, maxFiles: 2_000_000 }],
        },
        // The runner needs time to copy artifacts after a cancel stops the command.
        timeouts: {
          start: "5m",
          idle: options.maxAge,
          maxAge: options.maxAge,
          disconnectGrace: "60s",
          terminateGrace: "30s",
        },
      },
      limits: {
        deadlineSeconds: seconds,
        finalizationSeconds: 30,
        inputFileBytes: 1_048_576,
        stagedInputBytes: 8_388_608,
        inputFiles: 16,
        inFlightTransfers: 2,
        exportBytes: options.exportBytes,
        exportFiles: options.exportFiles,
        unreferencedInputRetentionSeconds: 600,
        exportRetentionSeconds: 86_400,
      },
    },
  }).manifest;
}
