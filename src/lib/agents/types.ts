// One adapter per agent CLI: everything kunj knows about starting it and reading what it leaves.
// Spec: docs/specs/antigravity-agent.md

import type { AgentKind } from '../json-types';
export type { AgentKind };

/** How one session is started; a field the agent has no counterpart for is ignored by its build(). */
export interface AgentLaunch {
  /** The configured command, flags kept */
  command: string;
  resumeId: string | null;
  /** A Claude Code web session (`--teleport`); only for an agent that `can.teleport` */
  teleportId: string | null;
  promptFile: string | null;
  /** agent.hooks */
  hooks: boolean;
  /** agent.plan, with the hooks on */
  plan: boolean;
  /** agent.taskList, with the plan on */
  taskList: boolean;
  /** What prepare() returned */
  pluginDir: string | null;
}

/** What prepare() may need to lay out kunj's plugin for one new session. */
export interface AgentPrepare extends Pick<AgentLaunch, 'command' | 'hooks' | 'plan' | 'taskList'> {
  session: string;
  worktree: string;
  gitCommonDir: string;
  /** agent.shareSkills */
  shareSkills: boolean;
  /** The running tmux sessions; null when tmux could not be asked */
  running: string[] | null;
}

export interface AgentPrepared {
  /** kunj's plugin for this session; null: none, the agent runs without it */
  pluginDir: string | null;
  /** false: this install of the agent cannot report its state or plan, so nothing is expected of it */
  integrated: boolean;
  /** A line for the user */
  notice?: string;
}

export interface AgentAdapter {
  kind: AgentKind;
  /** "Claude", "Antigravity" */
  title: string;
  matches(command: string): boolean;
  can: { teleport: boolean };
  /** Set with the plan record, for this session only */
  planEnv: Readonly<Record<string, string>>;
  /** Before a new session starts, never on a reattach */
  prepare(p: AgentPrepare): Promise<AgentPrepared>;
  /** The whole command line, for the shell tmux runs it through */
  build(launch: AgentLaunch): string;
  /** A conversation's first prompt from its transcript, null when there is none */
  conversationTitle(transcript: unknown): string | null;
}
