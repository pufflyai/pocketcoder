FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS dependencies

WORKDIR /opt/pocketcoder
COPY . .
RUN bun install --filter @pstdio/pocketcoder-rivet-worker --production --frozen-lockfile \
  && bun ./deploy/rivet/write-workspace-descriptor.ts \
  && chmod -R a+rX /opt/pocketcoder

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2
WORKDIR /opt/pocketcoder
COPY --from=dependencies /usr/local/bin/bun /usr/local/bin/bun
COPY --from=dependencies /opt/pocketcoder /opt/pocketcoder
ENV HOME=/tmp
USER 1000:1000
ENTRYPOINT []
CMD ["/usr/local/bin/bun", "--no-env-file", "/opt/pocketcoder/packages/rivet-worker/src/worker.ts"]
