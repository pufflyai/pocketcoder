#!/bin/sh
# Build the same shell-free Ubuntu runtime for services and the workspace.
# The build image supplies TLS roots only until APT installs the signed bundle.
set -eu
export DEBIAN_FRONTEND=noninteractive
sed -i 's|^URIs:.*|URIs: https://snapshot.ubuntu.com/ubuntu/20261226T000000Z/|;s/^Components:.*/Components: main/;s/ noble-backports//' /etc/apt/sources.list.d/ubuntu.sources
apt-get update --error-on=any
apt-get install -y --no-install-recommends libc6=2.39-0ubuntu8.14 \
  libgomp1=14.2.0-4ubuntu2~24.04.2 ca-certificates=20261130ubuntu0.24.04.1 tzdata=2026f-0ubuntu0.24.04.1

mkdir -p /rootfs/var/lib/dpkg/status.d
install -d -m 1777 /rootfs/tmp
cp -a --parents /etc/lsb-release /etc/os-release /usr/lib/os-release /etc/nsswitch.conf /etc/passwd /etc/group \
  /etc/ssl/certs/ca-certificates.crt /usr/share/zoneinfo /lib /rootfs/
if [ -L /lib64 ]; then cp -a /lib64 /rootfs/; fi

# Keep the loader and top-level shared libraries, without tools or gconv modules.
# Preserve each package's real version, architecture and license for scanning.
record() {
  dpkg-query -s "$1" > "/rootfs/var/lib/dpkg/status.d/$1"
  cp -L --parents "/usr/share/doc/$1/copyright" /rootfs/
}
for package in libc6 libgcc-s1 libstdc++6 libgomp1 libzstd1; do
  dpkg-query -L "$package" | grep -E '^/usr/lib(64)?/([^/]+-linux-gnu/)?[^/]+\.so\.' | xargs cp -a --parents --target-directory=/rootfs/
  record "$package"
done
record ca-certificates
record tzdata
if [ "$1" = server ]; then
  cp --parents /usr/bin/du /rootfs/
  record coreutils
fi
