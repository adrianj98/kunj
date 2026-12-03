# Keep files and environment on every start

On the laptop a changed `.env.local` or secret is used by the next command. In a branch container keep
files were copied only when the container was seeded, and `container.env` and env secrets went only into
the `docker run` env file, so a change reached an existing container only through `ct start --rebuild`,
which re-seeds it. remote-parity.md G4 and G9.

## Status

| Part | State |
| --- | --- |
| G4: keep files re-applied on every `ct start`, never over a copy changed in the container; `kunj ct keep apply [branch] [--force]` | Built, unit tested, script run on Debian and Alpine |
| G9: `container.env` and env secrets rendered into `~/.kunj/env.sh` on every start, sourced by login shells and agents | Built, unit tested, run on Debian and Alpine |

## Keep files (G4)

- On create (and on the first seed of a resumed container) every keep file is written, as before, and
  its sha256 recorded in `/workspace/.git/kunj/keep-applied` (workspace volume, never committed).
- On every later start (not `ct open`, which only brings a container up) and on `kunj ct keep apply`,
  `KEEP_SYNC_SCRIPT` (src/lib/container/keepsync.ts) runs as the sandbox user with the keep files as a tar
  on stdin. Per file: missing → written; same content → nothing; container copy still the recorded hash →
  replaced; otherwise (edited in the container, or never recorded and different, i.e. a container made
  before this) → left alone, listed as `kept`, and the start warns with the `--force` command. A symlink
  or a non-file at the path is never written through. A write that fails (a directory the user
  cannot write) is listed as `failed` and keeps its old record: a warning on start, an error on create,
  exit 1 from `keep apply`.
- `--force` replaces edited copies. Keep paths with a tab or newline are left out (the record is
  line-based). `container.keepFiles: false` turns all of it off.

## Environment (G9)

- The values `container.env` and env secrets resolve to now (the same map that fills the env file on
  create, without the `gh auth token` fallback, which is asked only for a new container) are written as
  `export NAME='value'` lines to `~/.kunj/env.sh` through the delivery script (tar on stdin, 0600, the
  user's home); `/etc/profile.d/kunj-env.sh`, written as root with fixed text and no value, sources it.
  On create, on the first seed of a resumed container, and on every later start.
- Login shells (`ct shell`, `ct agent`, the workspace app's tabs, `sh -lc` steps) get the new values.
  Processes already running and `ct exec` (not a login shell) keep the create-time env; the start hint
  now says so instead of "only on --rebuild".
- A value still never goes into argv, `docker exec -e`, a label or `--json`. Stdin to a 0600 file is how
  file deliveries already travel.
- With no value at all nothing is written (no exec): a file left by an earlier start keeps its values
  until `--rebuild`. A name removed from `container.env` drops out of the file, but the create-time env
  of the container still has it.
