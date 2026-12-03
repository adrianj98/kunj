# Remote parity: a branch on a remote works like a local worktree

The aim: `kunj ct start <branch> --remote <r>` (a `kunj serve` box or a cloud machine through the
coordinator) gives the same working environment as `kunj worktree add <branch>` on the laptop. The
same commands start the app, the same tests pass, the agent has the same tools, and the workspace app
shows the same things, with nothing extra to remember. This page lists what differs today and what
closing each gap takes, using alertd-core (a bare repository with kunj worktrees; a Node/TypeScript
server with Postgres, Pulsar and secrets in SOPS) as the worked example. Internal names of that
repository are left out on purpose: this repository is public.

## Status

| Part | State |
| --- | --- |
| Gap analysis (this page) | Written 2026-12-01 from the code on `main` and alertd-core's setup |
| G1 cloud credentials | Built as preset host halves, the `aws` preset ([preset-host-half.md](preset-host-half.md)); works on alertd-core (2026-12-03) |
| G2 services on localhost | Built: the network helper listens on `localhost:<port>` for each service (`"localhost": false` opts out); works on alertd-core (2026-12-03) |
| G4 keep files, G9 config on start | Built ([start-refresh.md](start-refresh.md)): keep files and `container.env`/env secrets refreshed on every `ct start` |
| G5 Claude Code config | Built ([claude-config.md](claude-config.md)): CLAUDE.md, agents, commands, safe settings, enabled plugins and host-independent MCP servers on every start; MCP logins not yet |
| G3, G6–G8, G10–G12 below | To do |
| G13 shared services | Built ([shared-services.md](shared-services.md)); works on alertd-core (2026-12-03) |

## What "the same" means for alertd-core

How a local alertd-core worktree gets each thing it needs, and where that comes from in a remote container
today:

| Need | Local worktree | Remote container today |
| --- | --- | --- |
| Code | `kunj worktree add` | Clone from origin with the `gh` token, or a copy from the blueprint snapshot / golden image |
| Node 24, yarn, bun, Playwright, `psql`, `aws` | The Mac's installs | Blueprint `tools` presets, baked into the snapshot |
| Dependencies | `post-worktree-create` hook runs `yarn` | Blueprint `setup` (`yarn install --immutable`, `yarn build`) and `maintain` |
| Untracked config: `.env.local` (`USE_SOPS`), `turbo.json`, `.config.local.yaml`, `CLAUDE.local.md` | Keep files, applied by `worktree add` and `keep apply` | Keep files, applied once when the container is seeded |
| Postgres (pgvector) | The devcontainer compose on the Mac at `localhost:5432`, shared by every worktree (`DATABASE_PREFIX`), with real data | Blueprint service `db`, empty, at `db:5432` |
| Pulsar | Local | Blueprint service `pulsar` at `pulsar:6650` |
| App config and secrets | `loadConfig()` reads `.env`, then a SOPS file in S3 (KMS) with the Mac's AWS SSO session, then `.env.local` | Only `~/.aws/config` (`container.files`); no AWS credentials, so SOPS and Bedrock fail |
| Web UI on 1776, Vite on 5173 | `localhost` | `forward --auto` on the laptop (works through a remote: the forwarder runs locally) |
| Claude Code | Keychain login, `~/.claude` (CLAUDE.md, settings, plugins, MCP servers), the project's HTTP MCP server with its OAuth login | `CLAUDE_CODE_OAUTH_TOKEN` from `ct token setup`, `~/.claude/skills` (`container.files`); nothing else of `~/.claude`, no MCP logins |
| kunj's agent extras | Plugin (`/kunj:handoff`), `set_plan` and the plan nudge, `--resume`, idle suspend | Plan from `TodoWrite` hooks only |
| Editor | `worktree open` (VS Code), the workspace app's editor with language servers | `ct open` refused (`remote-no-editor`), workspace app editor without language servers |
| Pull request | `kunj pr` in the worktree | Needs a worktree of the same branch on the laptop |

## Gaps

