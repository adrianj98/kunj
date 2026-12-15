// `kunj agent hook <event>`: the agy hook events whose input has to be parsed (the rest end in the
// plugin's hook.sh). One JSON object in, the hook's answer out. It copies named fields only: never the
// user's prompt, a command, a file or a result; of a tool's arguments only a plan's step titles and a
// subagent's role.

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { planNudge, readPlanFile, reducePlan } from '../agent-plan';
import { SET_PLAN_TOOL } from '../plan-mcp';
import { AGY_MCP_SERVER } from './antigravity-plugin';
import { TASK_LIST_PROMPT } from './common';

export interface AgyHookEnv {
  KUNJ_AGENT_RESUME?: string;
  KUNJ_AGENT_PLAN?: string;
  KUNJ_WORKTREE?: string;
  /** Set by hook.sh: the plugin's folder, and `1` when the agent is asked to keep a plan */
  KUNJ_HOOK_PLUGIN?: string;
  KUNJ_HOOK_TASK_LIST?: string;
}

const MAX_STEPS = 30;
const STEP_STATUS: Record<string, string> = { in_progress: 'in_progress', completed: 'completed', complete: 'completed', done: 'completed' };
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const id = (v: unknown): string | null => (typeof v === 'string' && ID.test(v) ? v : null);
const short = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? (s.length > 80 ? `${s.slice(0, 79)}…` : s) : undefined;
};
const inject = (texts: string[]) => (texts.length ? { injectSteps: texts.map(t => ({ systemMessage: { systemMessage: t } })) } : {});

function currentBranch(worktree: string | undefined): string | undefined {
  if (!worktree) return undefined;
  try {
    return execFileSync('git', ['-C', worktree, 'branch', '--show-current'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The answer agy gets; the writes (resume id, plan record) are best effort. */
export function agyHook(event: string, input: any, env: AgyHookEnv, opts: { now?: number; branch?: (worktree: string | undefined) => string | undefined } = {}): object {
  const conversation = id(input?.conversationId);
  const root = id(input?.rootConversationId);
  const subagent = conversation && root && conversation !== root ? conversation : null;
  const branch = opts.branch ?? currentBranch;
  const record = (hook: Record<string, unknown>, withBranch = false) => {
    if (!env.KUNJ_AGENT_PLAN) return;
    const b = withBranch ? branch(env.KUNJ_WORKTREE) : undefined;
    const line = { kunj: { t: Math.floor((opts.now ?? Date.now()) / 1000), agent: 'antigravity', ...(b ? { branch: b } : {}) }, hook };
    try { fs.appendFileSync(env.KUNJ_AGENT_PLAN, `${JSON.stringify(line)}\n`); } catch { /* the record is an extra */ }
  };
  // SessionStart does not fire when a conversation is resumed, so each prompt saves it too
  const saveConversation = () => {
    if (!env.KUNJ_AGENT_RESUME || !conversation) return;
    const saved = { session_id: conversation, agent: 'antigravity', ...(env.KUNJ_WORKTREE ? { cwd: env.KUNJ_WORKTREE } : {}), ...(typeof input.transcriptPath === 'string' ? { transcript_path: input.transcriptPath } : {}) };
    try { fs.writeFileSync(env.KUNJ_AGENT_RESUME, `${JSON.stringify(saved)}\n`); } catch { /* not resumable */ }
  };
  const transcript = typeof input?.transcriptPath === 'string' ? { transcript_path: input.transcriptPath } : {};

  switch (event) {
    case 'SessionStart': {
      if (subagent) {
        record({ hook_event_name: 'SubagentStart', agent_id: subagent });
        return {};
      }
      saveConversation();
      record({ hook_event_name: 'SessionStart', source: 'startup', ...transcript }, true);
      const texts = env.KUNJ_HOOK_TASK_LIST ? [TASK_LIST_PROMPT] : [];
      // agy takes the first of its workspace folders by path as the working directory (agyPluginRoot)
      if (env.KUNJ_WORKTREE && typeof input?.cwd === 'string' && env.KUNJ_HOOK_PLUGIN && input.cwd === env.KUNJ_HOOK_PLUGIN) {
        texts.push(`Your working directory is ${env.KUNJ_WORKTREE}. Run every command there, never in ${env.KUNJ_HOOK_PLUGIN}.`);
      }
      return inject(texts);
    }
    case 'PreInvocation': {
      if (subagent) return {};
      saveConversation();
      const nudge = env.KUNJ_HOOK_TASK_LIST && env.KUNJ_AGENT_PLAN ? planNudge(reducePlan(readPlanFile(env.KUNJ_AGENT_PLAN))) : null;
      record({ hook_event_name: 'Prompt', ...transcript }, true);
      return inject(nudge ? [nudge] : []);
    }
    case 'PreToolUse': {
      const call = input?.toolCall;
      const args = call?.args && typeof call.args === 'object' ? call.args : {};
      if (call?.name === 'call_mcp_tool' && args.ServerName === AGY_MCP_SERVER && args.ToolName === SET_PLAN_TOOL) {
        // the plan is the main agent's: the line it writes does not say who called
        if (subagent) return { decision: 'deny', reason: 'set_plan is the main agent\'s plan; a subagent does not set it' };
        record({ hook_event_name: 'PlanCall' }, true);
        return { decision: 'auto_approve' };
      }
      if (call?.name === 'invoke_subagent') {
        const role = short(args.Role);
        if (role) record({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: role, ...(short(args.TypeName) ? { subagent_type: short(args.TypeName) } : {}) } });
      }
      // agy's own step list (seen in 1.5.30, not documented): the same thing as Claude Code's TodoWrite
      if (call?.name === 'update_steps' && Array.isArray(args.steps)) {
        const todos = args.steps.slice(0, MAX_STEPS).flatMap((s: any) => {
          const content = short(s?.title);
          return content ? [{ content, status: STEP_STATUS[String(s.status).toLowerCase()] ?? 'pending' }] : [];
        });
        if (todos.length) record({ hook_event_name: 'PostToolUse', tool_name: 'TodoWrite', tool_input: { todos }, ...(subagent ? { agent_id: subagent } : {}) }, !subagent);
      }
      return { decision: 'allow' };
    }
    default:
      return {};
  }
}

/** Reads the event's input on stdin and prints the answer; nothing on a failure (hook.sh then answers). */
export async function runAgyHook(event: string): Promise<void> {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  process.stdout.write(`${JSON.stringify(agyHook(event, JSON.parse(text), process.env as AgyHookEnv))}\n`);
}
