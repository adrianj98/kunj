---
type: Feature
title: Worktree Agents
description: kunj agent runs an agent command (default claude) in a host tmux session per worktree, with optional extra sessions, waiting-for-input state via Claude Code hooks, and status in the worktree listing.
resource: src/lib/agent-session.ts
tags: [feature, agent, tmux, worktree, claude]
timestamp: 2026-10-25T00:00:00Z
---

# Overview

`kunj agent` (`AgentCommand`, `src/commands/agent.ts`) runs `agent.command` (default `claude`) in a host
tmux session for a worktree, so the agent outlives the terminal or app tab that started it and can be
reattached. The session name is chosen by kunj, so `kunj worktree list --json` and
[`kunj events`](/features/events-stream.md) can report it. Helpers live in `src/lib/agent-session.ts`.
The command is on the [fast path](/architecture/fast-path.md).

The container equivalent is `kunj ct agent` ([container agents](/containers/container-agents.md)), which
shares `agentArgv()`, `withAgentHooks()` and `checkShellSessionId()`.

Everything specific to one agent CLI is in its adapter, `src/lib/agents/{claude,antigravity}.ts`
(`adapterFor(command)`; null for any other command, which runs with no state, resume or plan). The
Antigravity CLI (`agy`, 1.5.22+) gets a plugin kunj writes per session (`antigravity-plugin.ts`, loaded with
`--add-dir`): `hook.sh` and `kunj agent hook` write the same state, resume and plan files as Claude's hooks,
plus the `set_plan` server, kunj's skills and copies of the user's Claude skills (`agent.shareSkills`). The
plugin's folder must sort after the worktree (`agyPluginRoot()`): agy works in the first of its folders by path.
The session is tagged `@kunj_agent`, a saved conversation resumes in its own agent, `agent.default` picks the
agent when none is named, and `KUNJ_AGENT_KIND` tells `/handoff` which kind to start. No state while agy asks
for permission or after Esc; not in containers yet. Spec: `docs/specs/antigravity-agent.md`.

# Command

| Form | Behaviour |
|------|-----------|
| `kunj agent [start] [branch]` | Start or reattach (default; a first positional that is not an action is the branch) |
| `kunj agent status [branch]` | Whether the session(s) run; `AgentStatusJson` |
| `kunj agent stop [branch]` | Kill the session; `tmux-missing` without tmux, `not-running` when absent |
| `--session <id>` | One of several agents of the worktree, in its own session |
| `stop --all` / `stop --session <id>` | End all / that one; exit 0 even when nothing ran; reports `stopped` |
| `--command <cmd>`, `--no-tmux` | Override the command; run directly in this terminal |

`[branch]` defaults to the current branch. A branch without an existing, non-bare worktree is
`AgentError('no-worktree')`. `start` needs a TTY (`no-tty`).

# Session names

One tmux server serves the host, so names must be unique per repository and branch.
`agentSessionName(repoName, repoId, branch, id?)` takes the branch container name from
`containerNames()` (`kunj-<readable>-<hash of repo id and branch>`, see
[naming](/containers/naming-and-labels.md)) with `.` and `:` replaced by `-` (tmux target separators). With
an id it appends `-a-<id>`, keeping the `kunj-` prefix. Repo name and id come from
`repoIdentity({ commonDir, repoRoot })`, read from files.

`agentSessionsOf(sessions, base)` finds a branch's default and `-a-<id>` sessions in one tmux listing;
`agentSessionId()` validates the id against `SHELL_SESSION_ID` (`^[A-Za-z0-9_-]{1,32}$`).

# Starting

```
tmux -u new-session -A -s <name> -c <worktree> -e KUNJ_BRANCH=.. -e KUNJ_REPO=.. -e KUNJ_WORKTREE=.. -e KUNJ_AGENT_STATE=..
     <node> <kunj> run --hold --branch <b> -- $SHELL -lc '<command>'
     ';' set-option -t <name> window-size latest ';' set-option -t <name> status off
```

* `agentArgv()`: `-A` reattaches an existing session; `-e` (tmux 3.2+) is needed because a new session's
  environment comes from the tmux server, not the client. `window-size latest` makes the size follow the
  last attached client; the status line is off unless `agent.tmuxStatus`. Both options are re-set on
  every attach. `scripts/check-tmux-agent.sh` checks these behaviours in a throwaway Debian container.
* `TMUX` is removed from the environment so it works from inside a pane.
* The session command is wrapped with an explicit cd to the worktree (`inDirectory()`), and tmux itself is
  started in the home directory (`spawnCwd()`): a tmux server keeps the directory of the client that
  started it and, once that directory is deleted, ignores `-c` and starts every new session there.