| # | Gap | Blocks alertd-core? | Fix in |
| --- | --- | --- | --- |
| G1 | No cloud credentials (AWS SSO) in the container | Yes: the server will not start without the SOPS config; no Bedrock | kunj |
| G2 | Services are not on `localhost` | Yes: committed `.env` has `POSTGRES_HOST=localhost` | kunj |
| G3 | Database starts empty | For anything past unit tests | kunj + repo |
| G4 | Keep files reach the container only when it is seeded | When a keep file changes | kunj |
| G5 | Claude Code has none of the user's `~/.claude` beyond skills, and no MCP logins | Agent quality | kunj |
| G6 | Container agents lack kunj's agent extras | Workspace app parity | kunj |
| G7 | No language servers, no editor attach, no PR from a container | Editing in the app | kunj + app |
| G8 | Branch commands do not find a branch on another remote | CLI parity | kunj |
| G9 | Secrets and `container.env` apply only at create | After any change | kunj |
| G10 | Every app action is a round trip through the coordinator | Feel | Measure first |
| G11 | Machine size and caches not set for the repository | Speed, OOM | Config |
| G12 | Things on the laptop's `localhost` are out of reach | By design | Document |

### G1. Cloud credentials

alertd-core's config loader fetches a SOPS file from S3 and decrypts it with KMS when `USE_SOPS` is set (the `.env.local` keep file sets it); the LLM calls go to
Bedrock. On the Mac that works off the AWS SSO session from `aws sso login`. A container gets
`~/.aws/config` through `container.files`, but not `~/.aws/sso/cache`, and no `AWS_*` keys: the default
`container.env` forwards only `AWS_REGION`. Running the blueprint alias `sso` (`aws sso login`) inside
each container works, once per container and again whenever the session expires, which is the opposite
of "the same as local". The firewall's default mode lets S3, KMS and Bedrock through, so the network is
not the problem.

Built differently: the `aws` blueprint preset with a host half (preset-host-half.md), so any credential
minted on the laptop can be a preset. For alertd-core: `"tools": { "aws": "<profile>" }` in place of
the `awscli` apt package. The original proposal, for reference: `container.aws` (host config: `{ profile }`). On `ct start` and `ct agent` the laptop runs
`aws configure export-credentials --profile <p> --format process` (short-lived role credentials, never
the SSO token itself) and writes them as the sandbox user to a 0600 file outside `/workspace`; the
container's `~/.aws/config` gets a `credential_process` that prints that file. A detached refresher
(registered like the forwarder and MCP bridge, bound to one container run) rewrites the file before
expiry while the agent or a forward is up. The same "laptop mints, container reads a file" shape fits
other short-lived credentials later (gcloud, kubectl). It must never put the credentials in argv,
`docker exec -e`, a label or a snapshot (the secrets rules).

### G2. Services on `localhost`

alertd-core commits `.env` with `POSTGRES_HOST=localhost` and `POSTGRES_PORT=5432`, which is right on
the Mac. In a branch container the services are separate containers reached by name (`db`, `pulsar`),
so the same `.env` points at nothing. `container.env` with `POSTGRES_HOST=db` works around it, but only
at create (G9) and only where the repository reads an env var.

Proposal: the network helper already shares the main container's network namespace and has `socat`.
For every service with a `port`, it listens on `127.0.0.1:<port>` and forwards to `<service>:<port>`, so
`localhost:5432` and `pulsar://localhost:6650` work as they do on the Mac. Opt out per service with
`"localhost": false` (a port the app itself binds). The listeners belong to one container run, like the
auto-forward poll, and the main container still gets no new capability.

### G3. Database contents

Locally every worktree shares one Postgres whose data lives outside git (`.devcontainer/data/postgres`,
`pull-main-db`). A container's `db` service starts on an empty `pgdata` volume per branch, and a service
can have no bind mount, so the compose file's `init.sql` mount cannot be copied over.

Proposal, in two parts: (1) a service `init` list of repository paths copied into
`/docker-entrypoint-initdb.d` (or any path) through a throwaway container before the service's first
start, so the image's own init runs them; (2) a blueprint `seed` step run in the main container after
the services are healthy, on create only (for alertd-core, migrations or `yarn pull-main-db`, which needs
G1). A seeded volume could later be part of the snapshot, but not before the size and secrecy of that
data are settled.

### G4. Keep files

`copyFiles()` in lifecycle.ts applies keep files only when the container is seeded; a later start applies
`container.files` again but not the keep files. On the Mac `kunj worktree keep apply` re-applies them.
So a changed `.config.local.yaml` or `CLAUDE.local.md` never reaches an existing container.

