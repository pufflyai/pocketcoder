# Pinned Alpine indexes

These are the signed Alpine v3.24 main and community indexes used by the workspace,
egress, desktop and browser images. Keeping their bytes here fixes the package resolver inputs
for a reviewed build. Refresh the signed indexes when the scanner flags a
package or an upstream mirror returns HTTP 404 for a pinned package.
The cache filenames come from apk and depend on the repository URL and architecture. Do not rename them.

| Architecture | Main | Community | BusyBox |
| --- | --- | --- | --- |
| amd64 | `v3.24.4-418-gfadb9acd04e` | `v3.24.4-421-g3d420d0d5e8` | `1.37.0-r35` |
| arm64 | `v3.24.4-418-gfadb9acd04e` | `v3.24.4-421-g3d420d0d5e8` | `1.37.0-r35` |

Alpine publishes packages for each architecture independently. Both the workspace
and egress recipes read the exact BusyBox pin from the architecture's
`busybox.version` file. Check it against `apk policy busybox` on each refresh.

`SHA256SUMS` binds the copied bytes. Installation still verifies the signed
indexes and each downloaded package against the base image's trusted keys.

To refresh both architectures, run this from the repository root:

```sh
for arch in amd64 arm64; do
  docker run --rm --platform "linux/$arch" --user 0 \
    --mount "type=bind,source=$PWD/deploy/image/apk-indexes/$arch,target=/out" \
    oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a \
    sh -ec 'apk update && cp /var/cache/apk/APKINDEX.*.tar.gz /out/ && cd /out && sha256sum APKINDEX.*.tar.gz > SHA256SUMS'
done
```

Review the printed revisions and changed hashes. Update the revisions above.
If the repository URLs change, remove the old cache files before refreshing.
If the new indexes drop a pinned package version, update the exact pin in its
recipe to a reviewed version available for the target architecture. Keep the OpenSSL
packages (`libcrypto3` and `libssl3`) and BusyBox packages (`busybox`,
`busybox-binsh` and `ssl_client`) in sync between the workspace and egress recipes.
Run full image qualification on both architectures before merging.
