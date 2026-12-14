# Antigravity as a first-class agent

*Designed and phases 1–4 built 2026-12-14; containers and permission prompts are not built.* Everything `kunj agent` does for Claude Code should work for the
Antigravity CLI (`agy`) too: waiting state, resume, plan and Overview, first prompt, handoff, skills,
idle suspend, containers. Before this, `--agent antigravity` only ran `agy` in a tmux session.

**The design in one line:** put everything kunj knows about one agent CLI behind an `AgentAdapter`, and
give `agy` a kunj plugin, loaded per session with `--add-dir`, whose hooks write the state, resume and
plan files kunj already reads.

## Status

| Part | State |
| --- | --- |
| Phase 1: adapter, Claude moved behind it with no change in behaviour | Done |
| Phase 2: agy plugin, waiting state, resume, first prompt, idle suspend | Done |
| Phase 3: plan, Overview, skills (kunj's and the user's Claude ones), handoff | Done; `/handoff` run from inside agy was not tried end to end |
| Phase 4: workspace app, default agent | Done; the app was built and its core tested, its menus not clicked through |
| Phase 5: containers | To do |
| Phase 6: waiting on a permission prompt | To do |

## Where it stood

`isClaudeCommand()` and `basename === 'claude'` checks in `agent-session.ts`, `commands/agent.ts` and
`commands/container.ts` switch each feature off for anything else.

| Feature | Claude Code | agy today | What agy offers |
| --- | --- | --- | --- |
| tmux session, several per worktree | yes | yes | — |
| Running / waiting | hooks in `--settings` | always running | `PreInvocation`, `Stop` with `fullyIdle` |
| Waiting on a permission prompt | `Notification` hook | no | **no event** (phase 6) |
| Resume, `saved`, idle suspend | `--resume <id>` | no | `--conversation <id>`; the id is in every hook |
| First prompt (`--prompt-file`) | positional argument | refused | `-i "<prompt>"` |
| Instructions | `--append-system-prompt` | no | `SessionStart` hook returns `injectSteps` |
| Line with each prompt (nudge) | `UserPromptSubmit` | no | `PreInvocation` returns `injectSteps` (to check) |
| `set_plan` | plugin MCP server | no | plugin `mcp_config.json` |
| Built-in task list, plan title | task tools, `ExitPlanMode` | no | none: `set_plan` is the only source |
| Subagents in the Overview | `SubagentStart/Stop` | no | a conversation whose `rootConversationId` is another one |
| Skills | `--plugin-dir` | no | the same `SKILL.md` format in a plugin |
| Containers | yes | refused | needs the binary, a login and firewall hosts |
| Teleport | `--teleport` | refused | nothing equivalent; stays Claude only |

## What was checked

Probed on this Mac on 2026-12-14 with a recording plugin in a scratch workspace. The first run was agy
1.4.7; agy then updated itself, and everything else ran on **1.5.30**.

- `agy --add-dir <dir>` loads `<dir>/.agents/plugins/<name>/` (hooks and MCP server) for that session
  only, in print mode and in the TUI, where the hooks were loaded while the trust question was still open.
- Hooks and the plugin's MCP server inherit the session's environment, so `KUNJ_AGENT_*` reaches them.
  kunj's existing `kunj agent mcp` recorded plans from agy with no change to it.
- A `PreToolUse` hook must print a decision. On 1.4.7 `{}` **denied the tool call**; 1.5.30 allows it.
  `{"decision":"allow"}` keeps agy's own permission check; `auto_approve` skips it.
- MCP tools ask for permission by default. `auto_approve` for `set_plan` alone worked.
- `SessionStart` `injectSteps` reached the model. `SessionStart` did **not** fire on `--conversation <id>`.
- A subagent has its own `conversationId`, fires its own `SessionStart` and `Stop`, and has the main
  conversation as `rootConversationId`. It also called `set_plan`, which would replace the main plan.