Proposal: `kunj ct keep apply [branch]`, and on `ct start` re-apply each keep file whose copy in the
container is still the one kunj wrote last time (a hash recorded in the container under `~/.kunj`), so a
file the agent edited is not overwritten without `--force`.

### G5. Claude Code's own configuration

The host claude reads `~/.claude/CLAUDE.md`, `settings.json`, plugins and the MCP servers in
`~/.claude.json`, and holds OAuth logins for HTTP MCP servers such as the one alertd-core's `.mcp.json` names. A container gets the token and whatever `container.files` lists
(alertd-core lists `~/.claude/skills`). "Copy the safe parts of `~/.claude`" is already on the roadmap
(container-system.md); this is that item, plus the MCP logins.

Proposal: a default set copied like `container.files` (user CLAUDE.md, `settings.json` without hooks
that name host paths, the plugin cache of enabled plugins, agents, commands); MCP server entries from
`~/.claude.json` for the project merged into the container's config the way the bridge's `mcpServers`
entry already is; OAuth tokens for HTTP MCP servers not copied by default (they are user credentials),
but offered by name with `container.claudeMcpLogins`.

### G6. Agent extras in containers

`kunj agent` builds its command with `withAgentPlugin`, `withAgentTaskList`, `withAgentResume` and the
idle-suspend environment (src/commands/agent.ts); `kunj ct agent` adds only the state and plan hooks. So a
container agent has no `/kunj:handoff`, no `set_plan` (served by `kunj agent mcp`, and there is no kunj in
the container), no plan nudge, no `--resume` of saved conversations and no idle suspend; the Overview
shows its plan only when it uses `TodoWrite`.

Proposal: this depends on "`kunj` inside the container" (roadmap). With a kunj in the image (or streamed
in like `git-credential-kunj`), `ct agent` can use the same `withAgent*` chain with container paths: the
plugin directory copied in, `kunj agent mcp` as the plan server, the resume id saved by the SessionStart
hook into the container's state directory and read back by `ct agent --resume`, the suspend sleeper in
the container's tmux.

### G7. Editing and pull requests

- `ct open` refuses on a remote; Remote-SSH attach is "later" in remote-containers.md. The workspace app's
  own editor is the path that works today.
