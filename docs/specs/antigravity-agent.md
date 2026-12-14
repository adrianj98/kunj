# Antigravity as a first-class agent

*Designed 2026-12-14, not built.* Everything `kunj agent` does for Claude Code should work for the
Antigravity CLI (`agy`) too: waiting state, resume, plan and Overview, first prompt, handoff, skills,
idle suspend, containers. Today `--agent antigravity` only runs `agy` in a tmux session.

**The design in one line:** put everything kunj knows about one agent CLI behind an `AgentAdapter`, and
give `agy` a kunj plugin, loaded per session with `--add-dir`, whose hooks write the state, resume and
plan files kunj already reads.

## Status

| Part | State |
| --- | --- |
| Phase 1: adapter, Claude moved behind it with no change in behaviour | To do |
| Phase 2: agy plugin, waiting state, resume, first prompt, idle suspend | To do |
| Phase 3: plan, Overview, skills, handoff | To do |
| Phase 4: workspace app, default agent | To do |
| Phase 5: containers | To do |
| Phase 6: waiting on a permission prompt | To do |

## Where it stands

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

Not checked, so the first task of the phase that needs it: `invocationNum` going back to 0 for each
prompt in the TUI; a hook's background child (the suspend sleeper) surviving the hook; hook behaviour after
`/clear`, `/resume` and `/fork`; eager MCP tools; anything in a container.

## Decisions

1. **Adapters, not more `if antigravity`.** One module per agent in `src/lib/agents/`. The rest of kunj
   asks the adapter and never tests a command name.
2. **The plugin is loaded per session with `--add-dir`**, the counterpart of `--plugin-dir`. Nothing is
   written to `~/.gemini` or the repository, and `agy` started outside kunj is untouched.
   - *Rejected: `~/.gemini/config/plugins/kunj`.* Changes the user's global setup and runs in every agy.
   - *Rejected: `<worktree>/.agents/`.* Dirties the repository and can collide with the team's own files.
   - The cost: the directory joins the agent's workspace, so the agent can see and edit it. kunj therefore
     points at a copy holding only the plugin, `~/.kunj/agents/antigravity/`, rewritten at every start, never at
     the installed package.
3. **Same files, same readers.** agy's hooks write the existing state, resume and plan files, so
   `worktree list`, `events`, `saved`, `plan` and `overview` need no second code path.
4. **agy 1.5.22 or newer** for the integration, the first with `rootConversationId`. An older one runs as it
   does today, with a one-line hint to run `agy update`. agy updates itself, so few users will see it.
5. **Hooks always print an explicit answer and exit 0**: `{"decision":"allow"}` for `PreToolUse`, `{}`
   otherwise, also when kunj's part fails.
6. **The user's prompts and tool arguments are not recorded.** kunj picks fields out of the payload; it does
   not append the payload, as the Claude hooks can for their few plan events.

## The adapter

```ts
// src/lib/agents/types.ts; no heavy imports (fast path)
export type AgentKind = 'claude' | 'antigravity';

export interface AgentLaunch {
  command: string;             // the configured command, flags kept
  resumeId: string | null;
  promptFile: string | null;
  hooks: boolean;              // agent.hooks
  plan: boolean;               // agent.plan
  taskList: boolean;           // agent.taskList
  pluginDir: string | null;
  where: 'host' | 'container';
}

export interface AgentAdapter {
  kind: AgentKind;
  title: string;                                           // "Claude", "Antigravity"
  matches(command: string): boolean;                       // basename claude / agy
  command(config: AgentConfig, where: AgentLaunch['where']): string;
  can: { state: boolean; resume: boolean; prompt: boolean; plan: boolean; skills: boolean; teleport: boolean };
  build(launch: AgentLaunch): { command: string; env: Record<string, string> };
  planEvents(line: unknown): PlanEvent[];                  // a recorded line → the reducer's events
  conversationTitle(transcript: string): string | null;    // the first prompt, for `saved`
  auth: { env: string[]; hosts: string[]; hint: string };  // containers
}
```

