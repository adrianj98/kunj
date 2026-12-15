# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Kunj is a Git branch management CLI tool with AI-powered features for commit message and PR description generation. It uses AWS Bedrock Claude 3.5 Sonnet for AI capabilities and follows a pluggable command architecture.

## Build & Development Commands

```bash
# Install dependencies
npm install

# Build the project (TypeScript → dist/)
npm run build

# Run in development mode
npm run dev <command> [options]

# Test locally after building
node dist/index.js <command> [options]

# Link for global CLI testing
npm link

# Run tests
npm test

# Run tests in watch mode
npm test:watch

# Run tests with coverage
npm test:coverage

# Type checking (no emit)
npm run lint
```

also commit and push changes

- ✅ Always update okf/

Track work in `docs/specs/README.md`: it lists what is done (with commits), in progress, to do and
waiting on the user. Move a line there in the same commit that ships or starts the work, and keep the
spec's own status table in step. Design specs live in `docs/specs/<topic>.md`, one per topic.

Work directly on `main`, in this checkout: no feature branches and no git worktrees (not even for
plan execution or subagents), even when another session is working here at the same time. Pull
before you start, commit small, and push.

## Testing

- Tests are located in `src/**/__tests__/` directories
- Test files follow the pattern `*.test.ts`
- Uses Jest with ts-jest preset
- Run single test file: `npm test -- path/to/test.test.ts`
- Jest's haste map ignores every path containing `/.git/`, so it finds no tests in a worktree under
  `.git/kunj/worktrees/`: run them from a copy (`rsync` without `node_modules`, `dist`, `.git`, then
  symlink `node_modules`) or from the main checkout

## Architecture

### Pluggable Command System

Commands inherit from `BaseCommand` (src/lib/command.ts) and are registered via `CommandRegistry`:

1. Each command extends `BaseCommand` with a `CommandConfig` (name, description, options, and optional `helpText` shown after the options in `--help`)
2. Commands implement the `execute()` method
3. All commands are exported from `src/commands/index.ts` via `getAllCommands()`
4. The registry applies commands to the Commander.js program in `src/index.ts`

To add a new command:
1. Create a new file in `src/commands/` extending `BaseCommand`
2. Export it from `src/commands/index.ts`
3. Add it to the `getAllCommands()` array

### Settings Registry Pattern

Settings are registered via a centralized registry (src/lib/settings-registry.ts):

- Settings are defined with metadata (type, default value, description, validation)
- Organized by category (core, ai, branch-filtering, stash)
- All settings initialized in `src/settings/index.ts`
- Default config is dynamically generated from registered settings
- Settings support hierarchical keys (e.g., `ai.commitStyle`, `preferences.autoStash`)

### Configuration System

Two-tier config (global + local):
- Global: `~/.kunj/config.json` (user-wide settings)
- Local: `~/.kunj/{reponame}/config.json` (per-repository settings, shared by all worktrees of the repo)
- Local overrides global via deep merge
- Config loaded via `loadConfig()` in src/lib/config.ts

The per-repository directory is resolved by `getKunjDir()` in src/lib/config.ts. `{reponame}` comes from the
`origin` remote URL, falling back to the basename of the git common dir. Outside a git repository it falls back
to `./.kunj`. A legacy `./.kunj` directory is copied to the new location the first time it is seen.

Any string value may reference repository variables with `${name}` (src/lib/config-vars.ts):
`${repoconfig}` (the `.git` directory, or the repository itself when bare), `${repoRoot}`,
`${repoName}`, `${home}`, and `${branch}` where a branch is in scope. Names match
case-insensitively, and an unknown name is left verbatim so a literal `${...}` in a prompt or
commit template survives. `loadConfig()` returns the raw templates so `kunj config` can display
them; `loadResolvedConfig()` returns expanded values and only makes the git call when something
actually references a variable. Resolve variables from a git call you already made
(`repoVariables()`) rather than adding a subprocess.

### Branch Metadata

Per-branch metadata stored in `~/.kunj/{reponame}/branches.json`:
- Descriptions, tags, notes, related issues
- Stash history with timestamps
- Last switched timestamp
- Managed via src/lib/metadata.ts

### AI Integration

AI features use AWS Bedrock Claude 3.5 Sonnet:
- **Commit Messages** (src/lib/ai-commit.ts): Analyzes staged diffs and generates commit messages
- **PR Descriptions** (src/lib/ai-pr.ts): Analyzes branch diffs and commit history
- **Work Log Generation**: AI-powered daily standup bullets

Project context is read from `claude.md`, `.claude.md`, `CLAUDE.md`, `.claude/context.md`, or `README.md` (first 1000 chars cached).

AWS credentials and region resolved via standard AWS SDK chain (env vars, config files, IAM roles).

Commit styles (conventional, semantic, simple, gitmoji, custom) are defined in src/lib/commit-styles.ts.

### Work Log System

Daily activity tracking in `~/.kunj/{reponame}/work-logs/`:
- Markdown files named `YYYY-MM-DD.md`
- Automatically appends commit activity with timestamps
- AI-generated standup format with bullets
- Managed via src/lib/work-log.ts

## Key Commands

