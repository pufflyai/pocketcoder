# Authentication gateway

The optional gateway gives developers browser sign-in and gives automation a separate machine token. It sends workspace requests to the configured controller with short-lived keys. The controller checks each request against the configured principal. Template grants limit launches. Workspace reads and cancellation still apply to workspaces the principal already owns.

## Configure a deployment

Register a desktop OpenID Connect client that supports a loopback redirect and PKCE. Use a provider that signs ID tokens with RS256. Keep the gateway’s configuration in private operator storage. Give the gateway a public HTTPS origin and place it behind your own TLS ingress. Use a trusted network between the gateway and any HTTP controller.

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

For Docker Compose, include `deploy/compose/gateway.yaml` and set `POCKETCODER_GATEWAY_CONFIG_FILE` and `POCKETCODER_GATEWAY_STATE_DIR` to private absolute paths. Mount the configuration read-only and preserve the session directory across upgrades. The container runs as UID 1000.

For Kubernetes, use `deploy/kubernetes/gateway` as a base. Pin the gateway image digest in your overlay and create `pocketcoder-gateway-config` with a `config.json` entry. Point your ingress at the gateway Service on port 8080. Keep one replica for the SQLite session database.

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
