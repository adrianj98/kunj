# Handoff: start an agent in a new worktree from a conversation

*Decided 2026-11-04.* `/handoff` is a Claude Code skill shipped with kunj. In the middle of a
conversation (research, a design, a bug hunt) the user says `/handoff can you start that in a new
worktree`; the skill writes a brief from the conversation, creates a worktree for it, starts a Claude
agent there with the brief as its first prompt, and the workspace app switches to the new agent's tab.

## Status

| Part | State |
| --- | --- |
| CLI: `kunj agent start --detach --prompt-file --open-in-app` | Shipped |
| CLI: `kunj events` agent event `open`, `id`, `worktree` | Shipped |
| Workspace app: open, select and focus the handed-off agent | Shipped |
| Skill: `claude-plugin/skills/handoff/SKILL.md`, `kunj install skill`, offered by `kunj setup` | Shipped |
| Every kunj agent loads the skills (`claude-plugin/` as a Claude Code plugin, `--plugin-dir`) | Shipped |
| Teleport: `kunj agent start --teleport <session>`, `/handoff --teleport <session>`, `/teleport <session>` skill | Shipped |
| Teleport ends on the web session's branch: the start waits for the outcome (`AgentStartJson.teleport`), drops the placeholder branch, keeps a failed teleport's pane open | Shipped |

## The skill

`claude-plugin/skills/handoff/SKILL.md` in the kunj package. When invoked it:

1. **Writes the brief** to a temporary file, without investigating first (no file reads, searches or
   commands on the task; that is the new agent's work). The brief is the task: the user's words after
   `/handoff`, or the work being discussed. One quick check decides the rest: when the conversation was
   not about this task (a fresh session, or another topic), the brief is the task alone and the skill
   goes straight on, with no review of the conversation. Only when it was about the task does the brief
   add what this conversation holds that the new agent needs and cannot get from the repository: a
   decision the user made, a finding that took work (with `file:line`), something the user said that
   binds the work, an open question.
2. **Picks the branch:** a name the user gave, else a short kebab-case name from the topic. The branch
   starts from kunj's default base (`resolveBaseRef()`); "from this branch" in the request starts it
   from the current branch (`--base <current>`).
3. **Runs**
   ```bash
   kunj worktree add -c <branch> --json
   kunj agent start <branch> --session <id> --detach --open-in-app --prompt-file <brief> --json
   ```
   `<id>` is `handoff` (or `handoff-2`, … when taken). A failed step is reported with kunj's message
   and nothing after it runs; the worktree is not removed.
4. **Reports** the branch, the worktree path, the session, and how to attach from a terminal
   (`kunj agent <branch> --session <id>`).

The skill needs no app: outside it the agent runs in tmux and the user attaches with that command.

## CLI

**`kunj agent start` options** (start only; the others refuse them):

| Option | Effect |
| --- | --- |
| `--detach` | Start the tmux session without attaching (`new-session -d`) and return; needs no terminal. A session already running is left as it is (`started: false`). Refused with `--no-tmux`, `agent.tmux: false` or no tmux (`tmux-missing`). |
| `--prompt-file <f>` | The agent's first prompt. Copied to `~/.kunj/<repo>/agent-prompts/<session>.md` (0600); the command becomes `claude … "$(cat '<copy>')"`. Only for a claude command (`prompt-needs-claude`); ignored with a warning when the session already runs. Up to 256 KB (`prompt-too-large`). |
| `--open-in-app` | Sets the tmux user option `@kunj_open` to `app` on the new session. |
| `--json` | With `--detach`: `AgentStartJson` `{ branch, worktree, session, id, started }`. |

**`kunj events`.** When the agent poll sees a new session, one more `tmux list-sessions` reads
`@kunj_worktree` and `@kunj_open` for it (only then, so a quiet poll stays one call). A new session's event gains `id` (its `--session` id or null), `worktree` (the
tagged path) and `open: 'app'` when the option is set. Fields are only added (`EventJson`).

## Teleport

