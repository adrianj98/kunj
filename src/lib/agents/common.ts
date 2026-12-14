// What every agent adapter uses: shell words, this kunj as argv, the shared texts and hooks.
// Light imports only: on the fast path of `kunj agent` and `kunj worktree`.

import * as path from 'path';
import { kunjEntry } from '../self';

export type AgentHookState = 'running' | 'waiting';

/** A word for sh: single-quoted. */
export function shQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export function loginShell(): string {
  return process.env.SHELL || 'sh';
}

// This CLI as argv: node and its entry (src/lib/self.ts), for commands tmux runs
export function kunjSelf(): string[] {
  return [process.execPath, kunjEntry()];
}

/** The program a command line runs, without its directory: `/usr/local/bin/claude --x` → `claude`. */
export function commandName(command: string): string {
  return path.basename(command.trim().split(/\s+/)[0] ?? '');
}

/**
 * What every agent kunj starts is told, so its work shows as steps in `kunj agent plan` and the
 * workspace app's Overview (`agent.taskList`). No single quote: it goes in a shell word.
 */
export const TASK_LIST_PROMPT = 'This session runs under kunj, which shows the user your plan as a line of steps. When you start '
  + 'on something, even short work, call the set_plan tool (kunj) with a basic plan: two to six short steps, a few words '
  + 'each (one step is fine for a quick job or a question), and the index of the step you are on. Call it again when you '
  + 'move to the next step or the plan changes; each call replaces the whole plan. Do not call it when nothing changed.';

/**
 * Idle suspend: the Stop and Notification hooks (the agent waits for input) start a sleeper. When the
 * agent is still waiting `KUNJ_AGENT_SUSPEND_AFTER` seconds later, with no prompt or tool call since
 * (the `.wait` token is the waiting spell's), it marks the session suspended and ends its tmux session
 * (`$TMUX_PANE`'s). The next `kunj agent start` of that session resumes the conversation. Unset or 0,
 * or outside tmux, nothing happens. No single quote: it goes in the hooks JSON.
 */
export const IDLE_SUSPEND_HOOK = [
  '[ -n "$TMUX_PANE" ] && [ "${KUNJ_AGENT_SUSPEND_AFTER:-0}" -gt 0 ] || exit 0',
  't="$(date +%s)-$$"; printf %s "$t" > "$KUNJ_AGENT_STATE.wait" || exit 0',
  '(sleep "$KUNJ_AGENT_SUSPEND_AFTER"; [ "$(cat "$KUNJ_AGENT_STATE" 2>/dev/null)" = waiting ] && [ "$(cat "$KUNJ_AGENT_STATE.wait" 2>/dev/null)" = "$t" ]'
    + ' && : > "$KUNJ_AGENT_STATE.suspended" && rm -f "$KUNJ_AGENT_STATE" "$KUNJ_AGENT_STATE.wait" && tmux kill-session -t "$TMUX_PANE") </dev/null >/dev/null 2>&1 &',
].join('; ');

/**
 * A file's text as one argument, read by the shell tmux runs the command through (a path in $HOME may
 * hold any character but NUL). fish has no `$(...)` before 3.4 and splits `(...)` on newlines: `string
 * collect` keeps it one argument.
 */
export function fileArgument(file: string, shell = loginShell()): string {
  return path.basename(shell) === 'fish' ? `(cat ${shQuote(file)} | string collect)` : `"$(cat ${shQuote(file)})"`;
}