* `hostRunArgv()` wraps the command in `kunj run --hold`, which unlocks the vault inside the session and
  injects the branch's host secrets; values never go in argv ([kunj run](/secrets/kunj-run.md)).
* Direct mode (`--no-tmux`, `agent.tmux: false`, or tmux missing): `directArgv()` = `$SHELL -lc <cmd>`
  with `hostSecretEnv()` in-process, exit code passed through. When tmux is missing but wanted it prints
  `NO_TMUX_HINT` to stderr. With `agent.tmux: false` a session already running is still reattached.

`readTmuxSessions()` returns a list, `'missing'` (ENOENT) or `'failed'`; only "no server running" /
"error connecting to" count as no sessions, so a transient failure is never read as "no agents". When the
listing failed, `hasTmuxSession()` asks about the one name before starting a second agent.

# Waiting-for-input state

When the command's first word is `claude` and `agent.hooks` is not false, `withAgentHooks()` appends
`--settings '<json>'` from `claudeHookSettings()`: `UserPromptSubmit`/`PreToolUse` write `running`,
`Stop` and `Notification` (`permission_prompt|idle_prompt|elicitation_dialog`) write `waiting`, and
`SessionEnd` removes the file named by `KUNJ_AGENT_STATE` =
`~/.kunj/<repo>/agent-state/<session>` (`agentStateFile()`). `readAgentState()` reads it back;
`combineAgentStates()` gives `waiting` if any session waits, else `running` if any runs.

