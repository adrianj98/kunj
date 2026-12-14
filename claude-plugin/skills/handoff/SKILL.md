---
name: handoff
description: Hand off the work being discussed to a new agent in a new kunj worktree - creates the worktree right away without investigating first, writes a brief that is the task plus only what this conversation holds that the new agent needs, starts an agent there (Claude or Antigravity) with the brief as its first prompt, and the Kunj Workspace app switches to it. With --teleport <session> it instead continues a Claude Code web session (claude --teleport) in a new worktree, with no brief. Use when the user says /handoff, "hand this off", "start that in a new worktree", asks for a new agent to pick up the research or plan just discussed, or gives /handoff a --teleport session id.
---

# Hand off to a new worktree

The user wants a fresh agent to take over some work in its own worktree. Hand it off right away:
write the brief from what you already have, create the worktree, start the agent. Do no work on the
task first: no reading files, no searching, no running commands to investigate, no planning. That is
the new agent's job, and it has the whole repository.

## Teleport: `/handoff [claude] --teleport <session>`

When the arguments contain `--teleport <session>` (a Claude Code web session id such as
`session_01GswEqFVAEhfqNDfU19ZpW8`, or its `https://claude.ai/code/session_…` URL), the user wants that
web session continued locally in its own worktree, not this conversation handed over. Then:

- Write **no brief**: the teleported session brings its own conversation. Skip step 1.
- A leading `claude` is the agent to run, which is the only one that can teleport. If the user names
  another agent (`antigravity`), say it cannot teleport and stop.
- Branch (step 2): the name the user gave, else `teleport-<the last 8 characters of the id, lowercased>`.
  Always from kunj's default base: `claude --teleport` checks out the web session's own branch in the
  worktree, so the branch you create is only a starting point.
- Step 3 with `--teleport <session>` in place of `--prompt-file <brief>`:
  ```bash
  kunj worktree add -c <branch> --json
  kunj agent start <branch> --session handoff --detach --open-in-app --teleport <session> --json
  ```
  An error code `bad-teleport-id` means the id is not one; show kunj's message and stop.
  The JSON's `teleport` says how it went (kunj watches for up to 20 s):
  - `switched`: claude checked out the web session's branch; report `teleport.branch` as the branch the
    worktree is on (kunj deletes the placeholder branch it was created on).
  - `failed`: claude could not teleport; show `teleport.message` (for example `Session not found: …`,
    a wrong id or a session of another account or repository). The agent's pane stays open with the
    error. Say the worktree stayed on the placeholder branch, and offer to remove it
    (`kunj worktree remove <branch>`); do not retry with the same id.
  - `pending`: show `teleport.message` (usually: answer Claude's folder-trust question in the agent's tab).
- Report as in step 4, without a brief path, with the branch from `teleport` as above. When the web
  session's branch is already checked out in another worktree, claude cannot check it out here; then
  run `kunj agent start <that branch> --teleport <session>` there instead (`kunj worktree list` shows it).

## 1. Write the brief

Write it to a new temporary file (`mktemp -t kunj-handoff`, or the scratchpad directory).

**Start with the task**: the user's words after `/handoff`, as they said them. Without any, one or
two sentences naming the work this conversation was converging on.

**Then one quick check, not a deliberation: has this conversation been about this task?**

- **No** (a fresh session, or the conversation was about something else): the brief is the task and
  nothing more. Write it and go straight to step 2. Do not review the conversation, weigh what might
  help or reword the task. This is the usual case.
- **Yes**: only then think about what to carry over. The new agent sees none of this conversation,
  but it can read the repository, its CLAUDE.md and its history, so add only what this conversation
  holds and the agent would go wrong or redo work without:
  - a decision the user made here, or an option they ruled out;
  - a finding that took work to reach: the cause that was found, with its `path:line` or the command
    that showed it (the fact only, not how you got there);
  - something the user said here that binds the work: a constraint, a name, a link, a deadline;
  - a question that is still open and is the user's to answer.

  Leave out everything else: what the repository is, how it is built, standing rules from CLAUDE.md,
  first steps, and anything you would have to look up to write.

Never put secrets, tokens or credentials in it. It must stay under 256 KB.

## 2. Pick the branch

- The name the user gave, else a short kebab-case name from the goal (`lsp-vite-build`).
- It starts from kunj's default base. Only when the user says to build on the current branch
  ("from this branch"), add `--base <current branch>`.
- Check the name is free: `git rev-parse --verify --quiet refs/heads/<branch>` must fail. If it is
  taken, add a suffix (`-2`).

## 3. Create the worktree and start the agent

Run from inside the repository:

```bash
kunj worktree add -c <branch> --json
kunj agent start <branch> --agent "${KUNJ_AGENT_KIND:-claude}" --session handoff --detach --open-in-app --prompt-file <brief> --json
```

- The new agent is of the kind you are (`$KUNJ_AGENT_KIND`). When the user names one ("hand this to
  antigravity", "let claude do it"), pass `--agent antigravity` or `--agent claude` instead.
- When your shell is sandboxed, both commands need to run outside the sandbox: they write to `~/.kunj`
  and talk to tmux.
- If `worktree add` fails, stop and report kunj's message; do not start an agent.
- If `agent start` says `started: false`, a `handoff` session already runs there: retry with
  `--session handoff-2` (then `-3`, …).
- If `agent start` fails, report it and leave the worktree in place, with the command to retry.

## 4. Report

Tell the user, briefly:

- the branch and the worktree path (`worktree` in the JSON),
- that the agent has started, and which one when it is not the kind you are, and that the Kunj Workspace app opens its tab (if the app is running),
- how to attach from a terminal:
  ```bash
  kunj agent <branch> --session <id>
  ```
- when the brief carries more than the task, its file path and one line on what you added.

Do not continue the handed-off work yourself in this session.
