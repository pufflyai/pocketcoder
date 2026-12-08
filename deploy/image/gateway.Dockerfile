FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile \
  && bun build packages/gateway/src/server.ts --target bun --outfile /out/gateway.js

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2 AS glibc-base
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS glibc-runtime
COPY --from=glibc-base / /rootfs/
RUN rm /rootfs/usr/lib/*/libz.so.* \
    /rootfs/usr/lib/*/libcrypto.so.* /rootfs/usr/lib/*/libssl.so.* \
    /rootfs/var/lib/dpkg/status.d/zlib1g* /rootfs/var/lib/dpkg/status.d/libssl3t64* \
  && rm -rf /rootfs/usr/lib/*/engines-3 /rootfs/usr/lib/*/ossl-modules \
    /rootfs/usr/share/doc/zlib1g /rootfs/usr/share/doc/libssl3t64 \
    /rootfs/usr/share/doc/openssl

FROM scratch
COPY --from=glibc-runtime /rootfs/ /
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /out/gateway.js /opt/pocketcoder/gateway.js
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  POCKETCODER_GATEWAY_CONFIG=/run/pocketcoder-gateway/config.json \
  POCKETCODER_GATEWAY_SESSIONS=/var/lib/pocketcoder-gateway/sessions.sqlite
USER 1000:1000
EXPOSE 8080
CMD ["/usr/local/bin/bun", "--no-env-file", "/opt/pocketcoder/gateway.js"]
