FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS dependencies

WORKDIR /opt/pocketcoder
COPY . .
RUN bun install --filter @pstdio/pocketcoder-rivet-worker --production --omit=peer --frozen-lockfile \
  && bun ./deploy/rivet/write-workspace-descriptor.ts \
  && chmod -R a+rX /opt/pocketcoder

# Bun embeds TLS and compression. Drop unused system OpenSSL and its zlib
# dependency rather than carrying their vulnerable code into the runtime.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd AS glibc-base
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS glibc-runtime
COPY --from=glibc-base / /rootfs/
RUN rm /rootfs/usr/lib/*/libz.so.* \
    /rootfs/usr/lib/*/libcrypto.so.* /rootfs/usr/lib/*/libssl.so.* \
    /rootfs/var/lib/dpkg/status.d/zlib1g* /rootfs/var/lib/dpkg/status.d/libssl3t64* \
  && rm -rf /rootfs/usr/lib/*/engines-3 /rootfs/usr/lib/*/ossl-modules \
    /rootfs/usr/share/doc/zlib1g /rootfs/usr/share/doc/libssl3t64 \
    /rootfs/usr/share/lintian/overrides/libssl3t64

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
