# tmux sessions: list, usage, orphans

`kunj sessions` and the workspace app's Sessions window: every tmux session kunj started (host agents
and shells, and with `--containers` the ones inside running branch containers), what is attached to
each, its CPU and memory, and whether it is orphaned, so stray sessions can be found and ended.

## Status

| Part | State |
| --- | --- |
| `kunj sessions list [--containers] [--idle-hours n] [--json]` (`SessionsJson`) | Shipped |
| `kunj sessions kill <names…> [--container c] [--orphans] [--if-detached] [--json]` (`SessionsKillJson`) | Shipped |
| `@kunj_worktree` tag on host agent and shell sessions | Shipped |
| Workspace app: Window > Sessions (⌘⇧S) | Shipped |
| Workspace app: CPU and memory of a worktree's host sessions on its sidebar row | Shipped |
| Sessions follow their worktree across a checkout (CLI: listing, `agent`, `worktree shell`) | Shipped |
| Workspace app: tabs follow their worktree across a checkout | Shipped |
| Opening a listed session as a tab | Not done (Copy Attach Command instead) |
| Workspace app: quit asks Leave Running / Close All Sessions (Leave Running after 20 s); Session > Close All Sessions… | Shipped |
| Host Claude agents save their session id; `kunj agent --resume`; restored agent tabs resume | Shipped |
| Workspace app: Suspend Session / Resume Session (sidebar row menu, Environment menu ⌘⇧U); Close All on quit and ended agents restore suspended, sidebar shows "Suspended" | Shipped |
| `kunj agent saved` / `forget` (`AgentSavedJson`, `AgentForgetJson`); workspace app Resume Agent… (⌘⇧R, sidebar row menu), exited agent tabs say so | Shipped |
| Idle suspend: an agent waiting longer than `agent.suspendAfterMinutes` (60) ends; its next start resumes it | Shipped |
| Resuming container agents | Not done |
| Clickable links: tmux clients start with `-T hyperlinks` (in a container only on tmux 3.2+, `tmuxClientArgv()`) | Shipped |

## Why

Sessions outlive the tabs and worktrees that started them: quitting the app keeps them (by design),
removing a worktree does not end them, and a detached agent can keep using a core. Nothing listed them
with their owner, so they piled up (21 on the author's Mac, 9 for removed worktrees, one at 96% CPU).

## What is listed

Only names kunj gives: `kunj-…` (agents) and `kunjsh-…` (shells) on the host; `agent`, `agent-<id>` and
`sh-<id>` in a container. The user's own tmux sessions are never listed or ended.

One shell call, `SESSIONS_SCRIPT` (src/lib/sessions.ts), reads `tmux list-sessions` (name, created, last
activity, `@kunj_worktree`), `list-panes -a` (pid, command, directory), `list-clients` (tty, pid) and
`ps -axo pid=,ppid=,pcpu=,rss=,comm=`. Fields are separated by a literal tab (tmux formats do not
expand `\t`). The same script runs on the host and, as the sandbox user, in each running container
(`ContainerCommand.sessionsExec`, 4 at a time, 5 s per exec, 15 s for all of Docker).

* **Owner.** A host session belongs to a worktree when its `@kunj_worktree` tag is that worktree's path
  (`agentArgv(…, { worktree })`, set by `kunj agent` and `kunj worktree shell`), so it follows the
  worktree to another branch. An untagged (older) session is matched by the names
  `agentSessionName`/`shellSessionName` give each worktree's current branch (`git worktree list` once
  per repository in `repos.json`). Unmatched: the repository by its readable name prefix (longest wins).
  A container session belongs to its container (and the branch it was created for).
* **Usage.** CPU% and RSS added up over every process under each pane (each once). macOS `pcpu` is a
  recent average; 100 is one core. Null when `ps` is missing (an image without procps).
* **Attached.** Each client's tty and pid, and `via`: the nearest ancestor of the client that is not tmux,
  a shell, `login`, `env`, `node` or `kunj`, named by its `.app` bundle or command basename
  (`Kunj Workspace`, `Terminal`, `iTerm2`, `Code`).
