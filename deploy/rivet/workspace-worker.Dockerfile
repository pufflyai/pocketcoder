FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4

WORKDIR /opt/pocketcoder
COPY . .
RUN bun install --frozen-lockfile \
  && bun ./deploy/rivet/write-workspace-descriptor.ts

ENV HOME=/tmp
USER 1000:1000
ENTRYPOINT []
CMD ["bun", "--no-env-file", "/opt/pocketcoder/packages/rivet-worker/src/worker.ts"]
