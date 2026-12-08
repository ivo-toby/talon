# MCP authentication

Read this when an MCP server needs a token or OAuth.

For static HTTP tokens or stdio credentials, use `${ENV_VAR}` placeholders
and keep the values in `.env`:

```bash
talonctl add-mcp --skill work-search --name internal-search --transport http \
  --url https://search.example.com/mcp \
  --headers 'Authorization=Bearer ${SEARCH_API_TOKEN}'
talonctl env-check
```

For OAuth, use an HTTPS resource URL, add the server with `--auth oauth2`, then
authorize it from the host browser:

```bash
talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
talonctl auth-mcp work-search:glean --docker
```

If the authorization server does not support Dynamic Client Registration,
provide `--client-id-env`, pin it with `--authorization-server-issuer https://<issuer>`,
and optionally set `--client-secret-env` when adding it.
The optional `--token-endpoint-auth-method` is `client_secret_post` or
`client_secret_basic`. The starter publishes the temporary OAuth callback on
`127.0.0.1:8788` only; custom `--port` values must match the Compose mapping.
The daemon reads the new token bundle on its next agent run, so no restart is
needed. `env-check` scans MCP headers, stdio env values, and OAuth client
references without showing secret values.
On OAuth-backed runs, native shell/filesystem tools are disabled while Talon
tools and configured MCP servers remain available. Codex CLI is rejected
because it cannot disable those built-ins; this is not OS-level isolation from
same-user processes. Use `--scopes` to request only the OAuth scopes the persona
needs; Talon does not automatically request every advertised scope.
Re-run `auth-mcp` after changing the MCP resource URL or configured scopes;
cached credentials are bound to both.
Talon expands MCP header/stdio env references once and rejects resulting
values that still look like provider environment-variable syntax.
