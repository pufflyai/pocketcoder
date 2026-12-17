#!/bin/sh
# Install the workspace and egress base packages from the same reviewed inputs.
set -eu
cd /var/cache/apk
cp "/indexes/$TARGETARCH/"* .
sha256sum -c SHA256SUMS
touch APKINDEX.*.tar.gz
version=$(cat busybox.version)
if [ "$TARGETARCH" = arm64 ]; then
  # Alpine 3.24 arm64 still lacks the fix for CVE-2026-38754. Fetch only
  # the three signed BusyBox packages, without enabling a newer repository.
  for package in busybox busybox-binsh ssl_client; do
    file="$package-$version.apk"
    wget -q "https://dl-cdn.alpinelinux.org/alpine/v3.25/main/aarch64/$file"
    set -- "$@" "./$file"
  done
  sha256sum -c busybox.sha256
else
  set -- "$@" "busybox=$version" "busybox-binsh=$version" "ssl_client=$version"
fi
apk add libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 "$@"
rm -rf /var/cache/apk/*
