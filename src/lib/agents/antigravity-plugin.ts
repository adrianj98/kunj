// kunj's plugin for one agy session: hooks that write the state, resume and plan files kunj reads for
// every agent, the set_plan MCP server, kunj's skills and the user's Claude Code skills. Written at each
// new start, because it holds this kunj's paths, the settings and the worktree's own skills.

import { isAlive } from '../container/pidregistry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { packagedSkillsDir } from '../skills';
import { IDLE_SUSPEND_HOOK, kunjSelf, shQuote } from './common';
import type { AgentPrepare } from './types';

/** The plugin's name; agy names its MCP server `<plugin>_<server>` */
export const AGY_PLUGIN = 'kunj';
export const AGY_MCP_SERVER = `${AGY_PLUGIN}_kunj`;
const SHARED_PLUGIN = 'claude-skills';

/** Plugins of sessions that ended are removed once they are this old */
const SWEEP_AFTER_MS = 7 * 86_400_000;

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * Where the plugin of an agent in `worktree` may go. agy sorts its workspace folders by path and runs
 * commands in the first, so a folder that sorts before the worktree would become the agent's working
 * directory. The git directory sorts after the worktrees kunj makes (`<git dir>/kunj/worktrees/…`). A
 * main checkout holds its git directory, and agy asks before it reads a skill under its workspace's .git
 * (no hook can answer that), so there, and for a worktree elsewhere, the user's temporary directory is
 * used. null: no place.
 */
export function agyPluginRoot(worktree: string, gitCommonDir: string, tmp = os.tmpdir()): string | null {
  const wt = real(worktree);
  const after = (dir: string) => Buffer.compare(Buffer.from(dir), Buffer.from(wt)) > 0;
  const inGit = path.join(real(gitCommonDir), 'kunj', 'zz-agents');
  if (after(inGit) && !inGit.startsWith(`${wt}${path.sep}`)) return inGit;
  const inTmp = path.join(real(tmp), `kunj-agents-${process.getuid?.() ?? 'user'}`);
  return after(inTmp) ? inTmp : after(inGit) ? inGit : null;
}

// The shared temporary directory: only a folder that is this user's own, or someone else could give the hooks
function ownDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${dir} belongs to someone else`);
  fs.chmodSync(dir, 0o700);
}

/** The hook for every event. Frequent events end in sh; the ones that need JSON read go to `kunj agent hook`. */
export function agyHookScript(opts: { self: string[]; pluginDir: string; taskList: boolean }): string {
  return `#!/bin/sh
