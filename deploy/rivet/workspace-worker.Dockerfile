FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS dependencies

WORKDIR /opt/pocketcoder
COPY . .
RUN bun install --filter @pstdio/pocketcoder-rivet-worker --production --omit=peer --frozen-lockfile \
  && bun ./deploy/rivet/write-workspace-descriptor.ts \
  && chmod -R a+rX /opt/pocketcoder

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS glibc-runtime
COPY --from=dependencies /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN --mount=type=bind,source=deploy/image/glibc-root.sh,target=/glibc-root.sh sh /glibc-root.sh rivet-worker

FROM scratch
COPY --from=glibc-runtime /rootfs/ /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
WORKDIR /opt/pocketcoder
COPY --from=dependencies /usr/local/bin/bun /usr/local/bin/bun
COPY --from=dependencies /opt/pocketcoder/package.json /opt/pocketcoder/workload.json ./
COPY --from=dependencies /opt/pocketcoder/node_modules ./node_modules
COPY --from=dependencies /opt/pocketcoder/packages/auth ./packages/auth
COPY --from=dependencies /opt/pocketcoder/packages/contracts ./packages/contracts
COPY --from=dependencies /opt/pocketcoder/packages/db ./packages/db
COPY --from=dependencies /opt/pocketcoder/packages/rivet-worker ./packages/rivet-worker
COPY --from=dependencies /opt/pocketcoder/packages/runtime-contracts ./packages/runtime-contracts
COPY --from=dependencies /opt/pocketcoder/packages/runtime-core ./packages/runtime-core
COPY --from=dependencies /opt/pocketcoder/packages/supervisor ./packages/supervisor
ENV HOME=/tmp
USER 1000:1000
ENTRYPOINT []
CMD ["/usr/local/bin/bun", "--no-env-file", "/opt/pocketcoder/packages/rivet-worker/src/worker.ts"]
