ARG BASE_IMAGE=pocketcoder-workspace:dev
FROM ${BASE_IMAGE}
USER root
ARG TARGETARCH
COPY apk-indexes/$TARGETARCH/ /var/cache/apk/
# apk must use the reviewed indexes even when their source timestamps are old.
RUN cd /var/cache/apk \
  && sha256sum -c SHA256SUMS \
  && touch APKINDEX.*.tar.gz \
  && apk add sqlite-libs=3.54.1-r1 cups-libs=2.4.21-r0 chromium=158.0.8127.107-r0 font-dejavu=2.37-r6 \
  && rm -rf /var/cache/apk/*
COPY browser-harness.ts /opt/pocketcoder/browser-harness.ts
USER 10001:10001
