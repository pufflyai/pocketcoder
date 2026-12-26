# Workspace image for pocketcoder development and doctor probes: the
# pocketcoder-supervisor and native structured session producers. Templates install
# their own coding-agent CLI.
#
# Build from the repository root:
#   bun build packages/supervisor/src/index.ts --target bun --outdir deploy/image/dist
#   docker build -t pocketcoder-workspace:dev deploy/image

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS bun-glibc
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS glibc-runtime
COPY --from=bun-glibc /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN --mount=type=bind,source=glibc-root.sh,target=/glibc-root.sh sh /glibc-root.sh workspace

FROM scratch AS glibc
COPY --from=glibc-runtime /rootfs/ /

FROM oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a
ARG TARGETARCH
LABEL org.opencontainers.image.title="PocketCoder workspace" \
  org.opencontainers.image.source="https://github.com/pufflyai/pocketcoder" \
  io.pstdio.pocketcoder.bun.version="1.4.4" \
  dev.pstdio.pocketcoder.libc="glibc" \
  dev.pstdio.pocketcoder.glibc.root="/opt/glibc" \
  dev.pstdio.pocketcoder.glibc.base.digest="sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09"
# Apply Alpine security fixes while keeping the Bun base pinned.
RUN --mount=type=bind,source=apk-indexes,target=/indexes sh /indexes/install.sh
# Openbox needs a passwd record for the UID enforced by the workspace driver.
RUN addgroup -g 10001 pocketcoder \
  && adduser -D -H -u 10001 -G pocketcoder -h /tmp pocketcoder
# Checkpoint FFI needs glibc's real directory ABI. Keep Ubuntu metadata with
# its exact runtime bytes so the release gate can scan this root separately.
# Alpine desktop/browser programs keep their musl library search paths.
COPY --from=glibc / /opt/glibc/
COPY --from=bun-glibc /usr/local/bin/bun /usr/local/bin/bun
RUN case "$TARGETARCH" in \
      amd64) ln -s /opt/glibc/usr/lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu \
        && mkdir -p /lib64 \
        && ln -s /opt/glibc/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2 ;; \
      arm64) ln -s /opt/glibc/usr/lib/aarch64-linux-gnu /usr/lib/aarch64-linux-gnu \
        && ln -s /opt/glibc/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1 /lib/ld-linux-aarch64.so.1 ;; \
      *) exit 1 ;; \
    esac

COPY dist/index.js /opt/pocketcoder/supervisor.js
COPY echo-harness.ts /opt/pocketcoder/echo-harness.ts
COPY controller-probe.ts /opt/pocketcoder/controller-probe.ts
COPY pocketcoder-supervisor /usr/local/bin/pocketcoder-supervisor
COPY write-session-image.ts quiesce.ts /opt/pocketcoder/
RUN chmod 0755 /usr/local/bin/pocketcoder-supervisor && bun /opt/pocketcoder/write-session-image.ts echo

# Non-root by default; templates pin uid/gid 10001 and the driver enforces
# it. WORKDIR must be accessible to that uid (the oven/bun default of
# /home/bun/app is not).
WORKDIR /
USER 10001:10001
ENV HOME=/tmp

# CMD, not ENTRYPOINT: the template's reviewed command is passed by the
# driver and must replace this default, never be appended to it.
CMD ["pocketcoder-supervisor", "supervise", "--launch-input", "/run/pocketcoder/input"]