- `kunj lsp run` starts servers in a host worktree only (src/lib/lsp.ts has no container case), so the
  app's editor has no completions or diagnostics for a container. Proposal: `kunj lsp run <lang> --container
  <branch>` runs the server through `ct exec` with stdio passed through, and the app's URI guard maps
  `/workspace/...` to its document URIs. Cost: the server's memory is on the machine, which is the point.
- Create PR is disabled unless the branch also has a worktree (ActionSpec.swift `createPR`). Proposal:
  `kunj pr --branch <b>` that works from origin after the container pushed: the diff and log from
  `origin/<base>...origin/<b>`, no checkout needed.
- Reveal in Finder stays disabled; there is no folder on the Mac.

### G8. Branch lookup across remotes

`ct list` lists the fleet, but branch commands use the default backend only (multi-remote-containers.md,
"branch lookup not started"). A container started with `--remote gce` is found by
`kunj ct shell feature/x` only with `--remote gce` again. The workspace app passes `--remote` for you; the
CLI should not need it either. Proposal: that spec's branch lookup (ask every member, one answer or
`remote-ambiguous`).

### G9. Configuration applied only at create

Env secrets and `container.env` go to the `docker run` env file, so a change needs
`ct start --rebuild` (which re-seeds). On the Mac, `kunj run` reads the vault on every run. Proposal: keep
the env file for create, and also render the container-targeted env (secrets and `container.env`
literals) into a 0600 file the login shell and the agent source, re-rendered on every start, as file
deliveries already are. `exec -e` stays forbidden.

### G10. Round trips

The workspace app runs `git` (Changes column), lists folders (Files column) and reads files in a
container through one `kunj ct exec` each; on a cloud machine each goes laptop → coordinator proxy →
machine serve → Docker. Locally the same is a disk read. Not measured yet. First measure the Changes and
Files columns on a GCE machine; if they lag, a long-lived exec channel per environment (one shell that
answers many requests) cuts the per-call cost without new server routes.

### G11. Repository settings for alertd-core

Not code changes, but needed for the example to feel the same:
- `machine.size: large` (16 GB) in alertd-core's repo config: the server runs with
  `--max-old-space-size=2560`, tests with jemalloc and vitest workers, plus Pulsar standalone, pgvector and
  Playwright's Chromium; the default `medium` (8 GB) will be tight.
- `container.caches` for yarn's global cache, so `maintain` does not download on every new container
  (the golden image covers the snapshot's `node_modules`, not a lockfile change after it).

### G12. The laptop's own `localhost`

A remote container cannot reach a server on the Mac (a local dev server, ollama, the Mac's Postgres),
and `container.network.allowHost` means the remote's host, not the Mac. That is by design: the laptop
opens every connection. Document it in the user docs; a reverse forward (`ct forward --reverse <port>`,
the laptop dialling in like the MCP bridge) is possible later if a real need shows up.

### G13. Shared services (asked 2026-12-03)

Locally every worktree uses one Postgres; a branch container gets its own `db`, so several containers
on one Docker host run several databases. Wanted: a service may be shared, one container (and one data
volume) per repository per Docker host, joined to every branch network of the repository under the
service's name, so `db:5432` and `localhost:5432` work unchanged. Decided with the user:
- Fully shared data is the default: every branch sees the same database, like the laptop's.
- How it is shared is set in the blueprint (`"shared": true` now; other modes, such as one database per
  branch, may be added as values later).
- Never removed with a branch; `ct prune` removes it when no container of the repository is left, its
  volume only with `--force`, like caches.
- No saving on cloud machines (one Docker per machine); it pays off on the laptop or one `kunj serve` box.

## Already the same

So nobody redoes them: shell and agent tabs (tmux in the container), `forward --auto` and manual
`forward` (the forwarder runs on the laptop), `ct file read|write` and the Files column, `kunj search
--in containers`, container status in `kunj events`, the git identity and `gh` token for push, blueprint
tools/setup/maintain/services/aliases, snapshots and golden images, `container.files`, the fleet in
`ct list` and the app's "Run on" picker. The MCP bridge (`ensureBridge` passes `--remote`) should work
through a remote but has not been tried on a cloud machine.

## Order of work

1. G1 AWS credentials and G2 services on localhost: with these two, alertd-core's server starts and its
   tests run with no changes to the repository.
2. G4 keep files and G9 config on start: changes reach existing containers.
3. G5 Claude configuration, then G6 agent extras (after kunj in the container).
4. G8 branch lookup.
5. G3 database init and seed.
6. G7 language servers and PR from origin; G10 after measuring.

## Tried on alertd-core (2026-12-03)

A `develop` container on the laptop's Docker, blueprint with `"tools": { "aws": "default" }` and the `db`
service, nothing done by hand in the container:

| Check | Result |
| --- | --- |
| AWS from the laptop's SSO profile | `aws sts get-caller-identity` works; `~/.aws/kunj/` 0600, owned by the sandbox user; refresher running |
| `localhost:5432` | Reaches `db` over 127.0.0.1 and ::1 |
| Server start | `npm run serve` up in 22 s: SOPS config from S3, `alertd_system` and `alertd_metrics` created, migrations ran |
| UI on the laptop | `kunj ct forward develop 17760:1776`: HTTP 302 |
| Tests | `npm run test:ci`: 2756 test files passed, 1 skipped, 366 s |

Not yet tried: a cloud machine (`--remote machines`), the agent tab items (4) and branch lookup (5, G8).
Seen on the way: delivered files carry a 1970 mtime (the tar writer's zero time), and an expired SSO login
shows only in the refresher's log.

## Acceptance, on alertd-core

With alertd-core's repo config (G11) and no other per-container step:

1. `kunj ct start feature/x --remote machines` from the laptop.
2. In a shell tab: `t` (turbo serve) starts the server with the SOPS config loaded; http://localhost:1776
   on the Mac shows the UI.
3. `yarn test` passes as in a local worktree of the same commit.
4. An agent tab has the user's CLAUDE.md, the project's MCP server, `/kunj:handoff`, a plan in the
   Overview, and resumes after an idle suspend.
5. `kunj ct shell feature/x` (no `--remote`) opens the same container.
6. Editing a keep file on the Mac and `kunj ct start feature/x` updates it in the container.