# Written by kunj for one agy session (src/lib/agents/antigravity-plugin.ts). $1 is the event. It reads the
# hook input on stdin, always prints an answer and exits 0: a failure here must never stop the agent.
LC_ALL=C; export LC_ALL
i=$(cat)
answer='{}'; [ "$1" = PreToolUse ] && answer='{"decision":"allow"}'
finish() { printf '%s\\n' "$answer"; exit 0; }
[ -n "$KUNJ_AGENT_STATE" ] || finish
S=$KUNJ_AGENT_STATE
state() { (printf "$1" > "$S") 2>/dev/null; }
# the value of a field that holds only safe characters, outside the tool call's own arguments
head=$(printf %s "$i" | sed 's/"toolCall":.*//')
field() { printf %s "$head" | sed -n "s/.*\\"$1\\":\\"\\([A-Za-z0-9_-]*\\)\\".*/\\1/p" | cut -c1-64; }
id=$(field conversationId); root=$(field rootConversationId)
sub=; [ -n "$root" ] && [ "$id" != "$root" ] && sub=$id
# one line of the plan record, from an event name and extra fields
record() {
  [ -n "$KUNJ_AGENT_PLAN" ] || return 0
  (printf '{"kunj":{"t":%s,"agent":"antigravity"%s},"hook":{"hook_event_name":"%s"%s}}\\n' "$(date +%s)" "$3" "$1" "$2" >> "$KUNJ_AGENT_PLAN") 2>/dev/null
}
branch() { b=$(git -C "$KUNJ_WORKTREE" branch --show-current 2>/dev/null); case $b in ''|*[\\"\\\\]*) ;; *) printf ',"branch":"%s"' "$b";; esac; }
ask_kunj() {
  a=$(printf %s "$i" | KUNJ_HOOK_PLUGIN=${shQuote(opts.pluginDir)} KUNJ_HOOK_TASK_LIST=${opts.taskList ? '1' : ''} ${opts.self.map(shQuote).join(' ')} agent hook "$1" 2>/dev/null)
  case $a in '{'*) answer=$a;; esac
}
# subagents at work: a file each, because fullyIdle is also false while a background command runs
subs() { for f in "$S".sub.*; do [ -e "$f" ] && return 0; done; return 1; }
case $1 in
  SessionStart)
    if [ -n "$sub" ]; then (printf 1 > "$S.sub.$sub") 2>/dev/null; else state running; fi
    ask_kunj SessionStart;;
  PreInvocation)
    state running
    if [ -n "$sub" ]; then (printf 1 > "$S.sub.$sub") 2>/dev/null
    else rm -f "$S.held" 2>/dev/null; case $head in *'"invocationNum":0,'*|*'"invocationNum":0}'*) ask_kunj PreInvocation;; esac; fi;;
  PreToolUse)
    tool=$(printf %s "$i" | sed -n 's/.*"toolCall"://;s/.*"name":"\\([A-Za-z0-9_.-]*\\)".*/\\1/p' | cut -c1-64)
    if [ "$tool" = ask_question ]; then state waiting; else state running; fi
    [ -z "$sub" ] || [ -z "$tool" ] || record SubagentTool ",\\"agent_id\\":\\"$sub\\",\\"tool_name\\":\\"$tool\\""
    case $tool in
      call_mcp_tool|invoke_subagent|update_steps) ask_kunj PreToolUse;;
    esac;;
  PostToolUse) state running;;
  Stop)
    if [ -n "$sub" ]; then
      rm -f "$S.sub.$sub" 2>/dev/null
      record SubagentStop ",\\"agent_id\\":\\"$sub\\""
      # the last subagent of an agent that had already stopped and is not woken by it
      if [ -e "$S.held" ] && ! subs; then rm -f "$S.held"; state waiting; fi
    else
      record Stop '' "$(branch)"
      case $head in *'"fullyIdle":true'*) idle=1; rm -f "$S".sub.* 2>/dev/null;; *) idle=;; esac
      if subs; then (printf 1 > "$S.held") 2>/dev/null
      else
        state waiting
        # not while a background command still runs: suspending would end it
        [ -z "$idle" ] || (${IDLE_SUSPEND_HOOK}) 2>/dev/null
      fi
    fi;;
