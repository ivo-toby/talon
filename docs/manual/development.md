# Development

## Build

```bash
npm install
npm run build          # TypeScript -> dist/
```

## Test

```bash
npm test               # Run all tests
npm run test:watch     # Watch mode
npm run test:coverage  # Coverage report (80% target)
```

The test suite includes:

- **Unit tests** — Every module, repository, connector, and CLI command
- **Integration tests** — IPC round-trips, queue durability, channel registry lifecycle
- **End-to-end tests** — Full message flow from inbound to outbound with real SQLite

## Lint and Format

```bash
npm run lint           # ESLint with TypeScript strict rules
npm run format         # Prettier
```

## Pull Request Validation

Pull requests run the `Verify PR` GitHub Actions workflow on Node.js 24. The
workflow installs dependencies with `npm ci`, then runs `npm run build` and
path-targeted Vitest checks selected from changed files by
`scripts/select-pr-tests.mjs`. It also runs `npm run lint` as an advisory step
until the existing lint baseline is clean enough to make blocking.

The workflow also runs on pushes to `main` and can be started manually from the
Actions tab. Manual runs can choose `test_scope=full` when a broad regression
pass is needed; PRs use `targeted` by default so small documentation, workflow,
or setup changes do not run the full Talon suite.

For daemon, channel, provider, queue, or execution-environment changes, pair the
PR workflow with the local Talon smoke harness documented in `AGENTS.md` or a
Sprite-based full validation run.

## Dev Server

```bash
npm run dev            # tsx watch mode with auto-reload
```

## Troubleshooting: `better-sqlite3` bindings error

If you see an error like:

```
Error: Could not locate the bindings file. Tried:
 → .../node_modules/better-sqlite3/build/Release/better_sqlite3.node
 ...
```

…the native module needs to be rebuilt for your current Node version. This
commonly happens after a Node upgrade or a fresh `npm install` where
`prebuild-install` reports success but does not produce a usable binary.

Rebuild from source:

```bash
npm run rebuild:sqlite
```

This runs `node-gyp rebuild --release` inside `node_modules/better-sqlite3`,
which is more reliable than `npm rebuild better-sqlite3`.

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Write tests first — the project maintains 80%+ coverage
4. Run the full test suite (`npm test`)
5. Run the type checker (`npx tsc --noEmit`)
6. Run the linter (`npm run lint`)
7. Submit a pull request

### Code Conventions

- **Files**: kebab-case (`sandbox-manager.ts`)
- **Functions**: camelCase (`loadConfig()`)
- **Types/Classes**: PascalCase (`TalondDaemon`)
- **Constants**: UPPER_SNAKE_CASE (`MAX_BACKOFF_MS`)
- **Error handling**: `neverthrow` Result types for expected errors, exceptions for truly unrecoverable failures
- **Logging**: `pino` structured JSON with correlation fields (`run_id`, `thread_id`, `persona`)
- **Imports**: ESM with `.js` extensions, `type` imports where possible
- **Testing**: Vitest, aim for 80%+ coverage, mock external services only