* **Orphan.** Never while a terminal is attached. `worktree-gone`: a host session known to have lost its
  worktree: its tagged directory is missing, or (untagged) no worktree of its repository has its name
  and that repository's worktrees were listed. A tagged directory that exists is never gone, whatever
  spelling git uses (realpath compared), and a repository whose `git worktree list` failed makes none of
  its sessions orphans. `idle`: no activity for `--idle-hours` (default 24). Container sessions are
  never `worktree-gone`.

## Following a checkout

An agent that runs `git checkout`/`git switch` in its worktree changes the worktree's branch, but its
tmux session keeps the name it was started with (`kunj-<repo>-<old branch>-<h>[-a-<id>]`). Every
lookup that computed the name from the current branch then missed it: the listing reported no agent,
a reattach (`kunj agent <new branch> --session <id>`) started a second one, and closing the
environment left it running.

Host sessions carry `@kunj_worktree`, so lookups match on it: `readTaggedTmuxSessions()` lists names
with their tag in the same one tmux call, and `worktreeAgentSessions()` / `worktreeShellSessions()`
take a tagged session by its tag (whatever branch it was named after; one tagged with another
worktree is never taken, even when its name matches) and an untagged one by name as before. The id is
read from the name (`-a-<id>`, `-sh-<id>` after the 6-hex hash, the id form first). `pickSession()`
prefers the current branch's name, then any of the worktree's sessions with that id. Used by
`worktree list` (`agent.session`, `agent.sessions`), `kunj agent start|status|stop` and
`kunj worktree shell [--kill]`; `--kill` still ends the current names as before and the tagged ones on
top. Container sessions are unaffected: a container is named after its branch label, not its checkout.

A worktree's **identity is its path**, everywhere; the branch only makes names readable:

* A name the current branch gives can belong to another worktree that had the branch before. Then
  `freeSessionName()` picks a name of this worktree's own (`worktreeSessionKey()`), instead of attaching to,
  and re-tagging, the other one's agent. `worktree shell --kill` ends only the worktree's own shells.
* A detached worktree (a rebase, a tag) keeps its agents: `WorktreeInfo.agent` is set for it, and
  `kunj agent` works there under kunj's `detached@<sha>` label (`worktreeLabel()`).
* Saved conversations are matched by the `cwd` in the resume file (`savedAgents(…, scope)`), so a resume
  finds a conversation had on an earlier branch, and never takes another worktree's.
* The workspace app's id for a worktree is `repo|worktree|<path>` (`worktreeId()`), its layout key
  `worktree:<path>`, and it names worktrees to kunj by path (`Environment.target`). Row, tabs, layout and
  selection stay through a checkout or a rebase. Layout entries of earlier builds (`worktree:<branch>`)
  are taken over once (`LayoutStore.adopt`); saved ids by branch still resolve (`findEnvironment()`).

## Quitting and resuming

Quitting the workspace app with shell or agent tabs open (`sessionTabs()`: terminal tabs with a tmux
session id) asks **Leave Running** (the default), **Close All Sessions** or **Cancel**
(`QuitSessionsChoice` in TerminalSpec.swift). The alert counts down and answers Leave Running after 20 s
(a timer in the modal run loop mode calls `stopModal`). Close All runs each tab's
`sessionKillArguments` (10 s each, in parallel) before `kunj events` is stopped. The layout is flushed
either way, so the tabs come back on the next launch. `--demo` never asks.

