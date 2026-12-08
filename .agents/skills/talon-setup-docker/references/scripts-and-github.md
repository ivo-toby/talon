# Scripts and GitHub CLI

Read this when the user asks for scripts, or for authenticated GitHub access.

## Scripts are not supported in the Docker deployment

Scripts (an agent writes a routine once, a schedule runs it with no model step)
are not set up by the starter bundle and are not supported in the Docker
deployment. A script runs in a container that Talon starts through the Docker
socket, and Docker mounts the scripts root by its path on the host. Talon has no
setting that maps a path in its own container to a host path. For scripts, the
`talond` container would therefore need the host's `/var/run/docker.sock` and
would need to see `data/scripts` at the same path as the host.

**Never mount the Docker socket into the `talond` container.** Mounting it gives
the container root access to the host. Scripts stay unsupported in the Docker
deployment until the broker runs as a separate service (see Host safety in the
Scripts page of the Talon manual,
https://github.com/ivo-toby/talon/blob/main/docs/manual/scripts.md#host-safety, and
the comments in `deploy/docker-compose.yaml`).

If the user wants scripts, recommend a host install with `/talon.setup` and point
to the Scripts page of the Talon manual
(https://github.com/ivo-toby/talon/blob/main/docs/manual/scripts.md). On a host install, Host safety advises a
dedicated VM, or rootless Docker with `scripts.dockerSocket` pointing at its
socket (`/run/user/<uid>/docker.sock`).

## GitHub CLI

The image includes GitHub CLI (`gh`). Set `GH_TOKEN` in `.env` only when
authenticated GitHub access is needed. Use a fine-grained token restricted to the
needed repositories and permissions. The variable is available to all processes
launched by `talond`, so never ask the user to paste its value into chat or
display it. After changing `.env`, run `docker compose up -d talond` to pass the
new value into the container.