`adapterFor(command)` returns `null` for any other command, which runs as it does now with no
integration. `claude.ts` takes over `claudeHookSettings()`, the `withAgent*()` builders and
`conversationTitle()`. The errors `prompt-needs-claude` and `teleport-needs-claude` keep their codes and are
raised from `can`.

`reducePlan()` splits in two: `planEvents()` per agent turns recorded lines into a small neutral set
(`start`, `plan`, `subagent-start`, `subagent-tool`, `subagent-stop`, `branch`, `title`), and the reducer
folds those. A line without `kunj.agent` is Claude's, so existing records still read.

**The session remembers its agent.** A tmux option `@kunj_agent` next to `@kunj_worktree`, and `agent` in
the resume file. Resuming then starts the CLI the conversation belongs to even when `--agent` is not given.

## The agy plugin

```
antigravity-plugin/               in the npm package, copied to ~/.kunj/agents/antigravity/
  .agents/plugins/kunj/
    plugin.json
    hooks.json
    mcp_config.json               node <kunj> agent mcp   (absolute paths, written by kunj)
    hook.sh                       frequent events: sh only, no node
    skills/                       from claude-plugin/skills
```

Every hook does nothing without `KUNJ_AGENT_STATE`. Frequent events stay in `sh`; those that need JSON
parsed go to `kunj agent hook <event>` (fast path, like `agent nudge`).

| Event | Does | Prints |
| --- | --- | --- |
| `SessionStart` | main conversation: save the resume id, record `start`; another: record `subagent-start` | `injectSteps` with `TASK_LIST_PROMPT` (main only) |
| `PreInvocation` | state `running`; on `invocationNum` 0 of the main conversation also save the resume id | `injectSteps` with the nudge on `invocationNum` 0 |
| `PreToolUse` `*` | state `running`; from a subagent, record the tool name only | `allow` |
| `PreToolUse` `ask_question` | state `waiting` | `allow` |
| `PreToolUse` `call_mcp_tool` | parse the call: kunj's `set_plan` from the main conversation, or anything else | `auto_approve`; `deny` from a subagent; `allow` for anything else |
| `PreToolUse` `invoke_subagent` | keep its role as the next subagent's label | `allow` |
| `PostToolUse` | state `running` | `{}` |
| `Stop` | main and `fullyIdle`: state `waiting`, start the idle sleeper; a subagent's: record `subagent-stop` | `{}` |

- The resume id is also saved on `PreInvocation` because `SessionStart` does not fire on a resume.
- `set_plan` is approved after parsing the JSON in node and comparing server and tool exactly. A text match
  in `sh` could be fooled by another MCP call that carries `"ToolName":"set_plan"` in its arguments.
- Several hooks can match one tool. If agy's order of precedence between `allow` and `auto_approve` is not
  what we need, one hook decides everything.
- There is no `SessionEnd`. The session counts as ended when its tmux session is gone, as now.

The command kunj builds (`<id>` only on a resume, `-i` only with a prompt file):

```bash
agy --add-dir ~/.kunj/agents/antigravity --conversation <id> -i "$(cat <prompt file>)"
```

## Waiting on a permission prompt

This is the one real gap. `Stop` covers "finished, your turn" and `ask_question` covers questions, but an
agent stopped at "Allow this command?" would show as running, and that is when the user is most needed.

Until phase 6 the docs say so. Phase 6: `hook.sh` notes the time of a `PreToolUse` and clears it on
`PostToolUse`. When one is open for more than 3 seconds, the existing 5-second agent poll reads that pane
once with `tmux capture-pane` and looks for agy's prompt. Unknown text means `running`, so a wording change
in agy loses the signal instead of inventing one. The text patterns live in the adapter with a recorded
fixture. If agy adds a notification hook, it replaces this.

## Settings, CLI and JSON

All additive.

- `agent.default`: `claude` or `antigravity`; empty (the default) keeps running `agent.command`.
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
