// Claude Code: how kunj starts it and what its hooks, flags and transcript look like.

import * as fs from 'fs';
import * as path from 'path';
import { PLAN_ENV, PLAN_TOOL_MATCHER, PLAN_TRIM_HOOK, hookSafe, planHookCommand, setPlanGuardCommand, subagentToolHookCommand } from '../agent-plan';
import { SET_PLAN_TOOL_ID } from '../plan-mcp';
import { packagedPluginDir } from '../skills';
import { IDLE_SUSPEND_HOOK, TASK_LIST_PROMPT, commandName, kunjSelf, fileArgument, loginShell, type AgentHookState } from './common';
import type { AgentAdapter } from './types';

export function isClaudeCommand(command: string): boolean {
  return commandName(command) === 'claude';
}

// The first prompt of a Claude transcript (JSONL), for telling saved conversations apart. Reads at
// most the first 256 KB; skips command and tool-result lines. null when there is none.
export function conversationTitle(transcript: unknown, maxBytes = 256 * 1024): string | null {
  if (typeof transcript !== 'string' || !path.isAbsolute(transcript)) return null;
  let text: string;
  try {
    const fd = fs.openSync(transcript, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      text = buf.subarray(0, fs.readSync(fd, buf, 0, maxBytes, 0)).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"user"')) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'user' || entry.isMeta) continue;
    const content = entry.message?.content;
    const raw = typeof content === 'string' ? content
      : Array.isArray(content) ? content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')?.text : undefined;
    if (typeof raw !== 'string') continue;
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    if (!oneLine || oneLine.startsWith('<')) continue;
    return oneLine.length > 100 ? `${oneLine.slice(0, 99)}…` : oneLine;
  }
  return null;
}

// `command --resume <id>` when the command is claude; any other agent cannot resume
export function withAgentResume(command: string, id: string | null): string {
  if (!id) return command;
  return isClaudeCommand(command) ? `${command.trim()} --resume ${id}` : command;
}

// `command --teleport <id>` (a Claude Code web session continued here); claude only
export function withAgentTeleport(command: string, id: string | null): string {
  if (!id) return command;
  return `${command.trim()} --teleport ${id}`;
}

// The UserPromptSubmit hook that tells a host agent where its task list is (`kunj agent nudge`, this
// kunj), or undefined when a path holds a quote (the settings JSON is single-quoted, the command
// double-quotes the paths).
export function planNudgeHookCommand(self: string[] = kunjSelf()): string | undefined {
  if (self.some(p => /["'`$\\]/.test(p))) return undefined;
  return hookSafe(`[ -z "$KUNJ_AGENT_PLAN" ] || ${self.map(p => `"${p}"`).join(' ')} agent nudge`);
}

// The hooks as `claude --settings` takes them. No single quotes anywhere, so the JSON can be
// single-quoted for the shell tmux runs the command through.
// With `plan`, the hooks that record the agent's plan into KUNJ_AGENT_PLAN (agent-plan.ts) are added:
// a few events per step, never one per tool call. WorktreeCreate is left alone on purpose: a hook
// there replaces the creation instead of observing it.
// `nudge`: the command that prints planNudge() for the agent's record (a host agent that is asked to
// keep a task list), run with every prompt the user sends; its output is added to the prompt.
export function claudeHookSettings(plan = false, nudge?: string): string {
  const hook = (command: string, matcher?: string) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }];
  // every command through hookSafe(): a failed write must never block a tool call or the agent's stop
  const write = (state: AgentHookState) => hookSafe(`printf ${state} > "$KUNJ_AGENT_STATE"`);
  const record = planHookCommand();
  return JSON.stringify({
    hooks: {
      UserPromptSubmit: [...hook(write('running')), ...(nudge ? hook(nudge) : [])],
      PreToolUse: [...hook(write('running')), ...(plan ? [...hook(record, 'Agent|Task'), ...hook(subagentToolHookCommand()), ...hook(setPlanGuardCommand(), SET_PLAN_TOOL_ID)] : [])],
      Stop: [...hook(write('waiting')), ...hook(hookSafe(IDLE_SUSPEND_HOOK))],
      Notification: [...hook(write('waiting'), 'permission_prompt|idle_prompt|elicitation_dialog'), ...hook(hookSafe(IDLE_SUSPEND_HOOK), 'permission_prompt|idle_prompt|elicitation_dialog')],
      SessionEnd: hook(hookSafe('rm -f "$KUNJ_AGENT_STATE"')),
      // Unset in containers (no resume there yet), where it does nothing
      SessionStart: [...hook(hookSafe('[ -z "$KUNJ_AGENT_RESUME" ] || cat > "$KUNJ_AGENT_RESUME"')), ...(plan ? [...hook(PLAN_TRIM_HOOK), ...hook(record)] : [])],
      ...(plan ? {
        PostToolUse: hook(record, PLAN_TOOL_MATCHER),
        SubagentStart: hook(record),
        SubagentStop: hook(record),
        CwdChanged: hook(record),
      } : {}),
    },
    // set_plan (kunj's plugin, `kunj agent mcp`) never asks: it only writes the agent's own record
    ...(plan ? { permissions: { allow: [SET_PLAN_TOOL_ID] } } : {}),
  });
}

// The first prompt for a claude command: its one positional argument
export function withAgentPrompt(command: string, promptFile: string | null, shell = loginShell()): string {
  if (!promptFile) return command;
  return `${command.trim()} ${fileArgument(promptFile, shell)}`;
}

// `command` with the hooks appended when it is claude (the setting agent.hooks, default on)
export function withAgentHooks(command: string, _stateFile: string, enabled: boolean, plan = false, nudge?: string): string {
  if (!enabled || !isClaudeCommand(command)) return command;
  return `${command.trim()} --settings '${claudeHookSettings(plan, nudge).replace(/'/g, "'\\''")}'`;
}

/** Appends `--append-system-prompt` with TASK_LIST_PROMPT to a claude command. */
export function withAgentTaskList(command: string, on: boolean): string {
  if (!on || !isClaudeCommand(command)) return command;
  return `${command.trim()} --append-system-prompt '${TASK_LIST_PROMPT.replace(/'/g, "'\\''")}'`;
}

// `command` with kunj's Claude Code plugin (its skills, e.g. /kunj:handoff) when it is claude and the
// plugin is in this install. The path is single-quoted for the shell tmux runs the command through.
export function withAgentPlugin(command: string, pluginDir: string | null): string {
  if (!pluginDir || !isClaudeCommand(command)) return command;
  return `${command.trim()} --plugin-dir '${pluginDir.replace(/'/g, "'\\''")}'`;
}

export const claude: AgentAdapter = {
  kind: 'claude',
  title: 'Claude',
  matches: isClaudeCommand,
  can: { teleport: true },
  planEnv: PLAN_ENV,
  // kunj's plugin is the one in this install (claude-plugin/): its skills and the set_plan server
  async prepare() {
    const dir = packagedPluginDir();
    return { pluginDir: fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json')) ? dir : null, integrated: true };
  },
  build(l) {
    const conversation = withAgentTeleport(withAgentResume(l.command, l.resumeId), l.teleportId);
    const hooked = withAgentHooks(conversation, '', l.hooks, l.plan, l.taskList ? planNudgeHookCommand() : undefined);
    return withAgentPrompt(withAgentPlugin(withAgentTaskList(hooked, l.taskList), l.pluginDir), l.promptFile);
  },
  conversationTitle: transcript => conversationTitle(transcript),
};