- `kunj create <branch>` - Create and switch to new branch (with auto-stash)
- `kunj switch [branch]` - Switch branches (interactive if no arg)
- `kunj list` - List branches with filtering options
- `kunj commit` - Interactive commit with AI-generated messages
- `kunj pr` - Create PR with AI-generated description
- `kunj log` - View/manage work logs
- `kunj config` - Manage global/local settings; `--schema [--json]` lists every registered setting (`ConfigSchemaJson`), `--set-json <key>=<json> [--global]` sets a value exactly and checks it against the registry (`unknown-setting`, `bad-value`), `--unset <key> [--global]` removes one (src/lib/config-edit.ts, docs/specs/workspace-settings.md); the workspace app's Settings uses these, `--set` still guesses types. In a Jest test `os.homedir()` ignores a changed `HOME`: mock `os` (see src/commands/__tests__/config-edit-command.test.ts) or the test writes the real `~/.kunj`
- `kunj setup` - Interactive onboarding
- `kunj delete <branch>` - Delete branch
- `kunj completion` - Manage shell completion (--install/--uninstall)
- `kunj prompt-info` - Output PR# for shell prompts
- `kunj worktree [list|add|remove|prune|open|path|pr|session|shell]` - Manage git worktrees (`add -c` creates the branch when it does not exist), their pull requests and editor sessions (used by the VS Code extension); `shell [branch] --session <id> [--kill]` is a login shell kept in a host tmux session (see Worktree agents below)
- `kunj worktree keep [add|apply|delete|list]` - Manage keep files copied into every worktree (interactive menu with no args)
- `kunj agent [start|status|stop|saved|forget] [branch] [--session <id>] [--all] [--agent claude|antigravity] [--resume]` - Run one or more agents in host tmux sessions for a worktree (see Worktree agents below); `--resume` starts `claude --resume <id>` from the id the SessionStart hook saved in `~/.kunj/<repo>/agent-resume/<session>.json` when the session is not running; `saved [branch]` lists those saved conversations whose session is not running (`AgentSavedJson`, titled by their first prompt; the workspace app's Resume Agent… ⌘⇧R) and `forget (--session <id>|--all)` removes them; `--agent antigravity` runs `agent.antigravityCommand` (default `agy`, the Antigravity CLI, 1.5.22+) and `agent.default` (`command|claude|antigravity`) picks the agent when none is named; what is specific to one agent CLI lives in its adapter (`src/lib/agents/{claude,antigravity}.ts`, `adapterFor()`), never in agent-session.ts: for agy kunj writes a plugin per session (`antigravity-plugin.ts`, `--add-dir`; its folder must sort after the worktree, `agyPluginRoot()`, because agy works in the first of its folders by path) whose `hook.sh` and `kunj agent hook` write the same state, resume and plan files, with copies of the user's Claude skills (`agent.shareSkills`); no state while agy asks for permission or after Esc, not in containers (docs/specs/antigravity-agent.md); `start --detach [--prompt-file <f>] [--open-in-app]` starts without attaching, gives claude a first prompt and sets `@kunj_open=app` so the workspace app opens the tab (the `/handoff` skill, docs/specs/agent-handoff.md); `start --teleport <session>` runs `claude --teleport <id>` (a web session id or claude.ai/code URL, `checkTeleportId()`), used by `/handoff --teleport` and the `teleport` skill; it runs under `TELEPORT_GUARD_SCRIPT` (a failed teleport keeps its pane open, the placeholder branch is deleted once claude switched), and with `--detach` waits up to 20 s for the outcome (`teleport` in `AgentStartJson`: switched + branch, failed + claude's message, pending). A claude agent waiting for input longer than `agent.suspendAfterMinutes` (default 60, 0 off) is ended by a sleeper its Stop/Notification hooks start (`IDLE_SUSPEND_HOOK`, `<state file>.suspended`); its next `start` resumes the conversation
- `kunj agent plan [branch] [--session <id>] [--all] --json` / `kunj ct agent [branch] --plan` - Where each Claude agent is in its plan (`AgentPlanJson`: its task list as steps, the current one, subagents with their own steps, branch/worktree/fork markers, the parent of a handed-off agent). The plan hooks of `claudeHookSettings(true)` append one JSON line per event to `KUNJ_AGENT_PLAN` (`~/.kunj/<repo>/agent-plan/<session>.ndjson`, `/tmp/kunj-agent-plan[-<id>]` in a container); `reducePlan()` in src/lib/agent-plan.ts is the only reader of Claude Code's shapes (pure, tested from a recording). A background subagent has no task tools, so a `PreToolUse` hook (`subagentToolHookCommand()`) records only a subagent's tool name and id per call (never the input) and the overview shows its activity (`toolCalls`, `lastTool`). A record is never emptied: a new conversation (/clear, fresh start) continues after the earlier ones' finished steps behind a `new` marker; `agent.taskList` (default true) asks every claude for a basic plan through `set_plan` (`withAgentTaskList()`, `TASK_LIST_PROMPT`): one cheap call with the whole plan (a few short steps and the current index), served by `kunj agent mcp` (src/lib/plan-mcp.ts, a stdio MCP server in kunj's plugin, claude-plugin/.mcp.json, allowed in `--settings` as `SET_PLAN_TOOL_ID`), which appends a `KunjPlan` line that `reducePlan()` reads like `TodoWrite`; the task tools still count as a plan; with every prompt the user sends a `UserPromptSubmit` hook runs `kunj agent nudge` (`planNudgeHookCommand()`, host agents), which prints `planNudge()` of its record (no plan yet: call set_plan; else how far, the current step, call it again when the work moves on), like the work-band mod's topic nudge; the overview keeps an ended agent's last plan dimmed (`endedPlans()`, `ended`). `agent.plan` (default true) also sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, without which newer models have no task list; both go to the session with `new-session -e` only, never in the tmux client's environment (a client that starts the server would give them to every later session). Never hook `WorktreeCreate` to observe: a hook there replaces the creation. Every hook command goes through `hookSafe()` (subshell, errors hidden, exit 0): Claude Code reads exit 2 as a block, and dash exits 2 on a failed redirect. `kunj agent overview [--containers] --json` (`AgentOverviewJson`, `buildOverview()` in src/lib/agent-overview.ts, pure) is the same agents ready to draw: ended ones dropped, a handed-off agent under its parent, the label text, and the position of every stop, loop, marker and elbow; keep layout and wording there, not in a consumer. Spec: docs/specs/agent-overview.md
- `kunj container [start|shell|exec|agent|attach|open|forward|refresh|logs|list|stop|remove|prune|file]` (alias `ct`) - Run a branch in a sandboxed Docker container (see Branch Containers below)
- `kunj ct blueprint [init|snapshot|status|remove]` - The repository's container blueprint and its snapshot image (see Blueprints under Branch Containers)
- `kunj ct cache [status|pull|push] [branch]` - The repository's caches (`container.caches`) and, on a cloud machine whose coordinator has `machine.cache`, the copy between the machine and that store (`ContainerCacheJson`, `ContainerCacheSyncJson`)
- `kunj ct token status [--json]` - Where a new container's GitHub token comes from (`ContainerTokenStatusJson`; never prints the token)
- `kunj ct token setup` / `check [--json]` - Store the Claude Code token for containers from `claude setup-token` (extracted from its output, checked first), and check it with one `claude -p` that has only that token (`ContainerTokenCheckJson`; src/lib/secrets/claude-token.ts)
- `kunj secret [set|import|list|get|rm|env|apply]` - Encrypted secrets (global, repo, branch) and where they go: host commands, worktree files, branch containers (see Secrets under Branch Containers)
- `kunj run [--branch b] [--hold] -- <cmd…>` - Run a host command with the branch's host secrets in its environment
- `kunj hooks [list|add|run|path]` - Inspect, scaffold and test hooks (see Hooks below)
- `kunj repos [list|add|remove|prune|github|clone]` - Repositories kunj has been used in (used by the macOS app); `github` lists what the gh login can clone, `clone <owner/name>` clones into `repos.cloneDir` (bare with `repos.cloneBare`) and adds it (src/lib/github-repos.ts, docs/specs/github-clone.md)
- `kunj sessions [list|kill] [--containers] [--orphans] [--container <c>]` - kunj's tmux sessions (host and, with `--containers`, in containers): owner worktree, attached terminals, CPU/memory, orphans (`worktree-gone`, `idle`); `kill` ends only kunj names (src/lib/sessions.ts, `SessionsJson`; spec docs/specs/tmux-sessions.md). Host agent/shell sessions carry the tmux user option `@kunj_worktree` (their worktree path) so they are found after a branch change
- `kunj search <pattern> [paths…] [--in worktrees,branches,containers,commits,logs] [--all] [-i] [-F] [-w] [-b <branches>] [--current]` - Search every worktree (uncommitted work included) with `git grep`, and on request branches without a worktree, running branch containers, commit messages and work logs; `SearchJson` (src/lib/search.ts, docs/specs/search.md). On the fast path; the container module is loaded only for `--in containers`
- `kunj lsp [list|run <language>] [--branch b]` - Language servers for the workspace app's editor: `list --json` (`LspListJson`: configured servers from `lsp.servers.<lang>` over the defaults typescript/swift/go/cpp, installed or not, restart class, lifecycle settings `lsp.*`), `run` starts one in the worktree with stdio passed through and its `cachePaths` added to info/exclude; codes `lsp-missing`, `lsp-unknown` (src/lib/lsp.ts, docs/specs/language-servers.md). On the fast path
- `kunj events [--json] [--repo <path>...]` - Stream changes to worktrees, containers and agents as NDJSON (see Events below)
- `kunj machine [setup|list|status|create|suspend|resume|stop|start|delete|prune|image|providers|coordinator] [branch] [--remote <coordinator>]` - Cloud machines, one per branch session, through a coordinator (local, auto-started, or a remote `kunj serve --machines`); `MachineListJson`, `MachineJsonResult`, codes `machine-*`, `provider-cli-missing`, `coordinator-*` (see Cloud machines under Remote Containers)
- `kunj resources [--json]` - Everything kunj manages, wherever it is: containers, services, helpers, volumes, networks and images on this computer's Docker and every remote, cloud machines, golden images and the cache store of every coordinator (`ResourcesJson`, src/lib/resources.ts; read-only, wakes no machine; on the fast path). The workspace app's Window ▸ Resources shows it
- `kunj install [vscode|macos|workspace|all]` - Download the VS Code extension / macOS app / Workspace app from the GitHub release and install them (also offered at the end of `kunj setup`); `kunj install skill` copies the packaged Claude Code skills (`claude-plugin/skills/{handoff,teleport,blueprint}`) to `~/.claude/skills/` (src/lib/skills.ts); `claude-plugin/` is also a Claude Code plugin that `kunj agent` loads into every claude it starts (`--plugin-dir`, `withAgentPlugin()`), so agents have `/kunj:handoff` without installing

## New Branches

`kunj create`, `kunj switch -c` and `kunj worktree add -b/-c` all start a new branch from the same
base, resolved by `resolveBaseRef()` in src/lib/base-branch.ts: `--base <ref>`, else
`preferences.defaultBaseBranch`, else the repo default (origin/HEAD, then main/master). With
`preferences.baseFromOrigin` (default true) the base is fetched and the branch is made from
`origin/<base>`; `--no-origin` uses the local branch for one command. A ref that is not a branch
(a commit, tag, `HEAD~2`) is used as given. New branches are created with `--no-track` so they do
not treat the base as their upstream. base-branch.ts only imports child_process because the
worktree fast path uses it.

## Worktrees & VS Code Extension

`kunj worktree` (src/commands/worktree.ts, src/lib/worktree.ts) wraps `git worktree` and tracks *editor sessions*: editors register the worktree they have open with `kunj worktree session start --pid <pid>`, and `kunj worktree list --json` reports those sessions per worktree. Sessions live in `~/.kunj/worktree-sessions.json` and are pruned when their PID is dead.
New worktrees default to `${repoconfig}/kunj/worktrees/<branch>` (`worktree.baseDir`, default in
src/lib/worktree-defaults.ts), which keeps them out of the working tree in a normal repo and inside
the repository directory in a bare one. Bare repositories are supported throughout: `--show-toplevel`
fatals there, so ask git for `--git-common-dir` first. Pull requests are fetched in one `gh pr list` (or `glab mr list`) call and cached for 60s in `~/.kunj/pr-cache.json`; pass `--no-pr` to skip or `--fresh` to bypass the cache.
`list --containers` adds the repository's branch containers (`containers: { available, message?, items }`,
each a `kunj ct list --json` container plus its branch's `pullRequest` from the same `gh` call) for the
extension and the macOS app, which show them as rows like worktrees (docs/specs/containers-in-apps.md).
The container module is imported lazily only then, Docker is asked concurrently with git, and Docker
being down gives `available: false`, never a failed listing.

**Performance:** `src/index.ts` has a fast path (`src/commands/fast.ts`) that loads only the requested command for `worktree`, `repos`, `search` and `prompt-info`, because importing the full registry pulls in AWS, LangChain and Jira and costs ~1s. A listing makes one `git rev-parse`, one `git worktree list` and one `git status --porcelain=v2 --branch` per worktree. Keep it that way: don't add per-worktree subprocesses or heavy top-level imports to these modules.

**Keep files:** files deliberately left out of git (e.g. `.env`) can be stored per repository in `~/.kunj/{reponame}/keep/` under their path relative to the worktree root (src/lib/keep.ts). `addWorktree()` applies them to every newly created worktree, and `kunj worktree keep apply [-a]` re-applies them to the current worktree (or all of them).

**Opening an editor:** `buildOpenCommand()`/`openWorktree()` in src/lib/worktree.ts launch `worktree.editorCommand` (default `code`) detached. VS Code-like editors (code, cursor, codium, windsurf) get `-r` to reuse the window, or `-n` with `--new-window`, unless the configured command already sets a window flag. An empty command disables opening.

The VS Code extension in `vscode-extension/` is a separate npm package (own `package.json`, esbuild bundle) that shells out to `kunj … --json` for everything. Build it with `cd vscode-extension && npm install && npm run build`; package with `npm run package`. Keep the CLI's JSON output backwards compatible, the extension depends on it.

**Workspace app contract:** the types in src/lib/json-types.ts (`WorktreeListJson`, `ContainerListJson`,
`ReposJson`, `ErrorJson`, `AgentStatusJson`, `AgentStopJson`, `FileReadJson`, `FileWriteJson`, `EventJson`, `SearchJson`, `ConfigSchemaJson`, `ConfigSetJson`, `ConfigUnsetJson`) are the
published, type-only JSON contract (`types` in package.json; consumers import `from 'kunj'`). Commands build their
JSON against these types (`satisfies` or a type annotation) so the compiler checks it, and fields are only ever added, never renamed or
removed. Consumers: the VS Code extension, the macOS app and the workspace app. Errors in `--json` mode are
`{ error: { code, message } }` when the error has a string `jsonCode`, else `{ error: "<message>" }`; `kunj ct`
always prints the object shape. `kunj events --json` is the NDJSON change stream, `kunj ct file read|write` the
container file access.

**Worktree identity:** a worktree is its path, never its branch (the branch changes with a checkout and is gone
during a rebase). Find its sessions by the `@kunj_worktree` tag (`worktreeAgentSessions()`), its saved conversations
by `cwd` (`savedAgents(…, scope)`), and take a new session name only through `freeSessionName()`; the workspace app's
id, layout key and kunj arguments use the path too (`worktreeId()`, `Environment.target`).

**Worktree agents:** `kunj agent` (src/commands/agent.ts, src/lib/agent-session.ts) runs `agent.command`
(default `claude`) in a host tmux session for a worktree. The `KUNJ_*` variables go in argv
(`new-session -e`, tmux 3.2+), because tmux builds a new session's environment from its server, and
`TMUX` is dropped so it works from inside a pane. A tmux server keeps the directory of the client that started it and, once that directory is deleted, starts every new session there whatever `-c` says (node then dies in `process.cwd()`, the pane shows `[exited]`): so `runTmux` starts tmux in the home directory (`spawnCwd()`) and `agentArgv` wraps the command with an explicit cd (`inDirectory()`); keep both. Without tmux (or with `--no-tmux`) `start` runs the
command directly (`$SHELL -lc`, a one-line hint on stderr when tmux is missing, exit code passed
through), like `kunj ct agent` in an image without tmux; `status` still reports `running: null` and
`stop` fails with `tmux-missing`. `readTmuxSessions()` tells `'missing'` (ENOENT) from `'failed'`;
only "no server running"/"error connecting to" count as no sessions. One tmux server serves the host, so the
session name is `agentSessionName()`: the container name from `containerNames()` with `.` and `:`
replaced by `-`. `listWorktreesDetailed()` makes one `tmux list-sessions` call per listing (in the
same `Promise.all` as the git calls, only with status) and sets `WorktreeInfo.agent`
(`{ running, session }`); `running` is null when tmux is not installed. Keep it one call, not one per
worktree. `AgentError` prints without a stack trace (listed in BaseCommand). Repo name and id come from
`repoIdentity()` (src/lib/repo-identity.ts).
Persistent shells (the workspace app's shell tabs): `kunj worktree shell [branch] --session <id>` runs
`$SHELL -l` (else `sh`) in the tmux session `shellSessionName()` = the agent name with `kunjsh-` for
`kunj-` plus `-sh-<id>`, so `kunj events` and the listing, which match `kunj-`, never see it as an agent;
`kunj ct shell --session <id>` uses the session `sh-<id>` in the container (tmux probed like `ct agent`).
`<id>` is `[A-Za-z0-9_-]{1,32}` (`checkShellSessionId()`, `bad-session-id`). Without tmux or with
`agent.tmux` false the shell runs directly; `agent.tmuxStatus` applies. `--kill` ends the session and
always exits 0 (`{ killed }` with `--json`), also for a removed worktree or a stopped container;
without `--session` it ends every shell session of the branch (`kunjsh-…-sh-*`, or `sh-*` in a container).
Several agents per worktree (one per app tab): `kunj agent --session <id>` runs `agentSessionName(…, id)`
= the default name plus `-a-<id>` (still `kunj-`, so the events poll and the per-session hook state
file work); `stop --session <id>` / `stop --all` exit 0 when nothing ran and report `stopped`. The
listing and `agent status` find a branch's sessions with `agentSessionsOf()` in the same one tmux call:
`running` when any runs, `state` waiting when any waits (`combineAgentStates()`), `sessions` lists them.
In a container `kunj ct agent --session <id>` uses tmux `agent-<id>` and `/tmp/kunj-agent-state-<id>`,
`--kill [--session]` ends one or all (`agent`, `agent-*`), `ct attach --session` attaches one, and
`STATUS_SCRIPT` prints `session=<name> <state>` for each, read back by `parseStatus()` (`agentSessions`).

## Branch Containers

`kunj container` (alias `ct`, src/commands/container.ts) runs a branch in a Docker container with its
own clone, mainly to run an agent with permissions skipped. Origin is the only channel in and out;
nothing from the host is bind-mounted. Specs: docs/specs/ (one file per topic; overview in
docs/specs/container-system.md, phase 1 in docs/specs/branch-containers.md). Phase 2
(docs/specs/container-phase-2.md) adds sidecar services, `open`,
`forward --auto`, `prune`, Docker-in-Docker (`container.dockerInDocker`) and the host MCP bridge. Phase 3 is the workspace IDE
(docs/specs/workspace-ide.md): its CLI contract has shipped, the app has not.

**Modules:** `src/lib/container/{backend,docker,names,devcontainer,image,seed,env,lifecycle,forward,autoforward,services,editor,prune,dind,errors,files,mcpbridge}.ts`.
`prune.ts` (`planPrune`/`applyPrune`) removes containers of branches gone from origin (missing from one
`git ls-remote --heads origin` and present as `refs/remotes/origin/<b>` in the clone; unreachable origin
removes none) only when the remove guard is clean, checked at plan and again at removal, or `--force`;
orphans found by labels (helpers, services, networks of a repo/branch with no main container and nothing
created in the last `ORPHAN_GRACE_MS` = 10 min, so a start waiting on services is not one; volumes
only with `--force`); only `--yes` or a confirmation applies (`--force` is not consent);
snapshots of another hash (all kept when the hash is unknown), other versions' `kunj-sandbox`/`kunj-nethelper`/`kunj-sandbox-dind`
tags and stopped containers older than `container.pruneAfterDays`; never an image a container uses.
`autoforward.ts` polls `/proc/net/tcp{,6}` (not `ss`, which most images lack) and forwards new listeners (127.0.0.1 only).
The poll and every branch-container tunnel (`forward <port>` too) exec in the network helper (shared network
namespace, `socat` in its image), never in the main container, which may not be READY yet after a quick
restart; services are tunnelled through their own container. A forwarder is bound to one run of the main
container (`containerRun()`'s `startedAt`) and exits on the first check that finds it stopped or restarted.
Running forwarders, manual `forward` ones included, are in `~/.kunj/container-forwards.json` keyed by
container id (dead pids pruned on read, atomic writes); a port-0 record marks an `--auto` forwarder, and
`agent` spawns a detached one unless `container.forward.auto` is `false` or one is registered for the container.
`dind.ts`: `sysbox` (`--runtime sysbox-runc`, refused unless `docker info` lists it) or `privileged`
(needs `container.allowPrivileged`, refused on Docker Desktop whatever the context): capabilities kept,
`/var/lib/docker` on `<container>-docker`, the `kunj-sandbox-dind` image (only on top of kunj's sandbox;
a devcontainer or custom image is refused). `dockerd` is started by `kunj-dind-start` as root only after
READY (start and resume), and never in a snapshot (`StartOptions.withoutDind`: same image, so the hash
agrees, but no dockerd and no docker volume).
The images' build contexts live in `src/container/{sandbox,nethelper,sandbox-dind}/` and are copied to
`dist/container` by `scripts/copy-container-assets.js` as part of the build. Their tags are
`kunj-sandbox:<hash>` / `kunj-nethelper:<hash>` (no kunj version, so a release with an unchanged context
reuses the images and the blueprint snapshots, `imageContentKey()`), the hash covering the build
context's files (`assetHash()` in image.ts), so editing a Dockerfile or `firewall.sh` rebuilds;
`kunj-sandbox-dind:<version>-<hash>` also hashes the sandbox tag it is built FROM.

**Backend rule:** only `docker.ts` spawns `docker`. Everything else programs against the
`ContainerBackend` interface (backend.ts) so a remote backend can be added later; unit tests use
`FakeBackend`.

**Files:** `ct file read|write [branch] <path>` (src/lib/container/files.ts) validates paths against `/workspace` and runs as the sandbox user; `read` refuses files over `MAX_READ_BYTES` (8 MB, `too-large`) and caps the exec's stdout (`ExecIO.maxStdout`); its errors carry a `ContainerError` code (`bad-path`, `not-found`, `write-failed`, `too-large`) printed as the `--json` error code. It is for text: `read` decodes UTF-8, and symlinks inside /workspace are followed (the sandbox boundary is the container, not the path check).

**Naming and state:** containers, volumes and networks are `kunj-<repo>-<b>-<h>`, where `<h>` is a
short hash of the exact branch name, because `branchToDirName` collapses `feature/x` and
`feature-x` (names.ts). There is no state file: `kunj.*` labels on the Docker objects are the only
state, and a reused container must match its labels.

**Fast path:** `container` and `ct` are in `FAST_COMMANDS` (src/commands/fast.ts). Keep top-level
imports light, load inquirer lazily and do not import the AWS or LangChain modules.

**No code before READY:** the main container runs with `--entrypoint sleep`, and the network helper
(a sidecar sharing its network namespace, holding NET_ADMIN) applies the firewall and then touches
`/tmp/kunj-ready`. The main container runs with all capabilities dropped except CHOWN, DAC_OVERRIDE,
FOWNER, SETUID and SETGID (`MAIN_CAPABILITIES` in lifecycle.ts); never give it NET_ADMIN or NET_RAW
(Docker-in-Docker is the one opt-in exception). Nothing may be exec'd in the main container
before that file exists. `start` (not `open`, `keepStaleHelper`) replaces a running helper whose image is
not the current `kunj-nethelper` tag the same way, after ending that container's registered forwarders and
bridges; a running main whose helper replacement fails is stopped. firewall.sh builds its rules in
`KUNJ-OUT-NEW` and swaps the chain in, so reloading on a running container never opens a gap.

**Secrets:** they travel in the `docker run` env-file and, re-rendered on every start, on an exec's stdin into
the 0600 `~/.kunj/env.sh` that `/etc/profile.d/kunj-env.sh` sources (`renderEnvFile()`, envfile.ts; G9 in
docs/specs/start-refresh.md). Never pass them with `docker exec -e`
(visible in `ps` and `inspect`) and never put them in labels. The git credential helper
(`src/container/sandbox/git-credential-kunj`) is streamed into `$HOME/.kunj/bin/` of every container
that gets a token, whatever the image, and answers only for origin's `host[:port]`.
When container.env names `GH_TOKEN`, the host env gives none of `TOKEN_KEYS` and `container.useGhToken`
is not false, a GitHub origin (github.com, or a host in gh's `hosts.yml`) gets
`gh auth token --hostname <host>` as `GH_TOKEN` (src/lib/container/tokens.ts, execFile, 10 s, no
shell). It is asked lazily (a new container, or seeding a resumed one), never for a snapshot (its
`container.env` is empty); tests pass `StartOptions.tokenLookup` so they never reach the real gh.

**Tests:** `npm test` runs everything with the fake backend. `npm run test:docker`
(`*.docker.test.ts`) drives a real Docker daemon, builds the images and checks the firewall; it
skips itself when Docker is unavailable.

**Functional tests:** `npm run test:functional` (`test/functional/*.functional.test.ts`,
`jest.functional.config.js`) drives the built CLI (`node dist/index.js ct …`) as a user would, in a
throwaway repository whose origin is a `git daemon` on the host (helpers shared with the Docker suite in
`src/lib/container/__tests__/git-origin.ts`), with a throwaway `HOME` so `~/.kunj` is never touched, and
asserts on `--json` output, exit codes and `docker inspect`. They cover start/list/stop/resume/remove,
exec and shell, forwarded secrets and the secret vault (`kunj secret`, `kunj run`, `agent --no-tmux`, `worktree add`,
`ct start`), the firewall, the remove guard, blueprint snapshots, services, forward and
`--auto`, agent/attach, open, prune, Docker-in-Docker refusals, the MCP bridge and the container hooks.
Opt-in only: without `KUNJ_FUNCTIONAL=1` (which the script sets) every file is skipped, and `npm test` /
`npm run test:docker` never see them (their roots are `src/`). They take many minutes, need Docker
(the sandbox image has tmux for the agent test) and `script` on the host, build the CLI first, and remove
everything labelled with the test repository after each test. `KUNJ_FUNCTIONAL_SLOW=1` adds the
10-minute orphan-volume prune test; `KUNJ_FUNCTIONAL_PRUNE_IMAGES=1` lets `prune --yes` run even when it
would also remove kunj images of other versions on the daemon (otherwise only its dry run is checked).

**Hooks:** `${...}` values in `hooks.*` config commands are quoted for the context they sit in
(`expandVariablesQuoted()` in config-vars.ts): single-quoted when bare, escaped inside `"..."`,
`'\''`-spliced inside `'...'`, and quoted as bare inside `$(...)` and backticks (which open a fresh
unquoted context even within `"..."`; backtick spans get one more level of escaping), so every
form passes the value literally. The container
hooks are `pre/post-container-create` and `pre/post-container-delete` with `branch`, `container`,
`image` (and `pre/post-machine-create|delete` for cloud machines); the create hooks are skipped when `start` resumes an existing container.

**MCP bridge:** `mcpbridge.ts` bridges host stdio MCP servers (`container.mcp`, host config only;
v1 only `chrome`) into the container, for one container run (`containerRun()` StartedAt). Root runs
only `mkdir`/`chown`/`chmod 700` of `/run/kunj-mcp`; the listener (`socat UNIX-LISTEN:…sock,mode=600
STDIO`, no `fork`: one session at a time), its pid file and its stop run as the user, and the stop
checks the pid's cmdline. The host server (only `cfg.env` + PATH/HOME) starts on the first complete
message; the default one is pinned (`CHROME_DEVTOOLS_MCP`) and gets a per-session `--userDataDir` and
TMPDIR in a temp dir whose prefs refuse downloads, deleted afterwards. The agent drives a browser on
the Mac's network, so the filter is deny by default: `BROWSER_TOOL_ARGS` (tools and, per tool, their
arguments, checked against the pinned version), `isPathKey` at any depth (too deep is refused), ids
short strings or safe integers and unique in flight, batches refused with one error, container text
quoted at most 100 characters, every tool list in a reply filtered by shape, the server's `roots/list`
answered empty by the bridge (container roots stripped, its replies to those dropped), malformed lines
dropped, lines capped at 4 MB (16 MB from the server), reading paused while either side does not drain
(8 MB waiting for the container ends the session), a thrown error ends the session, never the process, navigation only to the forwarded host
ports unless `allowOrigins` (explicit navigation only, not a network boundary). Never add a tool or an
argument that takes a host path; bump the pin only after re-reading the new version's tools. `kunj ct agent` (and start) merge `mcpServers.<name>` into the user's
`~/.claude.json`; agent spawns a detached `kunj ct mcp`, registered in `~/.kunj/container-bridges.json`
(`pidRegistry`, shared with the forward registry).

**Keep files:** applied on create and again on every start (not `open`) by `syncKeepFiles()` (keepsync.ts), which
replaces a file only while the container's copy is the hash it recorded in `/workspace/.git/kunj/keep-applied`;
an edited copy is reported and kept unless `kunj ct keep apply [branch] --force` (docs/specs/start-refresh.md).

**Host files:** `container.files` (`hostPath:containerPath`, folders too) is copied on create and again on every start, a running container's
included (`copyHostFiles()` in lifecycle.ts): the host is the source of truth. It is how a user's `~/.claude/skills` reach a container; there is
no separate skills setting. The rest of the user's Claude Code config (CLAUDE.md, agents, commands, safe `settings.json` keys, enabled plugins with their marketplace manifest, MCP servers without env, headers or host paths) is copied on create and every start by `copyClaudeConfig()` (claudeconfig.ts, `container.claudeConfig`, never for a snapshot; docs/specs/claude-config.md). On the wire an empty stdin frame is the end of input, so
`RemoteKunjBackend` never sends an empty chunk and the server drops input that arrives after the end.

**Caches:** `container.caches` (`[{ name, path }]`, caches.ts) are volumes per repository and daemon
(`kunj-<repo>-cache-<name>-<hash>`, `kunj.role=cache`, no branch label so prune never sees them), mounted in every new
branch container and in the snapshot build with `KUNJ_CACHE_DIR`/`KUNJ_CACHE_<NAME>`, chowned after READY, never in
a rollback or a `ct remove`. kunj puts nothing in them; never add repository-specific knowledge here. On cloud machines a
coordinator's `machine.cache` (`{ bucket, prefix? }`, per coordinator) is a store outside the machines: `MachineProvider.cacheSync()`
gives the rclone image, env and remote (GCE: a bucket through `machine.gce.serviceAccount`), `syncCaches()` runs it in a
`kunj.role=cache-sync` container on the machine (never in the branch container, which cannot reach the credential), pulling at a new
container's start and pushing only on `kunj ct cache push` (`ct cache status|pull|push`).

**Limits and snapshots:** `container.pidsLimit` (default 4096; 512 for the network helper) goes to `docker run --pids-limit` for
main containers and services; a service may set `memory`; `container.memory` stays empty by default. `ct prune` also removes
blueprint snapshots no container uses after `container.snapshotPruneDays` (14). A blueprint's `seedExclude` paths are removed
from the throwaway /workspace (as the sandbox user) before it is copied to the seed.

**Services:** `services.ts` parses and validates services (blueprint `services`, `container.services`, the
devcontainer's compose file read through `backend.composeConfig()`, i.e. `docker compose config
--no-interpolate` on stdin in an empty project directory; first source wins by name), orders them by
`dependsOn` and builds their run spec: `<container>-svc-<name>` on the branch network with
`--network-alias <name>`, only the env and named volumes it declares, no added capabilities, no
published ports, no firewall helper; a service with a `port` is also on the branch container's
`localhost:<port>` through socat listeners the network helper starts before READY (`KUNJ_LOCAL_PORTS` from
`localPortsEnv()`, from the labels on a resume; `"localhost": false` opts out; `forward --auto` ignores those ports), labels `kunj.role=service`, `kunj.service=<name>` and
`kunj.options` (`port`, `healthcheck`, volume names; never env). `startContainer` starts them after
the network and before the branch container (health check polled up to 120 s, then a warning), and
they are in its rollback list; `resume` starts stopped ones and creates newly declared ones (never
removes one; a failed resume stops the ones it started), `--rebuild` removes undeclared ones with their
volumes unless `--keep-volumes`, `stopContainer` stops them and
`removeContainer` deletes them and the volumes in their label. A service with `"shared": true` is one container per
repository per Docker host (`kunj.role=shared`, no branch label, `ensureSharedServices()`), joined to each branch
network with `connectNetwork` and taken off it (`disconnectShared()`) before a branch network is removed; only
`ct prune` removes it, once no main container of the repository is left (docs/specs/shared-services.md). Never give a service host env, a
bind mount, a capability or `--privileged`: its image is chosen by the branch.

**Editor:** `kunj ct open` resumes through `startOrResume()` (never rebuilds) when `needsResume()` says the container,
its helper or a service is down (never for an out-of-date running helper), writes the
Dev Containers extension's per-image config (`imageConfigs/<image>.json`, `:`/`/`/`%` escaped as lowercase
`%xx`, with `remoteUser` and `workspaceFolder`) and launches `worktree.editorCommand` via `buildOpenCommand`
with `--folder-uri vscode-remote://attached-container+<hex of {"containerName":"/<name>"}>/workspace`. An
attached window forwards host git credentials and the SSH/GPG agents into the container, so `open` always
prints `EDITOR_CREDENTIALS_WARNING` (editor.ts); kunj does not change the extension's behaviour.

**Blueprints:** `.kunj/blueprint.json` (`tools`, `setup`, `maintain`, `lockfiles`, `notes`, `image`, `services`, `aliases`) says how a
new container is set up. `aliases` go to `/etc/profile.d/kunj-aliases.sh` as root after the presets (interactive shells only). `image` (`sandbox` or a reference, `init` writes `sandbox`) wins over `container.image`
and the devcontainer, which it then skips; only `--image` beats it, and a referenced image may not run as root. Design: docs/specs/blueprints.md. Modules:
`blueprint.ts` (parse/validate, resolve, hash, tags, labels), `presets.ts` (lookup and order),
`infer.ts` (`blueprint init`), `provision.ts` (find a snapshot, run presets + `setup` on a new
container, `maintain` on every start except one that just ran `setup`), `snapshot.ts` (build,
`ensureSnapshot()` for start, status, remove). `start` resolves the
blueprint from the working tree's `.kunj/blueprint.json`, then `origin/<default>`, then
`~/.kunj/<repo>/blueprint.json`, builds the snapshot itself when there is none for the hash or it
is stale (falling back to the stale snapshot, else tools + `setup` in the container, when the build
fails; `StartOptions.snapshotHandled` then silences lifecycle's own hints), and starts from
it; `kunj ct blueprint snapshot` is only for building ahead of time or forcing a rebuild.
A preset may have a host half, `<name>.host.sh` (src/lib/container/hostpresets.ts,
docs/specs/preset-host-half.md): it runs on the laptop (never from the repo's `.kunj/presets/`, never for a snapshot)
at `ct start`, `ct agent` and from a detached `ct refresh --watch` (`~/.kunj/container-refreshers.json`, bound to
one container run), and the files it leaves in `$KUNJ_HOST_OUT` go to the container user's home as 0600 through
`DELIVER_SCRIPT` on stdin; `.kunj-refresh` asks for the next run; a failure is a warning. The built-in `aws` preset
mints credentials with `aws configure export-credentials` this way.
Presets are `<name>.sh` in `.kunj/presets/`, `~/.kunj/presets/`, then `src/container/presets/`
(first found wins; copied to dist by the build). They run as root with `sh`, source `_lib.sh`, get
`KUNJ_TOOL_NAME/VERSION/USER`, must install outside the home (it is a volume, not committed), persist
environment with `kunj_env KEY=VALUE` (→ `/etc/kunj/env`, turned into image `ENV` at commit and into
`/etc/profile.d/kunj-tools.sh`), and must end with `kunj_done <version>` (kunj reads the result file;
prints `installed <name> <version>`). Tool values are validated twice (`TOOL_WORD` in blueprint.ts and
`kunj_check_words` in the preset): never let a value become an option or a path. The hash is
`computeBlueprintHash()` only: blueprint text, the listed lockfiles' blob ids (none by default) at `blueprintRef()` (origin's
default branch, never the current worktree), the base image tag and the presets' content hashes;
start, snapshot, status and list must all call it. The snapshot is an ordinary `startContainer`
(`namesFor: '<branch>:snapshot'`, no env, keep files, files, ports or agent, so no secrets in the
image) whose `/workspace` is copied to `/opt/kunj/seed` and committed as `kunj-blueprint-<repo>:<hash>`,
labelled `kunj.blueprint.{hash,ref,base,user,createdAt}`; older snapshots of the repo are deleted.
The temporary container clones a bundle, not origin: `makeBranchBundle()` fetches the branch on the
host (its credentials) and bundles it as the one ref `refs/heads/<branch>`; `StartOptions.bundle`
streams it in as the sandbox user, `seedScript({ bundlePath })` clones it, resets `origin` and skips
the fetch, and the file is removed before the commit (`/tmp` is in the image). With a bundle, start
skips the SSH `no-token` refusal and the unpushed gate. Never forward a token into a snapshot;
`--no-bundle` is the escape hatch (public origins only).
Seed sentinels in `/workspace`: `.kunj-seeded` (the seed finished; ignored file, never in a snapshot),
`.kunj-copying` (a copy from the snapshot is in progress: only then may `/workspace` be wiped and
recopied, never a real checkout), `.kunj-fresh` (a complete copy whose branch must still be moved to
origin's; removed once it is). All three are in `.git/info/exclude`. Never run presets or `setup` as
the wrong user: presets as root, `setup`/`maintain` as the sandbox user (`sh -lc` in /workspace).
`npm run test:docker` covers the snapshot (labels, jq from the apt preset, seed contents, no secret
ENV), a snapshot via the bundle (no `git clone git://` exec, seed HEAD is origin's; the host reaches
the git daemon through `core.gitProxy`), a start from it (no clone, `maintain` ran, origin URL), the stale hint, `--no-snapshot`, a failing
`setup` leaving nothing behind, and `removeSnapshots`.

**Secrets:** `kunj secret` (src/commands/secret.ts) and `kunj run` (src/commands/run.ts), both on the
fast path, over `src/lib/secrets/{dotenv,vault,errors,keyprovider,resolve,deliver,host}.ts`. Design:
docs/specs/container-system.md#secrets. Global secrets in `~/.kunj/secrets.enc` (env only), repo and
branch ones in `~/.kunj/<repo>/secrets.enc`: a JSON envelope, AES-256-GCM with `version`/`kdf`/`salt` as
AAD, atomic 0600 writes; a file that does not parse or decrypt is `secrets-corrupt` and never
replaced. The key: Keychain item `kunj-secrets`/`kunj` (written through `security -i` on stdin, added
without `-U` and read back), `secret-tool` on Linux, else the scrypt `passphrase` kdf;
`KUNJ_SECRETS_KEY` opens keychain-kdf files; `secrets.keyProvider` picks the provider for a new vault,
an existing file's kdf decides how it opens, and a new key is made only when no vault file exists.
Resolution is global → repo → branch (most specific wins), then filtered by target (`host`,
`container`). A value is never in argv, `docker exec -e`, a label, `--json` (`get`/`env` refuse it) or a
snapshot. Only commands that deliver or manage secrets unlock, and only when a `secrets.enc` exists;
listings (`worktree list`, `ct list`, `events`) never do. Tests use a fixed `KUNJ_SECRETS_KEY` or a
fake `Runner`/prompt, never the real Keychain. Error codes (`SecretError`, no stack trace):
`secrets-locked`, `secrets-corrupt`, `secret-not-found`, `bad-name`, `not-ignored`, `bad-dotenv`.
Host: `kunj agent` and `kunj worktree shell` run their tmux command as the argv array
`hostRunArgv()` = `/bin/sh -c HOST_RUN_SCRIPT kunj-run <node> <kunj> <branch> <shell> -lc <cmd>`: sh runs
`kunj run --hold --env-script` (the vault is unlocked inside the session; the values come back as
`export` lines through a pipe, never argv) and execs the command, so no node process waits beside
every session (without tmux, in-process). The workspace app attaches tabs with `kunj agent|worktree shell
… --exec-script` run as `sh -c EXEC_SCRIPT_RUNNER` (`execScript()`: `cd … && exec env -u … KUNJ_*=… tmux …`,
only env differences on argv), so sh becomes the tmux client; the app uses it for kunj > 1.3.1 or dev
(`supportsExecScript`); `worktree add` renders file deliveries after keep files
(failures are warnings). Rendered host files that git does not ignore are refused (`not-ignored`)
unless `--force`; paths outside the worktree, through a symlinked directory or inside `.git` are
refused always. Containers: container-targeted env secrets join the `docker run` env file only on
create (a multi-line value or a bad file path is refused by `checkSecrets()` before the create hook and
the snapshot), so a changed env secret needs `ct start --rebuild` (the start output hints;
`secretsChanged` in `ct list --json` only, from the `kunj.secrets` label vs. a stamp of the
`secrets.enc` bytes, computed without unlocking); file deliveries are re-rendered as the sandbox user
(mode 0600, anchored line in `.git/info/exclude`) on every `ct start` and on an `open` that resumes;
`kunj ct agent` loads none, snapshots get none, and `kunj ct token status` does not know about a stored
`GH_TOKEN` (it would have to unlock). Migration: `kunj secret list` (text, no `--global`/`--branch`)
prints the `kunj secret import ~/.kunj/<repo>/keep/.env --delete` hint when the repo has no secrets and
a keep `.env`; `kunj setup` offers that import when the repo has no `secrets.enc`.

## Remote Containers

`kunj serve` (src/commands/serve.ts, src/lib/serve/{protocol,server,streams,guard,token,tunnel}.ts) runs on
the Docker host and exposes `ContainerBackend` over HTTP and WebSocket; `RemoteKunjBackend`
(src/lib/container/remote.ts) is the client, picked by `selectBackend()` (src/lib/container/select-backend.ts)
from `--remote <name>` / `container.remote` (`local` forces the laptop). Spec: docs/specs/remote-containers.md.
Thin server: lifecycle, hooks, secrets and bundles stay on the laptop; the box holds only Docker labels and
`~/.kunj/serve/token`. Unary calls are JSON routes under `/v1/`; exec, logs and events are WebSockets (binary
frames with a channel byte: 0 stdin, 1 stdout, 2 stderr; text frames `resize`/`exit`/`error`), copyIn and
buildImage are chunked tar bodies. A client that leaves ends its exec on the box (`ExecIO.signal`, `LogOptions.signal`,
both new; docker.ts kills the child). The server acts only on objects with `kunj.*` labels, builds/commits/removes
only `kunj-*` tags, needs `--allow-privileged` / `--allow-runtime` for those run options, and reads
(`inspectLabels`, `imageExists`, listings) openly. TTY execs (`shell`, `attach`, `agent`) go through the Docker
Engine API on the server (`execTty()` in docker.ts, still the only module that touches Docker) and raw mode on
the client (`Terminal` seam). `kunj remote add|list|remove|ping|token` keeps `~/.kunj/remotes.json` (0600;
https anywhere, http only to loopback unless `--allow-insecure-http`, which marks the entry `insecure`; tokens never listed); `--ssh` remotes get an `ssh -N -L` tunnel per
process (tunnel.ts). `ct open` refuses on a remote (`remote-no-editor`); `ct list --json` reports
`backend.kind/remote/features`, and without `--remote`/`--context` lists the fleet (this machine's Docker and every
remote, in parallel: `remote` on each container, `backends` with who answered, a container id listed once;
`collectList()`, docs/specs/multi-remote-containers.md; branch commands still use the default backend only); detached forwarders and bridges get `--remote`. Tests: `npm run test:remote`
runs the container suites over the wire (`testBackend()` in remote-harness.ts; `itLocal` for the few that
compare stream objects); `remote.docker.test.ts` needs a real daemon.
**Cloud machines** (docs/specs/cloud-machines.md; phases 0–2 built and run on a real Google Cloud project): a small VM
per branch session running Docker and `kunj serve`, behind a **coordinator**, `kunj serve --machines`
(src/lib/serve/machines.ts over `Coordinator` in src/lib/machines/coordinator.ts), which alone talks to the cloud through a
pluggable `MachineProvider` (src/lib/machines/provider.ts; providers by name in providers/index.ts: `gce.ts`, and `ec2.ts`, which is conformance-tested against a simulated `aws` only; only a
provider module spawns its cloud CLI, argv only). Cloud labels are the only machine state (GCE keeps the exact ones in
instance metadata `kunj-labels`). A new machine runs the startup script of src/lib/machines/bootstrap.ts (Docker, Node,
`machine.kunjPackage`, the `kunj-serve` unit with `--allow-pairing`); the coordinator pairs once (`POST /v1/pair` with a
nonce, repeatable for that nonce) and keeps the token in `~/.kunj/coordinator/machine-tokens.json`. Its retry loops open the
endpoint inside the loop (`poll()`): a tunnel to a port that is not listening yet is "not yet", not an error. The
coordinator proxies `/v1/machines/<name>/serve/v1/…` to that machine's serve (src/lib/serve/proxy.ts: http piped, upgrades
as raw bytes, one shared endpoint per machine), and `selectBackend()` roots a `RemoteKunjBackend` (`basePath`) there after
locating the command's branch machine: `ContainerCommand.intentOf()` says which commands create (`start`), wake (acting
ones) or never wake (`stop`, listings). `--remote machines` is this machine's own coordinator, which kunj starts on loopback
when `machine.provider` is set (src/lib/machines/local-coordinator.ts, `--idle-exit`, never while a proxy is open or a
machine is awake). `kunj machine image build` bakes a golden image: a builder machine on the reserved branch `kunj..image-build` (always from the stock image) builds the
blueprint snapshot (`ct blueprint snapshot --machine`), `Coordinator.bake()` stops it and images its disk (role label
`machine-image`), older images go, the builder is deleted; `create()` boots the repository's newest image, and the bootstrap
deletes a baked-in serve token on a machine whose name differs from `/etc/kunj-machine`, so it pairs anew.
`kunj machine setup` prepares a Google Cloud project in idempotent steps (src/lib/machines/setup/gce.ts) and writes the settings.
`kunj ct list` lists a coordinator's machines without waking one (`collectMember()`: containers of running machines carry `machine`, the
rest are `machines` rows); the machine hooks `pre/post-machine-create|delete` (`branch`, `machine`, `provider`) run on the client.
`Coordinator.idleTick()` suspends a machine after `machine.idleMinutes` with no proxied request, open
stream or running agent (src/lib/machines/idle.ts), and stops one suspended `machine.stopAfterDays` (default 3,
`Machine.sleptAt`) so only its disk bills; `machine.deleteAfterDays` only lists in `machine prune` (`asleep-long`), which also
lists golden images of repositories with no machines after 14 days; `kunj machine setup --remove` undoes setup, refusing while
machines or images exist; the machine's own serve does the same 15 minutes later (`--idle-suspend`,
self-suspend.ts, the provider's `selfSuspendScript()`), for when no coordinator runs. The coordinator's question is sent `x-kunj-passive`. `kunj serve` takes named client tokens (`token add|list|remove`).
Tests: `FakeProvider`, a conformance suite every provider runs, and proxy.test.ts (a coordinator serve in front of a
machine serve, in process).

## Repository Registry & macOS App

`~/.kunj/{reponame}/` does not record where a repository lives, so src/lib/repos.ts keeps
`~/.kunj/repos.json` (root, git common dir, name, bare, hidden, lastSeen). A repository is recorded
when `getKunjDir()` first resolves it, by `kunj worktree list` and by `kunj worktree session start`
(how editor windows reach the list). Recording only reads the file unless the entry is new or over an
hour old, because it sits on the fast path. `kunj repos remove` hides an entry rather than deleting it,
so running kunj there again does not bring it back; `kunj repos add` un-hides it.

The menu bar app in `macos-app/` (SwiftUI `MenuBarExtra`, macOS 14+, SwiftPM, no Xcode project) is the
second consumer of the CLI's JSON: it reads `kunj repos --json`, runs `kunj worktree list --json` per
repository, and uses `worktree open|add|remove|prune|pr`, `list --all` and `repos add|remove`. It
resolves `PATH` from a login shell because apps launched from Finder do not get one. Build it with
`macos-app/scripts/bundle.sh` (`--install` copies it to /Applications); the script retries with an
older SDK because the Command Line Tools' newest SDK lacks the SwiftUI macro plugin. It is ad-hoc
signed, not notarized. The release workflow's `macos-app` job attaches `Kunj-macos-<version>.zip`
next to the `.vsix`; `kunj install` (src/lib/apps.ts) finds those assets by name pattern, preferring
the release matching the CLI version, so keep the asset names in step with it.

## Workspace App

`workspace-app/` (AppKit + SwiftTerm, Monaco in two WKWebViews, macOS 14+, SwiftPM, no Xcode project) is
the third consumer of the CLI's JSON: one window listing every worktree and branch container of the repos
in `kunj repos --json` as environments, with terminals, agent tabs (`kunj agent`/`kunj ct agent`, so they
reattach to kunj's tmux sessions), a Changes column and editor tabs. It runs `kunj … --json` with `cwd`
= the repo root and the branch named, refreshes on `kunj events --json` (a child whose stdin it holds),
shows a cloud machine with no container row (`ContainerListJson.machines`) as a stopped container whose Start wakes it (`Environment.machine`),
passes `--remote <the container's remote, or local>` on every `kunj ct` it runs for a container
(`Environment.remoteArguments`; New session's "Run on" popup is `runOnChoices()` over the listing's `backends`),
never imports kunj, never runs `docker`, and runs `git` only read-only with `GIT_OPTIONAL_LOCKS=0`. Its only
state is UI layout in `~/.kunj/<repo>/workspace.json`. Settings (⌘,) is drawn from `kunj config --schema --json`
(`SettingsModel` in Core: rows with value, source and control; `Settings/SettingsWindow.swift`, `SettingRowView`,
`AppSettingsPane`, `ContainerTokensView`) and writes with `config --set-json`/`--unset` in the global config or one
repository's; check it with `--settings <category> --screenshot` and the `-settings*` arguments in a scratch `HOME`
(docs/specs/workspace-settings.md). Window ▸ Overview (`Overview/OverviewWindow`, `OverviewCanvas`) draws every running agent's plan as a line of stops from `kunj agent overview --containers --json`, one call per repository: kunj decides the agents, grouping, text and every position, and the app only strokes them (no layout in Swift; `DemoPlans.swift` and its fixture are generated by `workspace-app/scripts/gen-overview-demo.js`); check with `--demo --overview --screenshot` against docs/workspace-app/design/mockups/overview.html (docs/specs/agent-overview.md). `MIN_KUNJ_VERSION` is 1.3.0 (1.0.0 is accepted as a
dev build), so a JSON or command change it relies on must stay additive. `KunjWorkspaceCore` (Foundation
only) is unit tested with Swift Testing against `Tests/Fixtures/fake-kunj`; build with
`workspace-app/scripts/test.sh` and `scripts/bundle.sh` (`SCRATCH=.build/<name>` when building in
parallel; `--demo --screenshot <png>` renders the mockup data to compare with
`docs/workspace-app/design/mockups/warm.png`). Spec: docs/specs/workspace-ide.md; build details in
workspace-app/README.md. The release's `workspace-app` job attaches `Kunj-workspace-<version>.zip`, which
`kunj install workspace` installs as `Kunj Workspace.app`.

## Events

`kunj events [--json] [--repo <path>...]` (src/commands/events.ts, watcher in src/lib/events.ts,
`EventJson` in json-types.ts) is a long-lived NDJSON stream for the workspace app: `hello` first,
then `git` (`fs.watch` of each repo's git common dir top level, plus `refs/` and `worktrees/`
recursively, started when they appear; never the whole common dir recursively, because worktrees
live in `.git/kunj/worktrees` with their node_modules; filtered by `gitPathMatters()`),
`sessions`/`forwards`/`repos` (the registry files in `~/.kunj`), `plan` (an agent's plan record changed, `session` on the host or `container`; its own type so nobody lists for it), `machine` (a 30 s poll of a local coordinator that already runs, never starting one), `agent` (a poll of `kunj-` tmux
sessions, 5 s; a failed listing is skipped, not read as every agent ending) and `container`
(`ContainerBackend.events()`, filtered on `kunj.repo`; exec/attach/copy actions are dropped because
`kunj ct list` execs and would trigger its own refresh). The watches cannot see a file edited in a
worktree or work inside a container, so a status poll (`statusPollMs`, 10 s) runs one
`git worktree list --porcelain` per repo and one `git status --porcelain=v2 --branch --untracked-files=no` per worktree
(the untracked scan was most of the cost: a full status only every `untrackedEveryTicks` = 6th tick, two hashes per worktree via `splitStatus()`; both `GIT_OPTIONAL_LOCKS=0`), emitting a `git` event when a worktree's hash changes, and, while the
backend is available, one `backend.list({'kunj.role':'main'})` per backend (split by `kunj.repo` in process) and one exec of `STATUS_SCRIPT` (env.ts, shared with
`kunj ct list`) per running main container, emitting `container` with `action: 'status'` when
`{ agentRunning, agentState, agentSessions, head, ahead, dirty }` changes. The first poll only primes; ticks never overlap; a
failing worktree or container is skipped; Docker calls are raced against the abort signal. `hello` is
printed from `onReady`, after the watches, the repo ids and the first tmux and git polls. Changes are
debounced per key (250 ms, the first change starts the timer). An unreachable backend gives one
`backend unavailable`, then `info()` is retried every 10 s until `available`. Container events map to
a repo through an id computed once per repo at startup from `git remote get-url origin` (insteadOf,
includes; userinfo stripped), as the `kunj.repo` label has it (`repoId` is the test seam). It stops on SIGINT/SIGTERM
or when stdin ends, so a child dies with its parent; docker calls still hung then are killed
(`LocalDockerBackend.killChildren()`), and `docker events` runs under a `/bin/sh` tether holding a pipe from kunj, so it ends even when kunj is SIGKILLed. On the fast path; a missing directory is skipped.
`index` is a trigger, so `getWorktreeStatus()` runs `git status` with `GIT_OPTIONAL_LOCKS=0`: otherwise
git rewrites a stale index on every listing, which is another `git` event and another refresh.

## Hooks

Git-style hooks (src/lib/hooks.ts) let users run their own scripts around kunj actions (not around
every git operation). The hook names, arguments and pre/post behaviour are declared in
src/lib/hook-defs.ts, which has no imports so the settings registry and the types can use it
without an import cycle through config.ts. Current hooks: `pre/post-worktree-create`,
`pre/post-worktree-delete`, `pre/post-branch-create` (create, switch -c), `pre/post-branch-switch`,
`pre/post-branch-delete`, `pre-commit`, `commit-msg` (may edit the message file), `post-commit`,
`pre/post-pr-create`, `pre/post-stash` (kunj stash and the auto-stash in src/lib/stash.ts).

For each hook, `runHook()` runs, in order: executables in `~/.kunj/hooks/` (global), executables
in `~/.kunj/{reponame}/hooks/` (repo) - either a file named after the hook or a `<hook>.d/`
directory of scripts in sorted order, skipping `*.sample`, dotfiles and non-executable files -
and then the commands in the `hooks.<name>` config setting (a string or an array, run via the
shell with `${...}` variables expanded). Each hook argument is passed positionally, as
`KUNJ_<ARG>` in the environment and as a camelCase `${var}` (`previous-branch` ->
`KUNJ_PREVIOUS_BRANCH`, `${previousBranch}`), alongside `KUNJ_HOOK`, `KUNJ_REPO_ROOT`,
`KUNJ_REPO_CONFIG` and `KUNJ_REPO_NAME`. A failing `pre-*` (or `commit-msg`) hook throws
`HookError` and aborts the command (BaseCommand prints it without a stack trace); `post-*`
failures come back in the `HookRunResult` and are printed as warnings. In `--json` mode hook
stdout is redirected to stderr and stdin is closed so the JSON output stays clean; `--no-hooks`
skips them.

To add a hook to another command: add its definition to `HOOKS` in src/lib/hook-defs.ts (the
`hooks.<name>` setting is registered automatically from that list), then call
`runActionHook(name, { <arg>: value }, { hooks: config.hooks, jsonMode, skip: options.hooks === false })`
at the right point and give the command a `--no-hooks` option. `runActionHook()` returns
immediately when nothing is installed, so it costs no git call. The worktree hooks instead build
a `HookContext` with `worktreeHookContext()` and call `runHook()`, passing in `repoVariables()`
from a git call they already made, because they sit on the fast path.

## Shell Integration

### Autocomplete

Enable tab completion for commands and options:

```bash
# Install completion
kunj completion --install

# Reload shell
source ~/.zshrc  # or ~/.bashrc
```

### PR# in Shell Prompt

Display current PR number in your shell prompt. Add to `~/.zshrc`:

```zsh
# Function to show PR# in prompt
kunj_prompt_pr() {
  local pr=$(kunj prompt-info 2>/dev/null)
  [ -n "$pr" ] && echo " $pr"
}

# Add to right prompt
RPROMPT='$(kunj_prompt_pr)'
```

See `docs/SHELL_INTEGRATION.md` for detailed setup instructions and advanced configurations.

## Git Operations

Core git operations abstracted in src/lib/git.ts:
- All git commands use `child_process.exec` wrapped with `promisify`
- Functions return structured results or throw errors
- File status parsing handles standard git status codes (M, A, D, R, C, U)

## User Docs

`docs-site/` is the user documentation (Astro Starlight, MDX), published by `.github/workflows/pages.yml`
at `/kunj/docs/` next to the landing page in `site/`. Authoring rules and components are in
docs-site/README.md. The command, settings and hook reference is generated from the sources
(`docs-site/scripts/gen-reference.cjs` → `docs-site/src/data/*.json`, run by `npm run build` there):
after changing a command's options, a setting or a hook, run `npm run gen` in docs-site and commit the
JSON. When behaviour changes, update the matching page under `docs-site/src/content/docs/`.

## Release Process

Tag-based automatic releases via GitHub Actions:

1. Commit changes to main
2. Create version tag: `git tag v1.2.3`
3. Push tag: `git push origin v1.2.3`
4. Workflow automatically publishes to NPM and creates GitHub release

The workflow rewrites package.json *after* the build, so the CLI reads its version from
package.json at runtime (`getVersion()` in src/index.ts) - never inline a version at build time.
`-V` is answered before the command registry loads, for the same reason as the fast path.

See `.github/workflows/README.md` for details. Requires `NPM_TOKEN` secret.

## Code Conventions

- TypeScript strict mode enabled
- Target ES2022, CommonJS modules
- Source in `src/`, output in `dist/`
- Chalk for colored output (v4.1.2 for CommonJS compatibility)
- Inquirer for interactive prompts
- Commander.js for CLI parsing
