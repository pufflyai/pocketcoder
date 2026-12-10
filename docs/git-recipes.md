# Publish a pinned Git recipe

A recipe is a JSON file in a reviewed Git repository. It contains a canonical
`pocketcoder.dev/v1` manifest whose `kind` selects its runtime. The manifest
pins the workload image, supervisor and adapter. It also declares the operation
capabilities, resource limits and model gateway. The controller reads the recipe
at a full Git commit and records the result under the manifest's name and version.

## Build and review the recipe

For E2B, use the [default Pi recipe](../examples/recipes/e2b/default-pi/recipe.json)
with a published Pi image. Replace the example image and runtime and adapter
digests with the values from the published image and its
`/opt/pocketcoder/workload.json`. Set the gateway address and model, and bind
the gateway's credential slot to a controller-managed runtime issuer.

To add a command, use the [custom recipe](../examples/recipes/e2b/custom-tool/recipe.json)
and its [Dockerfile](../examples/recipes/e2b/custom-tool/Dockerfile). The
Dockerfile copies `recipe-tool` into the pinned base image. Pin any other tools
and reviewed source preparation in this image build, then publish the new
image and put its digest in `manifest.spec.image`.

```sh
docker build --build-arg BASE_IMAGE="$PI_IMAGE_AT_DIGEST" \
  -t "$CUSTOM_IMAGE_TAG" examples/recipes/e2b/custom-tool
docker push "$CUSTOM_IMAGE_TAG"
```

Keep these files together for review. Keep build credentials out of build
arguments, image layers and recipe files. Give Pi access to its gateway with
an expiring runtime credential slot. E2B recipes use fresh storage and a
digest-pinned image that the E2B builder can pull without a workspace secret.

For Rivet, set `manifest.kind` to `agent` and pin the worker image, runtime
and adapter digests in the service manifest. If the recipe also declares
`provider`, it must match the runtime selected by `kind`. Add each `.aospkg` in
`manifest.spec.packages` with its exact version, SHA-256 digest and command list.
agentOS installs only packages that match those pins. The catalog reports the
package names, versions, digests and commands. The workspace reports the same
recipe digest as its provider artifact.

Rivet recipes use fresh agentOS storage with disk and compute capacity managed
by the worker deployment. The controller records the manifest's CPU and memory
declarations. Workspace mounts, source checkouts and private network rules are
unsupported for standalone Rivet recipes.

## Publish from Git

1. Set `POCKETCODER_TEMPLATE_GIT_REPOSITORIES` on the controller to a
   comma-separated list of exact repository URLs. Use HTTPS with no credentials.
   The controller reads repositories without authentication and refuses redirects.
   Use small recipe repositories whose Git server supports fetching the selected
   commit by ID. The controller accepts a JSON file up to 1 MiB from a shallow
   Git response up to 16 MiB.
2. Commit the recipe and push the commit to that repository.
3. For E2B, build from the reviewed checkout with the same E2B and egress image
   settings as the controller. The E2B builder uses a pinned Ubuntu base and Docker
   release, loads the workload image, and tags the completed build. It reuses
   any ready build with the same base, build steps, images and VM size.

   ```sh
   bun run --cwd packages/drivers template:e2b /path/to/recipe.json
   ```

   Validate and publish on a controller configured for the recipe's provider.

   ```sh
   pcd templates validate-git "$RECIPE_URL" "$RECIPE_COMMIT" recipe.json
   pcd templates publish-git "$RECIPE_URL" "$RECIPE_COMMIT" recipe.json
   pcd templates list --json
   ```

4. Launch by the existing template name and version, for example
   `pcd workspaces create --template recipe-pi --version 1.0.1`.
   API and SDK callers use the same name and version. Managed profiles can
   keep their `templateVersion` set to the older version.

Publish updates under a new `manifest.spec.version`. The current active version
changes, and explicitly pinned workspaces and profiles keep their original
manifest, image, CPU and memory. E2B uses the VM build's disk size. The controller
rejects a recipe with `ephemeralStorage` because this runtime cannot enforce a
per-workload disk quota. Keep published E2B builds and their `pc-build-…` tags
for as long as a published version can launch. The driver checks the tag against
the stored build and checks the guest build stamp before starting the workload.
A missing or moved tag fails the launch. Normal rebuilds
move the default alias without moving those tags.

An existing inline template can keep its name and launch settings. Wrap its
canonical workload manifest in `{ "provider": "e2b", "manifest": ... }`, use a new
version and publish from Git. Existing versions keep their inline behavior.
An alpha template needs to move its harness into a canonical image and service
declaration first. See [canonical templates](templates.md) and
[the E2B setup guide](e2b-rivet.md).

## Check two revisions on E2B

Run the live check from a host that can reach E2B and the published images.
Use the E2B settings in the [setup guide](e2b-rivet.md).

```sh
bun run example:e2e:e2b-git-recipes --image "$PI_IMAGE_AT_DIGEST" \
  --custom-image "$CUSTOM_IMAGE_AT_DIGEST"
```

The check compares the HTTP, SDK and CLI catalogs, then starts the older
revision after publishing the newer one. It verifies both provider builds,
the VM sizes, the container limits and the installed commands.

On a Docker host, exercise two Git-published Rivet revisions with real agentOS
packages and the installed client.

```sh
bun run example:e2e:rivet-cli-recipe --git-recipes
```

Add `--full` to run the separate concurrent chat and credential lifecycle checks
against the Git-published recipes.
