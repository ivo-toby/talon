# MCP authentication

Read this file when the user adds an MCP server that needs a token, headers, environment credentials or OAuth.

For static HTTP tokens or stdio credentials, use a `${ENV_VAR}` placeholder
and store the actual value in `.env`:

```bash
npx talonctl add-mcp --skill work-search --name internal-search --transport http \
  --url https://search.example.com/mcp \
  --headers 'Authorization=Bearer ${SEARCH_API_TOKEN}'
npx talonctl env-check
```

For OAuth, use an HTTPS resource URL, `--auth oauth2`, and then authorize the server:

```bash
npx talonctl add-mcp --skill work-search --name glean --transport http \
  --url https://search.example.com/mcp --auth oauth2
npx talonctl auth-mcp work-search:glean
```

If the authorization server has no Dynamic Client Registration endpoint,
provide `--client-id-env` and, if required, `--client-secret-env` when adding
the server, and pin the issuer with `--authorization-server-issuer https://<issuer>`.
`--token-endpoint-auth-method` accepts `client_secret_post` or
`client_secret_basic`. On OAuth-backed runs, native shell/filesystem tools are
disabled while Talon tools and configured MCP servers remain available;
Codex CLI is rejected because it cannot disable those built-ins. Request only
needed scopes with `--scopes`; Talon does not request all provider-advertised
scopes automatically. Environment checks report variable names and status,
not values. Talon expands MCP header/stdIO env references once and rejects
resulting values that still look like provider environment-variable syntax.
Re-run `auth-mcp` after changing the MCP resource URL or configured
scopes; cached credentials are bound to both. For Docker Desktop, use `auth-mcp ... --docker`; see the Docker
setup skill for the host-local callback requirements.

