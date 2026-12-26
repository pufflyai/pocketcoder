FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile \
  && bun build packages/gateway/src/server.ts --target bun --outfile /out/gateway.js

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS glibc-runtime
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN --mount=type=bind,source=deploy/image/glibc-root.sh,target=/glibc-root.sh sh /glibc-root.sh gateway

FROM scratch
COPY --from=glibc-runtime /rootfs/ /
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /out/gateway.js /opt/pocketcoder/gateway.js
ENV HOME=/tmp \
  SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  POCKETCODER_GATEWAY_CONFIG=/run/pocketcoder-gateway/config.json \
  POCKETCODER_GATEWAY_SESSIONS=/var/lib/pocketcoder-gateway/sessions.sqlite
USER 1000:1000
EXPOSE 8080
CMD ["/usr/local/bin/bun", "--no-env-file", "/opt/pocketcoder/gateway.js"]
