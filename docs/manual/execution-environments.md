# Execution Environments (Sprites)

Background agents can run their work inside isolated [Sprites.dev](https://sprites.dev) Firecracker VMs instead of on the host filesystem. A sandboxed agent gets a dedicated VM where it can install packages, build code, run tests, and start servers — without touching the host.

## Why sandboxed execution

Running agent work directly on the host has risks: a coding agent could accidentally delete files, install conflicting dependencies, or leave orphaned processes. Sprites VMs give each task a clean, isolated environment that is destroyed when the task completes.

Concrete use cases:

- **Code review with live testing** — the agent clones a PR branch into a Sprite, runs the test suite, and reports results without polluting the host with dependencies or build artifacts
- **Dependency upgrades** — the agent installs updated packages inside a Sprite, runs the full build and test pipeline, and only downloads the updated lockfile if everything passes
- **Multi-variant experiments** — checkpoint a Sprite after initial setup, then restore repeatedly to test different approaches from the same baseline
- **Host-isolated build/test runs** — run builds, tests, and setup in a VM that does not get direct host filesystem access; use additional egress controls if you need network isolation guarantees

## How it works

When a foreground agent spawns a background worker with `sandbox=true`:

1. Talon provisions a Sprite VM via the Sprites.dev API
2. If `workingDirectory` is provided, Talon uploads that directory into the VM
3. The background worker runs with a per-task control directory as its `cwd` (not the host repo)
4. The worker uses the `execution_env` tool to run commands, transfer files, and manage checkpoints inside the VM
5. When the task completes (or fails, times out, or is cancelled), Talon destroys the VM automatically

## Configuration

Enable Sprites in `talond.yaml`:

```yaml
sprites:
  enabled: true
  token: ${SPRITES_TOKEN}
  workingDirectory: /workspace
  createTimeoutMs: 60000
  execTimeoutMs: 1200000 # 20 minutes
  autoDestroyOnCompletion: true
  resourceLimits:
    cpus: 2
    memoryMb: 4096
    diskGb: 20
```

| Option                    | Default                   | Description                                                                       |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------------- |
| `enabled`                 | `false`                   | Enable Sprites integration                                                        |
| `token`                   | —                         | Sprites.dev API token (required when enabled)                                     |
| `apiBaseUrl`              | `https://api.sprites.dev` | API endpoint                                                                      |
| `defaultBaseSnapshot`     | —                         | Reserved for future snapshot-based creation; currently unsupported by the runtime |
| `workingDirectory`        | `/workspace`              | Default working directory inside the VM. Created when the VM starts; if that is not allowed, Talon uses the VM user's home and logs a warning |
| `createTimeoutMs`         | `60000`                   | Timeout for VM creation                                                           |
| `execTimeoutMs`           | `1200000`                 | Default command execution timeout (20 min)                                        |
| `autoDestroyOnCompletion` | `true`                    | Destroy VMs when the owning task finishes                                         |
| `resourceLimits.cpus`     | `2`                       | CPU cores allocated to each VM                                                    |
| `resourceLimits.memoryMb` | `4096`                    | RAM in MB                                                                         |
| `resourceLimits.diskGb`   | `20`                      | Disk in GB                                                                        |

## Persona setup

The persona that spawns sandboxed background agents needs both `subagent.background` and `execution.env` capabilities. You can also set per-persona defaults for sandbox behavior:

```yaml
personas:
  - name: software-engineer
    model: claude-sonnet-5-5
    capabilities:
      allow:
        - subagent.background
        - execution.env
        - channel.send:telegram
    executionEnv:
      sandboxDefault: true # sandbox=true unless overridden
      workingDirectory: /workspace
      resourceLimits:
        cpus: 4
        memoryMb: 8192
```

| Persona option                  | Description                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------- |
| `executionEnv.sandboxDefault`   | When `true`, `background_agent spawn` defaults to sandboxed                       |
| `executionEnv.baseSnapshot`     | Reserved for future snapshot-based creation; currently unsupported by the runtime |
| `executionEnv.workingDirectory` | Override the VM working directory                                                 |
| `executionEnv.resourceLimits`   | Override CPU, memory, and disk limits                                             |

## The `execution_env` tool

Foreground agents and background workers spawned with `sandbox=true` interact with Sprite VMs through the `execution_env` host tool. Available actions:

| Action       | Purpose                                                     | Required args                            |
| ------------ | ----------------------------------------------------------- | ---------------------------------------- |
| `create`     | Provision a new VM (usually handled automatically on spawn) | —                                        |
| `exec`       | Run a command inside the VM                                 | `envId`, `command`                       |
| `upload`     | Copy files from the host into the VM                        | `envId`, `sourcePath`, `destinationPath` |
| `download`   | Copy files from the VM back to the host                     | `envId`, `sourcePath`, `destinationPath` |
| `checkpoint` | Snapshot the current VM state                               | `envId`                                  |
| `restore`    | Roll the VM back to a previous checkpoint                   | `envId`, `checkpointId`                  |
| `destroy`    | Tear down the VM                                            | `envId`                                  |

Host file transfers are restricted to Talon's allowed host roots. For foreground agents, that is the thread workspace. For background agents, that is the requested `workingDirectory`, plus the per-task control directory when sandboxed. Directory uploads require `recursive: true`; downloads are file-only.

## Checkpoint and restore

Checkpoints let agents save and restore VM state. This is useful for iterative workflows where the agent wants to try something, check the result, and roll back if it didn't work:

```
1. Agent sets up the environment (install deps, build)
2. Agent calls checkpoint → gets checkpoint ID
3. Agent runs tests with configuration A
4. Tests fail → agent calls restore with the checkpoint ID
5. Agent tries configuration B from the same clean baseline
```

Restore is in-place: it resets the existing VM to the checkpoint state rather than creating a new VM. The original `envId` stays valid.

## Lifecycle and cleanup

Talon destroys the primary Sprite VM on every terminal path:

- Normal task completion
- Task failure or timeout
- Explicit cancellation
- Daemon shutdown
- Orphan recovery on daemon restart

If `autoDestroyOnCompletion` is `false`, the VM persists after task completion and must be destroyed manually via the `execution_env destroy` action.