- The main agent fires `Stop` with `fullyIdle: false` while a subagent still works, then `true` at the end.
- Every payload carries `lastUserInput` (the user's prompt) and `transcriptPath` (JSONL).
- Permission prompts: `PreToolUse` fires before the check and nothing fires while it is open.
- With `-i`, agy ran the prompt, including a shell command, before the folder-trust question was
  answered. The workspace's own hooks were not loaded in that run.

Found while building (1.5.30, same day):

- **agy sorts its workspace folders by path and works in the first.** A plugin in `~/.kunj` sorts before
  most worktrees, so the agent's commands would run in the plugin's folder. See decision 2.
- Under the workspace's own `.git`, agy asks before it reads a file, and no hook decision
  (`auto_approve`, `permissionOverrides`) changes that.
- `--add-dir` needs an absolute path. A link to a skill is not followed, and a `skills.json` in an added
  folder may not point outside it, so shared skills are copies. Claude's extra frontmatter is accepted.
- `invocationNum` goes back to 0 for each prompt; a hook's background child survives; a plugin's hooks run
  in the plugin's folder.
- `Stop` also has `fullyIdle: false` while only a **background command** runs, when it is the user's turn.
- agy has its own step list, the undocumented tool `update_steps` (`{ steps: [{ title, status }] }`), and
  often uses it instead of `set_plan`.
- Hook input has its keys sorted, so `toolCall` is `args`, `id`, `name`: `hook.sh` relies on `name` being last.
- Interrupting a turn with Esc fires no hook.
- In its terminal sandbox `kunj` cannot reach `~/.kunj` or tmux; agy then runs it outside the sandbox.

Not checked: hook behaviour after `/clear`, `/resume` and `/fork`; eager MCP tools; anything in a container.

## Decisions

1. **Adapters, not more `if antigravity`.** One module per agent in `src/lib/agents/`. The rest of kunj
   asks the adapter and never tests a command name.
2. **The plugin is loaded per session with `--add-dir`**, the counterpart of `--plugin-dir`. Nothing is
   written to `~/.gemini` or the repository, and `agy` started outside kunj is untouched.
   - *Rejected: `~/.gemini/config/plugins/kunj`.* Changes the user's global setup and runs in every agy.
   - *Rejected: `<worktree>/.agents/`.* Dirties the repository and can collide with the team's own files.
   - The cost: the directory joins the agent's workspace, so the agent can see and edit it. kunj therefore
     writes one per session holding only the plugin, never pointing at the installed package.
   - It must sort after the worktree (above). `agyPluginRoot()`: `<git dir>/kunj/zz-agents/<session>` for the
     worktrees kunj makes; the user's temporary directory (0700, owner checked) for a main checkout, whose
     `.git` agy protects, and for worktrees elsewhere; with neither, agy runs without the integration and
     kunj says so. Folders of ended sessions go after 7 days;
     one whose `kunj.pid` still runs (an agent without tmux) stays.
3. **Same files, same readers.** agy's hooks write the existing state, resume and plan files, so
   `worktree list`, `events`, `saved`, `plan` and `overview` need no second code path.
4. **agy 1.5.22 or newer** for the integration, the first with `rootConversationId`. An older one runs as it
   does today, with a one-line hint to run `agy update`. agy updates itself, so few users will see it.
5. **Hooks always print an explicit answer and exit 0**: `{"decision":"allow"}` for `PreToolUse`, `{}`
   otherwise, also when kunj's part fails.
6. **The user's prompts and tool arguments are not recorded.** kunj picks fields out of the payload; it does
   not append the payload, as the Claude hooks can for their few plan events. Step titles and a subagent's
   role are the exceptions: they are what the Overview shows.
7. **The user's Claude skills are shared** (`agent.shareSkills`, default on): `~/.claude/skills`, then the
   worktree's `.claude/skills`, copied into the session's plugin. A name agy already has wins, a repository's
   link that leaves the worktree is not followed, and a skill over 5 MB or 500 files is skipped.

## The adapter

`src/lib/agents/`: `types.ts` (the interface), `claude.ts`, `antigravity.ts`, `common.ts`, `index.ts`
(`adapterFor(command)`, `adapterOf(kind)`). An adapter has `matches()`, `can.teleport`, `planEnv`,
`prepare()` (agy: check the version, write the plugin), `build()` (the whole command line) and
`conversationTitle()`. `adapterFor()` returns `null` for any other command, which runs with no integration.
The errors `prompt-needs-claude` and `teleport-needs-claude` keep their codes.

`reducePlan()` was not split as first designed: agy's hooks write lines in the shapes it already reads
(`SessionStart`, `SubagentStart`, `SubagentTool`, `SubagentStop`, `TodoWrite`) with `"agent":"antigravity"` in
`kunj`, so there is one reducer. A line without it is Claude's.

**The session remembers its agent.** A tmux option `@kunj_agent` next to `@kunj_worktree`, and `agent` in
the resume file. Resuming then starts the CLI the conversation belongs to even when `--agent` is not given.

## The agy plugin

Written by `antigravity-plugin.ts` at each new start:

```
<plugin root>/<session>/.agents/plugins/
  kunj/           plugin.json, hooks.json, hook.sh, mcp_config.json (this kunj, absolute), skills/
  claude-skills/  the user's and the repository's Claude skills
```

`hook.sh` does nothing without `KUNJ_AGENT_STATE`. Frequent events stay in `sh`; those that need JSON
parsed go to `kunj agent hook <event>` (`antigravity-hook.ts`).

| Event | Does | Prints |
| --- | --- | --- |
| `SessionStart` | main conversation: save the resume id, record `start`; another: record `subagent-start` | `injectSteps` with `TASK_LIST_PROMPT` (main only) |
| `PreInvocation` | state `running`; on `invocationNum` 0 of the main conversation also save the resume id | `injectSteps` with the nudge on `invocationNum` 0 |
| `PreToolUse` `*` | state `running`; from a subagent, record the tool name only | `allow` |
| `PreToolUse` `ask_question` | state `waiting` | `allow` |
| `PreToolUse` `call_mcp_tool` | parse the call: kunj's `set_plan` from the main conversation, or anything else | `auto_approve`; `deny` from a subagent; `allow` for anything else |
| `PreToolUse` `invoke_subagent` | keep its role as the next subagent's label | `allow` |
| `PostToolUse` | state `running` | `{}` |
| `PreToolUse` `update_steps` | record the steps as a `TodoWrite` list (a subagent's as its own) | `allow` |
| `Stop` | main: state `waiting` unless a subagent still works (a marker file each); the idle sleeper only when `fullyIdle`; a subagent's: record its end | `{}` |

- The resume id is also saved on `PreInvocation` because `SessionStart` does not fire on a resume.
- `set_plan` is approved after parsing the JSON in node and comparing server and tool exactly. A text match
  in `sh` could be fooled by another MCP call that carries `"ToolName":"set_plan"` in its arguments.
- Several hooks can match one tool and which wins is not documented, so one hook decides everything.
- There is no `SessionEnd`. The session counts as ended when its tmux session is gone, as now.

The command kunj builds (`<id>` only on a resume, `-i` only with a prompt file):

```bash
agy --add-dir <plugin root>/<session> --conversation <id> -i "$(cat <prompt file>)"
```

## Waiting on a permission prompt

This is the one real gap. `Stop` covers "finished, your turn" and `ask_question` covers questions, but an
agent stopped at "Allow this command?" would show as running, and that is when the user is most needed.

An interrupted turn (Esc) has the same gap. Until phase 6 the docs say so. Phase 6: `hook.sh` notes the time of a `PreToolUse` and clears it on
`PostToolUse`. When one is open for more than 3 seconds, the existing 5-second agent poll reads that pane
once with `tmux capture-pane` and looks for agy's prompt. Unknown text means `running`, so a wording change
in agy loses the signal instead of inventing one. The text patterns live in the adapter with a recorded
fixture. If agy adds a notification hook, it replaces this.

## Settings, CLI and JSON

All additive.

- `agent.default`: `command` (the default, runs `agent.command`), `claude` or `antigravity`.
- `agent.shareSkills`: default true.
- `KUNJ_AGENT_KIND` in the session, so `/handoff` starts the same kind of agent unless the user names one.
- `container.antigravityCommand`: default `agy --dangerously-skip-permissions`, as Claude's is in a container.
- `agent.hooks`, `agent.plan`, `agent.taskList` and `agent.suspendAfterMinutes` apply to both; their
  descriptions stop saying "Claude".
- `kunj agent --agent antigravity` accepts `--resume` and `--prompt-file`; `kunj ct agent` gets `--agent`.
- `agent?: AgentKind` on `AgentSessionJson`, `AgentStartJson`, `AgentSavedJson` items, plan and overview items,
  and the `agent` event. Absent means unknown or an older kunj.
- Skills: one source, `claude-plugin/skills`. `handoff` gains "to which agent": the one the user names, else
  the one it runs in. `teleport` is not shipped to agy.

## Workspace app

- Agent tabs show which agent runs; `canResumeAgent()` stops excluding tabs with an `agent`.
- Resume Agent… lists both kinds, named. The Overview marks the agent; its text still comes from kunj.
- New Agent follows `agent.default`; Antigravity Agent (⌘⌥A) stays and becomes available in containers.

## Containers

- **Binary.** agy is 278 MB, so it is not added to the sandbox image everyone builds. A built-in preset,
  `"tools": { "antigravity": "latest" }`, installs it into the blueprint snapshot. Without it,
  `ct agent --agent antigravity` fails with that instruction.
- **Login.** agy keeps its account in the system keyring, which a container does not have, and documents no
  token to carry over. What it does document: `GEMINI_API_KEY` together with `"modelProvider": "gemini"` in its
  settings, which kunj writes in the container. This bills the API key, **not the user's Antigravity plan**.
  The key travels as a secret like the Claude token. The alternative is `agy login --no-browser` by hand in
  each container, if a container can store the result.
- **Firewall.** The adapter's `auth.hosts` join the allow list only when the preset is used. The exact hosts
  have to be recorded first.
- **Config.** The safe part of `~/.gemini/config` (skills, plugins, MCP servers without secrets), by the rules
  of [claude-config.md](claude-config.md).
- The state, plan and status scripts already read per-session files and need no change.

## Order of work

Each phase ships on its own.

1. **Adapter.** Pure refactor; the existing tests pass unchanged, with a snapshot test of the full Claude command.
2. **State, resume, prompt, suspend.** The most useful step: an agy tab that says when it is your turn and survives a restart.
3. **Plan and Overview, skills, handoff.**
4. **Workspace app and `agent.default`.**
5. **Containers.** Starts with a spike on login and hosts; it stops there if the login does not hold up.
6. **Permission prompt detection.** Independent; can move up after phase 2.

**Tests:** `planEvents()` from a recorded 1.5.30 session with a subagent (prompts removed); `hook.sh` run under
`dash` and `bash` with each payload, checking its JSON, exit 0 with an unwritable directory, and that no prompt
text reaches the record; `set_plan` approval against look-alike calls; the built command for both agents. An
opt-in test against a real `agy`, since it updates itself and its hooks have already changed once.

## Risks

- **agy changes often and updates itself.** The adapter holds every assumption, failures fall back to
  "running, no plan", and hooks never block a tool call.
- **`--add-dir` loading plugins is observed, not documented.** If it goes away, the fallback is the global
  plugin, opt-in through `kunj install`, with the same inert hooks.
- **`-i` runs before the trust question.** A handoff to agy starts working in a new worktree without the user
  confirming it. The worktree is the user's own repository, but the docs should say it.

Sources: [hooks](https://antigravity.google/docs/hooks/), [plugins](https://antigravity.google/docs/plugins/),
[MCP](https://antigravity.google/docs/mcp/), [install and login](https://antigravity.google/docs/install/),
[CLI reference](https://antigravity.google/docs/cli/reference/).
