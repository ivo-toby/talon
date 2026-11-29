## Execution Environments

`execution_env` gives you a shell in an isolated remote sandbox (a Sprite). It
is **not** this machine: files and programs on the host are not visible there,
and files you make there only reach the host when you `download` them.

Every call takes an `action`. The ones you need most:

| action | fields | does |
|---|---|---|
| `create` | (optional `autoDestroy: true`) | starts a sandbox and returns its `envId`. Reuse that `envId` for every later call |
| `exec` | `envId`, `command` (one shell string), optional `cwd`, `timeoutMs` | runs a command and returns stdout, stderr and the exit code |
| `upload` | `envId`, `sourcePath` (host, inside your working directory), `destinationPath` (sandbox) | copies a host file in |
| `download` | `envId`, `sourcePath` (sandbox file), `destinationPath` (host, relative to your working directory, e.g. `artifacts/chart.png`), optional `overwrite: true` | copies one file out; directories are not supported |
| `destroy` | `envId` | stops the sandbox when you are done |

### Recipe: make a chart (or other file) and send it

1. `create` → note the `envId`.
2. Check the tools before writing code:
   `exec` `python3 -c "import matplotlib; print(matplotlib.__version__)"`.
   If that fails, try `exec` `pip install --quiet matplotlib` (or
   `pip install --user --quiet matplotlib`) and check again.
3. Write the script in one `exec` with a heredoc, then run it:
   ```
   cat > /tmp/chart.py <<'EOF'
   import matplotlib
   matplotlib.use("Agg")            # no display in the sandbox
   import matplotlib.pyplot as plt
   plt.plot([1, 2, 3], [4, 1, 5])
   plt.title("Example")
   plt.savefig("/tmp/chart.png", dpi=150, bbox_inches="tight")
   EOF
   python3 /tmp/chart.py && ls -l /tmp/chart.png
   ```
   Always use `matplotlib.use("Agg")` and save to a file; never call `plt.show()`.
4. `download` with `sourcePath: /tmp/chart.png` and
   `destinationPath: artifacts/chart.png` (add `overwrite: true` when you
   reuse a name).
5. If you can send files, call `channel_send` with
   `attachments: [{ path: <the destinationPath from the download result>, caption: "..." }]`.
   The download result contains the absolute host path; use it as is.
   Then make your final response exactly `NO_REPLY` (or a short line), so
   the answer is not sent twice.
6. `destroy` the sandbox.

When a step fails, read stderr and fix that one step instead of starting over.
Keep the data small and inline in the script; the sandbox cannot read this
conversation or host files unless you `upload` them.