esac
finish
`;
}

export function agyHooksJson(script: string): object {
  const run = (event: string) => ({ type: 'command', command: `/bin/sh ${shQuote(script)} ${event}`, timeout: 10 });
  return {
    [AGY_PLUGIN]: {
      SessionStart: [run('SessionStart')],
      PreInvocation: [run('PreInvocation')],
      // one hook for every tool: which of several matching hooks wins is not documented
      PreToolUse: [{ matcher: '*', hooks: [run('PreToolUse')] }],
      PostToolUse: [{ matcher: '*', hooks: [run('PostToolUse')] }],
      Stop: [run('Stop')],
    },
  };
}

const SKILL_MAX_BYTES = 5 * 1024 * 1024;
const SKILL_MAX_FILES = 500;
const NOT_COPIED = new Set(['.git', 'node_modules', '.DS_Store']);

// Copies a skill's folder with its links resolved (agy does not follow a link to a skill). `within`: a
// link that leaves this directory is left out, so a repository cannot have a file of the user's copied.
function copySkill(from: string, to: string, within?: string): void {
  let bytes = 0;
  let files = 0;
  const walk = (src: string, dst: string, depth: number) => {
    if (depth > 8) throw new Error('too deep');
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (NOT_COPIED.has(entry)) continue;
      const a = path.join(src, entry);
      let st: fs.Stats;
      try {
        if (within) {
          const target = fs.realpathSync(a);
          if (!target.startsWith(`${within}${path.sep}`)) continue;
        }
        st = fs.statSync(a);
      } catch { continue; }
      if (st.isDirectory()) { walk(a, path.join(dst, entry), depth + 1); continue; }
      if (!st.isFile()) continue;
      bytes += st.size;
      if (bytes > SKILL_MAX_BYTES || ++files > SKILL_MAX_FILES) throw new Error('too large');
      fs.copyFileSync(a, path.join(dst, entry));
    }
  };
  walk(from, to, 0);
}

const skillsIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter(n => !n.startsWith('.') && fs.existsSync(path.join(dir, n, 'SKILL.md'))).sort();
  } catch {
    return [];
  }
};

/**
 * The Claude Code skills an agy session gets: the user's, then the worktree's (Claude Code's order of
 * precedence). Left out: kunj's own (the plugin has them, and `teleport` is Claude only), and a name agy
 * already has from its own folders. A skill that cannot be copied is skipped. Returns the names copied.
 */
export function shareClaudeSkills(worktree: string, to: string, home = os.homedir()): string[] {
  const taken = new Set([
    ...skillsIn(packagedSkillsDir()),
    ...[path.join(worktree, '.agents', 'skills'), path.join(home, '.agents', 'skills'), path.join(home, '.gemini', 'config', 'skills')].flatMap(skillsIn),
  ]);
  const copied: string[] = [];
  const sources: Array<{ dir: string; within?: string }> = [
    { dir: path.join(home, '.claude', 'skills') },
    { dir: path.join(worktree, '.claude', 'skills'), within: real(worktree) },
  ];
  for (const { dir, within } of sources) {
    for (const name of skillsIn(dir)) {
      if (taken.has(name)) continue;
      const target = path.join(to, name);
      try {
        copySkill(path.join(dir, name), target, within);
        if (!fs.existsSync(path.join(target, 'SKILL.md'))) throw new Error('no SKILL.md');
      } catch {
        fs.rmSync(target, { recursive: true, force: true });
        continue;
      }
      taken.add(name);
      copied.push(name);
    }
  }
  return copied;
}

// The kunj process that started the session. Without tmux it lives as long as the agent, which no listing shows.
const OWNER_FILE = 'kunj.pid';

function ownerAlive(dir: string): boolean {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8'));
    return Number.isInteger(pid) && pid > 0 && isAlive(pid);
  } catch { return false; }
}

// Plugins of sessions that are gone.
function sweep(root: string, running: string[] | null, now = Date.now()): void {
  if (!running) return;
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (!running.includes(name) && now - fs.statSync(dir).mtimeMs > SWEEP_AFTER_MS && !ownerAlive(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* another start removes it */ }
  }
}

/** Writes the plugin of `p.session` and returns the folder for `--add-dir`; null when there is no place for it. */
export function writeAgyPlugin(p: AgentPrepare, opts: { home?: string; tmp?: string; self?: string[] } = {}): string | null {
  const root = agyPluginRoot(p.worktree, p.gitCommonDir, opts.tmp);
  if (!root) return null;
  ownDirectory(root);
  sweep(root, p.running);
  const dir = path.join(root, p.session);
  fs.rmSync(dir, { recursive: true, force: true });
  const plugin = path.join(dir, '.agents', 'plugins', AGY_PLUGIN);
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(dir, OWNER_FILE), String(process.pid));
  const write = (file: string, value: object) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  write(path.join(plugin, 'plugin.json'), { name: AGY_PLUGIN, description: 'Shows this agent\'s state and plan in kunj' });
  const self = opts.self ?? kunjSelf();
  if (p.hooks) {
    const script = path.join(plugin, 'hook.sh');
    fs.writeFileSync(script, agyHookScript({ self, pluginDir: dir, taskList: p.taskList }), { mode: 0o755 });
    write(path.join(plugin, 'hooks.json'), agyHooksJson(script));
  }
  if (p.plan) write(path.join(plugin, 'mcp_config.json'), { mcpServers: { kunj: { command: self[0], args: [...self.slice(1), 'agent', 'mcp'] } } });
  for (const name of skillsIn(packagedSkillsDir())) {
    if (name !== 'teleport') copySkill(path.join(packagedSkillsDir(), name), path.join(plugin, 'skills', name));
  }
  if (p.shareSkills) {
    const shared = path.join(dir, '.agents', 'plugins', SHARED_PLUGIN);
    if (shareClaudeSkills(p.worktree, path.join(shared, 'skills'), opts.home).length) {
      write(path.join(shared, 'plugin.json'), { name: SHARED_PLUGIN, description: 'Your Claude Code skills, shared by kunj (agent.shareSkills)' });
    } else {
      fs.rmSync(shared, { recursive: true, force: true });
    }
  }
  return dir;
}