*Added 2026-11-24.* A Claude Code web session (claude.ai/code) can be continued in a new worktree the
same way: `/handoff [claude] --teleport <session>` or the `teleport` skill (`/kunj:teleport <session>`,
or `/teleport` with the installed copy, unless Claude Code's own `/teleport` command takes the name).
No brief is written; the skill creates the worktree (`teleport-<last 8 of the id>` unless named) and runs
`kunj agent start <branch> --session handoff|teleport --detach --open-in-app --teleport <session>`.

`--teleport <session>` (src/commands/agent.ts) takes a session id or its claude.ai/code URL
(`checkTeleportId()`: the last path segment, letters, digits, `_` and `-`, not starting with `-`, else
`bad-teleport-id`), is claude only (`teleport-needs-claude`), refuses `--resume` and `--prompt-file`
(`bad-option`), and on a new session appends `--teleport <id>` to the command (`withAgentTeleport()`);
a running session is reattached without it. Claude checks out the web session's branch in the worktree,
which git refuses when that branch is checked out in another worktree: the skill tells the user to run
`kunj agent start <that branch> --teleport <session>` there instead.

*Added 2026-11-27: ending on the right branch.* The worktree is created on a placeholder branch
(`teleport-<id>`) because the web session's branch is only known to claude. Two teleports seen live
ended on the placeholder: `claude --teleport` printed `Session not found: <id>` and exited in about
2 s, the tmux session ended with it, and the workspace app's tab then started a plain claude there, so
the error was never seen. Now:

- The teleporting command runs under `TELEPORT_GUARD_SCRIPT` (`withTeleportGuard()`, POSIX sh): a
  failed claude leaves the pane open with `kunj: claude --teleport exited with <code>; this worktree
  stays on <placeholder>.`; a watcher (every 5 s, 30 minutes) deletes the placeholder branch once the
  worktree is on another branch, only when nothing is lost (its tip is on a remote branch or in the new
  HEAD).
- `start --detach --teleport` waits up to 20 s (`teleportOutcome()`) and adds `teleport` to
  `AgentStartJson`: `{ state: 'switched', branch }`, `{ state: 'failed', message }` (claude's last
  lines before the mark, or the session ended) or `{ state: 'pending', message }` (often Claude's
  folder-trust question in a new worktree). The skills report the branch or the error from it.

## Workspace app

On an `agent` event with `running: true` and `open: 'app'`:

1. Refresh the listing (as for any event) and find the environment whose worktree path is `worktree`.
2. If no tab already has that session, open an agent tab with `session: id` (it runs
   `kunj agent start <branch> --session <id>`, which attaches to the running session).
3. Select the environment and focus the tab, bringing the window forward.

Only the poll's new-session event triggers it, so a session that started while the app was closed is
not opened on the next launch; its worktree shows in the sidebar with a running agent. A worktree that
is not in the listing yet is retried on the next refresh for 30 s.

## Install

- The npm package's `files` gains `claude-plugin` (it was `skills` until 2026-11-23): a Claude Code
  plugin (`claude-plugin/.claude-plugin/plugin.json`, name `kunj`, skills in `claude-plugin/skills/`).
  `kunj agent` appends `--plugin-dir <package>/claude-plugin` to a claude command when the plugin is
  in the install (`withAgentPlugin()`, before the first prompt), so every agent kunj starts has the
  skills as `/kunj:<name>`, in step with the installed kunj, without `kunj install skill`. Container
  agents do not get it (the path is the host's).
- `kunj install skill` copies `skills/handoff/` to `~/.claude/skills/handoff/`, replacing an older copy
  kunj wrote (a `.kunj-version` file in it) and refusing to overwrite one it did not write without
  `--force`. It is not in `kunj install all`'s download list (no release asset).
- `kunj setup` offers it after the companion apps.

## Testing

- Jest: argv for `--detach` (`-d`, no attach) and `--open-in-app` (`set-option @kunj_open app`); the
  prompt copy and the quoted command; refusals (`--no-tmux`, not claude, too large); the events poll
  parsing `@kunj_open`; `install skill` copy, version marker, refusal.
- KunjWorkspaceCore: `EventStream` parses `open`, `id`, `worktree`; the "which environment, open or
  focus" decision as a pure function.
- Manual: `/handoff` from an agent tab in the app opens the new tab.
