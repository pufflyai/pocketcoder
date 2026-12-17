ARG BASE_IMAGE=pocketcoder-workspace:dev
# Alpine 3.24 arm64 still lacks the SQLite and CUPS fixes. Pin only these
# signed libraries, without enabling other repositories for the browser.
FROM scratch AS libs-amd64
ADD --checksum=sha256:62a785ac27234323eff314f85dde8ab5f90b5a85874d7823e796707a77b209e5 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/sqlite-libs-3.54.1-r1.apk /sqlite-libs.apk
FROM scratch AS libs-arm64
ADD --checksum=sha256:47956ca05a5c48405bfc65f12f7354ccc13e2eebc0410c350cc92ffc10fd1ba1 https://dl-cdn.alpinelinux.org/alpine/edge/main/aarch64/sqlite-libs-3.55.0-r0.apk /sqlite-libs.apk
ADD --checksum=sha256:b1ffcd0296f214e398fad88ba964a351c5e2db6988af920b6e041362a947fd99 https://dl-cdn.alpinelinux.org/alpine/v3.25/main/aarch64/cups-libs-2.4.21-r0.apk /cups-libs.apk
FROM libs-${TARGETARCH} AS libs
FROM ${BASE_IMAGE}
USER root
ARG TARGETARCH
COPY apk-indexes/$TARGETARCH/ /var/cache/apk/
# apk must use the reviewed indexes even when their source timestamps are old.
RUN --mount=from=libs,target=/libs cd /var/cache/apk \
  && sha256sum -c SHA256SUMS \
  && touch APKINDEX.*.tar.gz \
  && apk add /libs/*.apk chromium=158.0.8127.107-r0 font-dejavu=2.37-r6 \
  && rm -rf /var/cache/apk/*
COPY browser-harness.ts /opt/pocketcoder/browser-harness.ts
USER 10001:10001