Suspending: Suspend Session (the sidebar row menu, or Environment > Suspend Session ⌘⇧U, whose title
turns into Resume Session) ends the environment's shell and agent tabs' processes and tmux sessions
(`sessionKillArguments`) and puts a suspended tab in each one's place (`TabRegistry.replace(start:
false)`: no process, a note, the spec kept so its session and agent are saved); editors stay.
`BranchLayout.suspended` is written while any tab is suspended. Resume Session builds each suspended
tab's spec again with `resume: true` and starts it in its place, so Claude agents continue their
conversation and shells start fresh in the same session id. Close All Sessions on quit marks every
environment it ends as suspended (`LayoutKeeper.markSuspended`) before the layout is flushed, so
nothing starts on the next launch: the sidebar reads "Suspended" (`layoutSuspended()`, also true when
a saved agent tab's agent no longer runs, as after a restart) and each session is resumed from its
row. `restorePlan()` returns the indexes to restore suspended: every shell and agent tab of a
suspended entry, and any agent tab whose agent is not running (before this they were dropped). A
stopped container restores nothing until it runs; Resume Session says so. Picking a suspended or
exited tab's conversation in Resume Agent… starts it in that tab.

Resuming: the Claude hooks (`claudeHookSettings()`) include `SessionStart`, which copies its input
(JSON with `session_id`) to `$KUNJ_AGENT_RESUME`. `kunj agent` sets that to
`~/.kunj/<repo>/agent-resume/<tmux session>.json` (host only; unset in containers, where the hook does
nothing). The file is never removed, and `/clear` rewrites it with the new conversation's id.
`kunj agent start --resume` reads it (`readAgentResume()`, the id must be `[A-Za-z0-9_-]{1,64}`) only
when the tmux session is not running, and then runs `claude --resume <id>` (`withAgentResume()`; any
other agent command is left alone). The app passes `--resume` for every agent tab it restores from
the layout (never for a new tab, whose session id is new), so a session that still runs is
reattached as before.

Closed tabs and exited agents: `kunj agent saved [branch] [--session <id>] --json` (`AgentSavedJson`,
`savedAgents()`) lists the branch's saved conversations (`<base>.json` and `<base>-a-<id>.json` in
`agent-resume/`) whose tmux session is not running (all of them when tmux could not be asked), newest
first by file mtime, each with its first prompt as `title` (`conversationTitle()`: the first 256 KB of the
`transcript_path` the hook saved, the first user line that is not meta and does not start with `<`, cut to
100 characters). `kunj agent forget [branch] (--session <id> | --all)` removes saved files
(`AgentForgetJson`); it never removes a running session's (`--session` of a running one is refused, `--all`
skips them and refuses with `tmux-failed`/`tmux-missing` when tmux cannot be asked). In the app, Environment > Resume Agent… (⌘⇧R, worktrees only) and the sidebar row
menu run `agent saved` and pop up a menu at the top of the terminal column (25 newest, then Forget These);
picking one opens an agent tab with `--session <id> --resume`. A tab of that session that is still open is
selected when it runs, and replaced when its process exited (`TabRegistry.dropExited()`, which does not run
the tab's `agent stop`: that would race the new start). An exited agent tab prints the shortcut after
its exit code (`canResumeAgent()`: a worktree agent of the default command).

Idle suspend (`agent.suspendAfterMinutes`, default 60, 0 off; *added 2026-11-27*): `kunj agent` gives a
claude with hooks `KUNJ_AGENT_SUSPEND_AFTER` (seconds, `new-session -e`). The Stop and Notification hooks
(the agent now waits for input) also run `IDLE_SUSPEND_HOOK`: inside tmux (`$TMUX_PANE`) it writes a token
to `<state file>.wait` and leaves a sleeper (`sleep`, stdio closed, so Claude Code does not wait for it).
When it wakes and the state is still `waiting` with the same token (no prompt or tool call since, no newer
waiting spell), it creates `<state file>.suspended` (`agentSuspendedFile()`), removes the state file and
ends the session (`tmux kill-session -t $TMUX_PANE`). Nothing polls: no app or `kunj events` needs to run.
The next `kunj agent start` of that session resumes as with `--resume` and removes the mark, unless it is
given a new conversation (`--prompt-file`, `--teleport`); `agent saved` marks such conversations
`suspended`, and `agent forget` removes the mark. The app's tab shows the exit and its Resume Agent hint;
a tab restored later resumes anyway. Containers get no variable, so nothing is suspended there.

Session > Close All Sessions… runs Close Session (`finishClosingSession`) for every environment that
has tabs, after one confirmation; an unsaved editor stops it.

## Ending sessions

`kill` refuses any other name (`not a kunj session name`). Host: `tmux kill-session -t =<name>`.
Container: `--container <name>` must be a running branch container; the kill is exec'd there as the
sandbox user. `--orphans` adds every host session flagged orphaned at that moment. `--if-detached` (implied by
`--orphans`) asks tmux for the session's attached count again right before each kill and leaves it
running (`a terminal is attached; left running`) when one attached since the listing; in a container
that check and the kill are one exec (`KILL_IF_DETACHED_SCRIPT`). With `--json` the
reply lists `killed` and `failed` and the exit code is 0 (as `worktree shell --kill`); without it a
failure exits 1.

## Workspace app

Window > Sessions (⌘⇧S), `SessionsWindow` (workspace-app/Sources/KunjWorkspace/Sessions/), model and
argument builders in `KunjWorkspaceCore/Sessions/Sessions.swift`. A table: kind, worktree or container,
command, attached (tooltip: tty and pid), CPU (amber at 50%+), memory, last activity, status, tmux name;
sortable by CPU, memory, activity, place and status. Filter: All, Orphans, Detached. The Containers box
(remembered) adds `--containers`. Refreshed every 5 s while visible. A session whose id is one of the
open tabs' session ids shows "Tab open" and is not ended by End Orphans. End Selected, End Orphans and
the row menu's End Session confirm first (saying how many are attached or open in a tab), then run one
`kill` for the host sessions and one per container; End Orphans passes `--if-detached`, since the
listing is up to 5 s old and the sheet may stay open longer. The row menu also copies the session name and an
attach command (`tmux attach -t …`, or `docker exec -it <container> tmux attach -t …`).

The sidebar rows show the CPU and memory of their worktree's host sessions, summed
(`sessionUsageByWorktree()`, matched on the standardized worktree path), right of the status line as
`65% 425M` (`formatUsageShort()`, amber at 50%+), only while the mouse is over the sidebar and only
when the kind icon, folder and status verb still fit whole. The icon is a branch (worktree) or a box
(container); the worktree's folder follows it only when it does not have the branch's letters and
digits (`sidebarFolder()`; `feature-x` for `feature/x`, any case). The app runs `kunj sessions list --json` without
`--containers` when the mouse enters the sidebar and every 5 s while it stays there, so container rows show none (that would be
an exec per container); after three failures in a row (a kunj without `sessions`, a hung tmux) the rows
show none and it retries once a minute.

## Code map

| File | What |
| --- | --- |
| src/lib/sessions.ts | `SESSIONS_SCRIPT`, parsing, process-tree usage, `clientVia`, owners, orphan rules |
| src/commands/sessions.ts | `kunj sessions list|kill`; on the fast path |
| src/commands/container.ts | `sessionsExec`, `killContainerSession` |
| src/lib/agent-session.ts | `SESSION_WORKTREE_OPTION`, the tag in `agentArgv` |
| src/lib/json-types.ts | `SessionsJson`, `TmuxSessionJson`, `SessionAttachJson`, `SessionsKillJson` |
| workspace-app/…/Sessions/SessionsWindow.swift | the window |
| workspace-app/…/KunjWorkspaceCore/Sessions/Sessions.swift | decoding, kill arguments, display text |

## Links

tmux drops OSC 8 hyperlinks unless the attaching client has the `hyperlinks` terminal feature, and
the defaults for `xterm-256color` (the workspace app's terminal) do not include it. So a markdown
link in Claude Code's reply (drawn by a renderer such as prismantis) showed as plain text. Every
tmux client kunj starts on the host passes `-T hyperlinks` (tmux 3.2+, which the host already needs
for `new-session -e`). In a container the image's tmux may be older, so `tmuxClientArgv()` runs tmux
through a short `sh` script that adds the flag only when `tmux -V` is 3.2 or newer.
