# Preset host halves: credentials minted on the laptop

A blueprint preset (`tools.<name>`, `<name>.sh`) installs a tool into the snapshot, as root, once. Some
tools also need something only the laptop has: a short-lived credential from the user's login. A preset
may therefore have a **host half**, `<name>.host.sh`, that kunj runs on the laptop whenever the
container starts and again before what it made expires. What it writes reaches the container as private
files in the sandbox user's home. AWS is the first preset with one (remote-parity.md, G1).

## Status

| Part | State |
| --- | --- |
| Host halves: lookup, run, delivery on `ct start` and `ct agent` | Built, unit tested |
| `kunj ct refresh [branch] [--watch]` and the detached refresher | Built; the `--watch` loop has no automated test |
| Built-in `aws` preset (`aws.sh` + `aws.host.sh`) | Built; `aws.host.sh` tested against a fake `aws`, not yet run in a real container |

## Shape

```json
// blueprint.json
"tools": { "aws": "my-profile" }
```

| Half | Runs | Does |
| --- | --- | --- |
| `aws.sh` | In the snapshot container, as root, once | Installs AWS CLI v2 and sets `AWS_CONFIG_FILE` to `~/.aws/kunj/config` (image ENV through `kunj_env`). No secret. |
| `aws.host.sh` | On the laptop, at every `ct start` / `ct agent` / `ct refresh` | `aws configure export-credentials --profile <p> --format process` (role credentials, never the SSO token), writes `.aws/kunj/config` (the profile and `default`, each with `credential_process = cat <file>`) and `.aws/kunj/<p>.json`, and asks to run again 10 minutes before they expire |

The SDKs and the CLI re-run `credential_process` when the credentials they hold expire, so a refreshed
file is picked up by a process that is already running, the agent's included.

## The host half's contract

- Found next to the container half, under the same name: `<dir>/<name>.host.sh`. Only `~/.kunj/presets/`
  and the built-in presets may have one. A host half in the repository's `.kunj/presets/` is ignored with
  a warning: it would run outside the sandbox, and the branch decides what is in that folder.
- Run as `/bin/sh <file>` with stdin closed, a 60 s timeout, in a fresh 0700 temporary directory, with
  kunj's own environment (it is the user's code or kunj's, on the user's machine; the AWS CLI needs
  `AWS_CONFIG_FILE` and the like when the user sets them) plus:
  `KUNJ_TOOL_NAME`, `KUNJ_TOOL_VERSION` (the blueprint value, already checked against `TOOL_WORD`; still
  data, never code), `KUNJ_TOOL_USER`, `KUNJ_CONTAINER_HOME` (the sandbox user's home in the container)
  and `KUNJ_HOST_OUT` (the directory to write into).
- Every regular file it leaves under `KUNJ_HOST_OUT` is delivered to the same relative path under the
  container user's home, owned by that user, mode 0600, directories 0700. No absolute path, no `..`, no
  symlink: such entries are refused. `KUNJ_HOST_OUT/.kunj-refresh` is not delivered: it holds the number
  of seconds after which kunj should run the host half again, or an ISO 8601 time at which what it made
  expires (kunj runs it `REFRESH_MARGIN_MS`, 10 minutes, before, or half way when that is sooner; never
  more often than once a minute). Without it: only at the next start. A failed run is retried in 5 minutes.
- A failing host half (exit status, timeout) is a warning naming the preset and the last line of its
  stderr, never a failed start: the container works, only that credential is missing. Its stdout is
  discarded.
- Nothing it makes goes into argv, `docker exec -e`, a label, `--json` output or a snapshot: a snapshot
  build never runs host halves. The files travel as a tar on the exec's stdin, like `container.files`.
- The host half's text is not part of the blueprint hash: it changes nothing in the image.

## When it runs

- `ct start`: after `container.files` on a new container, and on every later start (a running container
  included), tolerant like `container.files` there.
- `ct agent`: before the agent starts, so a new agent never begins with expired credentials.
- `kunj ct refresh [branch]`: on demand. With `--watch` it repeats at the shortest interval any host half
  asked for, bound to one run of the container (`containerRun()`'s `startedAt`), and exits when the
  container stops or restarts, like the forwarder. `start` and `agent` spawn a detached
  `ct refresh --watch` when a host half asked to be refreshed and none is registered for that container
  (`~/.kunj/container-refreshers.json`, `pidRegistry`). `--remote` is passed on, so it works for
  remote boxes and cloud machines: the laptop mints, the files go through the backend.
- The refresher does not end on an error of its own (a blueprint that cannot be read for a moment): it
  tries again in 5 minutes. Known and accepted: two starts at the same moment can race on the registry
  and leave two refreshers (credentials minted twice, nothing worse), and a start mints once and the
  refresher it spawns mints again at once.
- Host halves run after the container is up: a blueprint `setup` or `maintain` step, or a create hook,
  does not have their files yet on a new container.
- A refresh that fails (the SSO session itself expired) warns once in the refresher's log and tries again
  at the next interval; `aws sso login` on the laptop is the fix, nothing in the container.

## Firewall

Default mode reaches AWS. In allowlist mode the user adds the services they call (for example
`sts.amazonaws.com`, `s3.<region>.amazonaws.com`, `kms.<region>.amazonaws.com`) to
`container.network.allow`; the AWS CLI installer needs `awscli.amazonaws.com` at snapshot time.

## Not in this step

gcloud and kubectl presets (same contract), and a host half that writes environment variables instead of
files.
