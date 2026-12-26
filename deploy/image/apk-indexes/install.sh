#!/bin/sh
# Install the workspace and egress base packages from the same reviewed inputs.
set -eu
cd /var/cache/apk
cp "/indexes/$TARGETARCH/"* .
sha256sum -c SHA256SUMS
touch APKINDEX.*.tar.gz
version=$(cat busybox.version)
set -- "$@" "busybox=$version" "busybox-binsh=$version" "ssl_client=$version"
apk add libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 "$@"
rm -rf /var/cache/apk/*