`SessionStart` copies its input (JSON with Claude Code's `session_id`) to `KUNJ_AGENT_RESUME` =
`~/.kunj/<repo>/agent-resume/<session>.json` (`agentResumeFile()`, host only, never removed).
The workspace app's Suspend Session / Resume Session (sidebar row menu, ⌘⇧U) ends a session's shells and
agents but keeps their tabs; Close All on quit and agents that ended come back suspended and resume from the
sidebar row (`BranchLayout.suspended`, `restorePlan()`'s suspended indexes).
`kunj agent saved [branch]` (`savedAgents()`, `AgentSavedJson`) lists the saved conversations whose session
is not running, newest first, titled by their first prompt; `kunj agent forget` removes them. The workspace
app's Resume Agent… (⌘⇧R) shows that list and opens the picked one with `--session <id> --resume`.
Idle suspend: an agent waiting for input longer than `agent.suspendAfterMinutes` (default 60, 0 off) is ended by
a sleeper the Stop/Notification hooks start (`IDLE_SUSPEND_HOOK`), which leaves `<state file>.suspended`; the
next `kunj agent start` of that session resumes the conversation (docs/specs/tmux-sessions.md).
**Plan record** (`agent.plan`, default on; src/lib/agent-plan.ts, docs/specs/agent-overview.md): the same
`--settings` carry hooks (`PostToolUse` on `TaskCreate|TaskUpdate|TodoWrite|ExitPlanMode`, `PreToolUse` on
`Agent|Task`, `SubagentStart`, `SubagentStop`, `CwdChanged`, `SessionStart`) that append one line
`{"kunj":{"t","branch"},"hook":<input>}` to `KUNJ_AGENT_PLAN` = `~/.kunj/<repo>/agent-plan/<session>.ndjson`
(`/tmp/kunj-agent-plan[-<id>]` in a container). `reducePlan()` turns the record into steps (Claude's task
list), the current step, subagents with their own steps (a subagent's calls carry `agent_id`; it shares the
session's task list), branch/worktree/fork/compact markers and the parent of a handed-off agent
(`parentLine()`, written by a start from inside another agent's session). `kunj agent plan [--all] --json`
and `kunj ct agent --plan` print it as `AgentPlanJson`; `kunj events` sends a `plan` event (its own type,
with `session`, or `container` for a branch container) when a record changes. `kunj agent overview [--containers] --json` (`AgentOverviewJson`, `buildOverview()` in
src/lib/agent-overview.ts) is the same agents ready to draw: grouped, with their text and positions.
A background subagent has no task tools at all, so each of a subagent's tool calls is recorded too
(`subagentToolHookCommand()`: id and tool name only) and its loop shows "N tool calls, now <tool>".
The agent is started with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`: newer models have no
task tools without it. With `agent.taskList` (default true) it is also told to keep a task list
(`withAgentTaskList()`, `--append-system-prompt TASK_LIST_PROMPT`): most agents never used the task tools
unasked, so the Overview had nothing to draw. The record is never emptied: a new conversation (/clear, a
fresh start) goes on after the earlier conversations' finished steps (`HISTORY_STEPS`, 30) behind a `new`
marker, and the overview keeps an ended agent's last plan (`endedPlans()`, lane `ended`, drawn dimmed).

`kunj agent start --resume` reads it with `readAgentResume()` when the tmux session is not running and
runs `claude --resume <id>` (`withAgentResume()`). The workspace app passes `--resume` for restored agent
tabs (docs/specs/tmux-sessions.md#quitting-and-resuming).

# Detached starts and handoff

`kunj agent start --detach` starts the session with `new-session -d` instead of `-A` and returns
(`AgentStartJson` `{ branch, worktree, session, id, started }` with `--json`; `started: false` when it
already ran, and then nothing is sent). `--prompt-file <f>` (claude commands only, 256 KB at most)
copies the file to `~/.kunj/<repo>/agent-prompts/<session>.md` (0600) and appends
`"$(cat '<copy>')"` to the command (`withAgentPrompt()`), so the shell tmux runs reads it as one
argument. `--open-in-app` sets the tmux user option `@kunj_open` to `app` (`SESSION_OPEN_OPTION`);
`readTaggedTmuxSessions()` reads it with `@kunj_worktree`, and the events poll adds `id`, `worktree`
and `open` to a new session's `agent` event. The workspace app turns that into
`KunjEvent.openAgent`, waits up to 30 s for the worktree to be listed (`resolvePendingOpens()`), then
opens, selects and focuses the tab. The `/handoff` skill (`claude-plugin/skills/handoff/SKILL.md`) drives it: `claude-plugin/` is a
Claude Code plugin in the package that `kunj agent` passes to every claude it starts
(`withAgentPlugin()`, `--plugin-dir`, so agents have `/kunj:handoff` with no install), and
`kunj install skill` still copies the skill into `~/.claude/skills/` (`.kunj-version` marker,
src/lib/skills.ts) for a claude started by hand. Spec: docs/specs/agent-handoff.md.

`--teleport <session>` (a Claude Code web session id or its claude.ai/code URL, `checkTeleportId()`)
appends `--teleport <id>` to a new claude session's command (`withAgentTeleport()`); claude only, not
with `--resume` or `--prompt-file`. `/handoff --teleport <session>` and the `teleport` skill
(`claude-plugin/skills/teleport/`, also in `KUNJ_SKILLS`) create a worktree and start it detached,
with no brief. The teleporting command runs under `TELEPORT_GUARD_SCRIPT` (`withTeleportGuard()`): a failed
claude keeps its pane open with the error, and the placeholder branch is deleted once claude switched the
worktree to the web session's branch; `start --detach` waits for that (`teleportOutcome()`, `teleport` in
`AgentStartJson`).

# Status in the listing

With status, `listWorktreesDetailed()` makes one `tmux list-sessions` call in the same `Promise.all` as
git and sets `WorktreeInfo.agent` for existing non-bare worktrees on a branch:

```ts
{ running: boolean | null, session: string, state?: 'running' | 'waiting' | null, sessions?: AgentSessionJson[] }
```

`running` is null (and `sessions` absent) when tmux could not be asked. `kunj agent status` reports the
same: without `--session`, `running` is any session; `sessions` lists `{ session, id, state? }`.

# Settings and errors

| Key | Default | Meaning |
|-----|---------|---------|
| `agent.command` | `claude` | Command to run |
| `agent.tmux` | `true` | false runs directly, like `--no-tmux` |
| `agent.tmuxStatus` | `false` | Show tmux's status line |
| `agent.hooks` | `true` | Pass the Claude Code state hooks |
| `agent.taskList` | `true` | Ask claude to keep a task list (needs `agent.plan`) |

`AgentError` codes (`jsonCode` in `--json`, printed without a stack trace): `tmux-missing`, `no-tty`,
`not-running`, `no-worktree`, `bad-session-id`.

# Related Concepts

* [Persistent shells](/features/persistent-shells.md) - same tmux machinery, `kunjsh-` names
* [Container agents](/containers/container-agents.md), [kunj run](/secrets/kunj-run.md)
* [Worktrees](/features/worktrees.md), [Events stream](/features/events-stream.md), [Workspace app](/apps/workspace-app.md)

# Citations

[1] [src/commands/agent.ts](/src/commands/agent.ts)
[2] [src/lib/agent-session.ts](/src/lib/agent-session.ts)
[3] [src/settings/agent.ts](/src/settings/agent.ts)
[4] [src/lib/worktree.ts](/src/lib/worktree.ts)
[5] [src/lib/repo-identity.ts](/src/lib/repo-identity.ts)
[6] [src/lib/container/names.ts](/src/lib/container/names.ts)
[7] [src/lib/json-types.ts](/src/lib/json-types.ts)
[8] [scripts/check-tmux-agent.sh](/scripts/check-tmux-agent.sh)
[9] [CLAUDE.md](/CLAUDE.md)
