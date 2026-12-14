// Agent settings - used by the `kunj agent` command

import { registerSettings } from '../lib/settings-registry';

export function registerAgentSettings(): void {
  registerSettings([
    {
      key: 'agent.command',
      description: 'Command `kunj agent` runs in a host tmux session for a worktree',
      type: 'string',
      defaultValue: 'claude',
      category: 'agent',
      examples: ['claude', 'claude --dangerously-skip-permissions'],
    },
    {
      key: 'agent.default',
      description: 'The agent `kunj agent` runs when none is named: claude, antigravity, or command (whatever agent.command is)',
      type: 'enum',
      options: ['command', 'claude', 'antigravity'],
      defaultValue: 'command',
      category: 'agent',
    },
    {
      key: 'agent.antigravityCommand',
      description: 'Command `kunj agent --agent antigravity` runs (the Antigravity CLI)',
      type: 'string',
      defaultValue: 'agy',
      category: 'agent',
      examples: ['agy', 'agy --dangerously-skip-permissions'],
    },
    {
      key: 'agent.shareSkills',
      description: 'Give Antigravity agents your Claude Code skills (~/.claude/skills and the worktree\'s .claude/skills), copied for each new session',
      type: 'boolean',
      defaultValue: true,
      category: 'agent',
    },
    {
      key: 'agent.tmux',
      description: 'Run agents in a tmux session (kunj agent, kunj ct agent) so they outlive the terminal and can be reattached; false runs them directly, like --no-tmux',
      type: 'boolean',
      defaultValue: true,
      category: 'agent',
    },
    {
      key: 'agent.tmuxStatus',
      description: "Show tmux's status line in agent sessions (off by default: the workspace app and the terminal show the session already)",
      type: 'boolean',
      defaultValue: false,
      category: 'agent',
    },
    {
      key: 'agent.plan',
      description: "Record where an agent is in its plan (its task list, subagents, branch changes) for `kunj agent plan` and the workspace app's Overview; turns Claude Code's task tools on for a Claude agent (CLAUDE_CODE_ENABLE_TODO_TOOLS). Needs agent.hooks",
      type: 'boolean',
      defaultValue: true,
      category: 'agent',
    },
    {
      key: 'agent.taskList',
      description: "Ask every Claude and Antigravity agent kunj starts to show its plan as steps, so the Overview and `kunj agent plan` have its steps. Needs agent.plan",
      type: 'boolean',
      defaultValue: true,
      category: 'agent',
    },
    {
      key: 'agent.suspendAfterMinutes',
      description: 'End a Claude or Antigravity agent\'s tmux session after it has waited this many minutes for input; its next `kunj agent start` (the workspace app reopening its tab) resumes the conversation. 0 turns it off. Needs agent.hooks',
      type: 'number',
      defaultValue: 60,
      category: 'agent',
    },
    {
      key: 'agent.hooks',
      description: 'Give the agent (Claude Code, Antigravity) hooks that report when it waits for input (agent.state in worktree list and ct list)',
      type: 'boolean',
      defaultValue: true,
      category: 'agent',
    },
  ]);
}
