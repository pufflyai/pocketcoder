# Authentication gateway

The optional gateway gives developers browser sign-in and gives automation a separate machine token. It sends workspace requests to the configured controller with short-lived keys. The controller checks each request against the configured principal. Template grants limit launches. Workspace reads and cancellation still apply to workspaces the principal already owns.

## Configure a deployment

Register a desktop OpenID Connect client that supports a loopback redirect and PKCE. Use a provider that signs ID tokens with RS256 or EdDSA. Keep the gateway’s configuration in private operator storage. Give the gateway a public HTTPS origin and place it behind your own TLS ingress. Use a trusted network between the gateway and any HTTP controller.

```json
{
  "issuer": "https://identity.example.com",
  "clientId": "example-desktop-client",
  "publicOrigin": "https://gateway.example.com",
  "tenants": [
    {
      "email": "developer@example.com",
      "controller": "http://pocketcoder-controller:7080",
      "principalId": "58f49a77-a6bd-4b6f-8315-072d7b70fa93",
      "templates": ["example"],
      "issuerKey": "pkt_replace_with_a_delegated_issuer_key"
    }
  ],
  "machines": []
}
```

A developer grant accepts a configured OpenID subject, verified email address, or both. When both are present the identity must satisfy both. The issuer key needs `keys:write` and authority over the target principal and granted templates. Give it enough remaining validity to issue one-hour keys. Store it outside workspace pods and rotate it before it expires. For automatic rotation, set `issuerKeyFile` instead of `issuerKey` and mount the rotated token at that absolute path. The gateway reads the file each time it issues a controller key. In Kubernetes, mount the Secret as a volume so the mounted file receives rotation updates.

Use a unique controller principal ID for each developer and machine identity configured on a gateway. Give managed principals distinct names across controllers because the controller derives their IDs from those names.

The gateway keeps workspace log responses to at most 12 chunks per page and conversation history to at most three messages per page. Use the returned cursor to read the next page. If a conversation page still exceeds 5 MiB, request fewer messages.

Finite jobs use the standard workspace and execution routes. Grant the identity
`services:relay` to run a declared operation, plus `attachments:write` for
uploaded inputs and `outputs:read` for retained files. The gateway accepts up to
16 MiB per attachment and streams retained files. The controller still applies
the template's limits.

For Docker Compose, include `deploy/compose/gateway.yaml` and set `POCKETCODER_GATEWAY_CONFIG_FILE` and `POCKETCODER_GATEWAY_STATE_DIR` to private absolute paths. Keep the config file private and readable by container UID 1000. Before starting Compose with SQLite, create the state directory with owner UID 1000, group GID 1000, and mode `0700`. Preserve this directory across upgrades. Compose mounts the configuration read-only.

For Kubernetes, use `deploy/kubernetes/gateway` as a base. Pin the gateway image digest in your overlay and create `pocketcoder-gateway-config` with a `config.json` entry. Point your ingress at the gateway Service on port 8080. Keep one replica for the SQLite session database.

### Run the optional account service

The gateway can serve a Better Auth account service backed by PostgreSQL. Register a Google **Web application** callback at `https://<gateway-host>/api/auth/callback/google`. Put `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` in private operator settings. Generate a random Better Auth secret of at least 32 characters. Keep its value stable across replicas and upgrades.

Set `issuer` to `publicOrigin` in the gateway settings and choose a public `clientId`, for example `pocketcoder-cli`. The account service sets up this native client with a loopback callback and PKCE. The CLI uses the published OpenID configuration without a Google client secret.

- **Compose**. Include `deploy/compose/gateway-account.yaml` after `gateway.yaml`. Point `POCKETCODER_GATEWAY_ACCOUNT_ENV_FILE` at a private environment file containing the three account settings and `POCKETCODER_GATEWAY_DATABASE_URL`.
- **Kubernetes**. Use `deploy/kubernetes/gateway-postgres` as your base. Create `pocketcoder-gateway-database` with a `database-url` entry and `pocketcoder-gateway-account` with the three account settings. The PostgreSQL gateway can run multiple replicas. Its private database login needs schema creation and write access. Back up the database and keep the Better Auth secret available for restores.

To use a separate account service, configure its HTTPS `issuer` and native `clientId`, then omit the embedded account settings. Keep the same Workspaces enrollments or map the new issuer's identities to the existing controller principals. Users sign in again when the issuer changes. The PostgreSQL session store also works with an external issuer.

## Connect as a developer

```sh
pcd auth login https://gateway.example.com
pcd templates list
pcd auth logout
```

Set `OIDC_DESKTOP_CLIENT_SECRET` on the device if your identity provider requires it. Active sessions renew controller access on request. The session expires after 30 days of inactivity. Logout revokes the saved session.

## Connect as a machine

Create a separate controller principal for each machine with the templates and actions it needs. In the gateway configuration, add a machine entry with `controller`, `principalId`, `templates`, an issuer key or issuer key file, and any specific `scopes`. Set `expiresAt` to an ISO timestamp. Generate 32 random bytes, encode them with base64url, and prefix the result with `pdm_`. Put the SHA-256 digest of the complete token in `tokenDigest`. Give the plaintext token only to the client’s secret store.

For a machine-only deployment, use an empty `tenants` array and omit both identity provider fields.

Set `POCKETCODER_URL` to the gateway’s HTTPS origin and `POCKETCODER_KEY` to the machine token. The gateway renews the controller key during use and caps it at the machine token’s expiry. To revoke access, remove that entry, restart the gateway, and disable the corresponding principal when retiring the machine. Use a fresh principal for a narrower template grant if the machine should lose access to existing workspaces.
