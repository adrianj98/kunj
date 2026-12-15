// Host tmux sessions for worktree agents (`kunj agent`).
//
// One tmux server serves the whole host, so the session name must be unique per repository and
// branch: it is the container name (readable part plus a hash of repo id and branch) made safe for
// tmux, which treats `.` and `:` as target separators.

import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { containerNames } from './container/names';
import { kunjSelf, loginShell, shQuote, type AgentHookState } from './agents/common';
import { isClaudeCommand } from './agents/claude';
import { adapterOf, type AgentKind } from './agents';

// What was here before each agent got its own module (src/lib/agents/)
export { IDLE_SUSPEND_HOOK, TASK_LIST_PROMPT, kunjSelf, loginShell, shQuote, type AgentHookState } from './agents/common';
export { claudeHookSettings, conversationTitle, isClaudeCommand, planNudgeHookCommand, withAgentHooks, withAgentPlugin, withAgentPrompt, withAgentResume, withAgentTaskList, withAgentTeleport } from './agents/claude';

const execFileAsync = promisify(execFile);

export type AgentErrorCode = 'tmux-missing' | 'no-tty' | 'not-running' | 'no-worktree' | 'bad-session-id' | 'unknown-agent'
  | 'bad-option' | 'prompt-needs-claude' | 'prompt-not-found' | 'prompt-too-large' | 'start-failed' | 'tmux-failed'
  | 'bad-teleport-id' | 'teleport-needs-claude';

// Expected outcomes: printed without a stack trace
export class AgentError extends Error {
  constructor(public code: AgentErrorCode, message: string) {
    super(message);
    this.name = 'AgentError';
  }

  // BaseCommand prints this as the code of a --json error (opt-in); one source, so it cannot differ from `code`
  get jsonCode(): AgentErrorCode {
    return this.code;
  }
}

// With an id: one of several agents of the worktree (`kunj agent --session <id>`). The name keeps the
// `kunj-` prefix, so `kunj events`' poll and the hook state files work per session.
export function agentSessionName(repoName: string, repoId: string, branch: string, id?: string | null): string {
  const base = containerNames(repoName, repoId, branch).container.replace(/[.:]/g, '-');
  return id ? `${base}-a-${id}` : base;
}

// null: the default session `base`; undefined: not an agent session of that branch
export function agentSessionId(session: string, base: string): string | null | undefined {
  if (session === base) return null;
  const prefix = `${base}-a-`;
  if (!session.startsWith(prefix)) return undefined;
  const id = session.slice(prefix.length);
  return SHELL_SESSION_ID.test(id) ? id : undefined;
}

// The branch's agent sessions among a tmux listing, in listing order
export function agentSessionsOf(sessions: string[], base: string): Array<{ session: string; id: string | null }> {
  return sessions.flatMap(session => {
    const id = agentSessionId(session, base);
    return id === undefined ? [] : [{ session, id }];
  });
}

// One state for several agents: waiting when any waits, else running when any reports running
export function combineAgentStates(states: Array<AgentHookState | null>): AgentHookState | null {
  if (states.includes('waiting')) return 'waiting';
  return states.includes('running') ? 'running' : null;
}

// Names of the form <prefix><id>
export function sessionsWithPrefix(sessions: string[], prefix: string): string[] {
  return sessions.filter(s => s.startsWith(prefix) && SHELL_SESSION_ID.test(s.slice(prefix.length)));
}

// Kill every <prefix><id> session; the names it killed (none without tmux or on failure)
export async function killTmuxSessionsWithPrefix(prefix: string): Promise<string[]> {
  const sessions = await readTmuxSessions();
  if (!Array.isArray(sessions)) return [];
  const killed: string[] = [];
  for (const s of sessionsWithPrefix(sessions, prefix)) {
    if (await killTmuxSessionIfExists(s)) killed.push(s);
  }
  return killed;
}

// Persistent shells (`kunj worktree shell --session <id>`): one host tmux session per worktree and id.
// `kunjsh-` rather than `kunj-`, so `kunj events`' agent poll and the worktree listing, which match
// `kunj-`, never take a shell for an agent.
export function shellSessionName(repoName: string, repoId: string, branch: string, id: string): string {
  return agentSessionName(repoName, repoId, branch).replace(/^kunj-/, 'kunjsh-') + `-sh-${id}`;
}

// The id becomes part of a tmux target, so only characters tmux gives no meaning to
export const SHELL_SESSION_ID = /^[A-Za-z0-9_-]{1,32}$/;

export function checkShellSessionId(id: unknown): string {
  if (typeof id !== 'string' || !SHELL_SESSION_ID.test(id)) {
    throw new AgentError('bad-session-id', `Invalid session id ${JSON.stringify(id ?? '')}. A --session id is 1 to 32 letters, digits, _ or -.`);
  }
  return id;
}

// []: tmux has no server (or no sessions). 'missing': tmux is not installed. 'failed': any other
// failure, so a transient error is never read as "no agents".
export async function readTmuxSessions(): Promise<string[] | 'missing' | 'failed'> {
  try {
    const { stdout } = await execFileAsync('tmux', ['list-sessions', '-F', '#{session_name}']);
    return stdout.split('\n').map(s => s.trim()).filter(Boolean);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    const stderr = String((error as { stderr?: unknown }).stderr ?? '');
    return /no server running|error connecting to/.test(stderr) ? [] : 'failed';
  }
}

// null: unknown (tmux is not installed, or it failed)
export async function listTmuxSessions(): Promise<string[] | null> {
  const sessions = await readTmuxSessions();
  return Array.isArray(sessions) ? sessions : null;
}

// A session name with the tmux user option @kunj_worktree (SESSION_WORKTREE_OPTION); '' when untagged
export interface TaggedTmuxSession {
  name: string;
  worktree: string;
  /** @kunj_open (SESSION_OPEN_OPTION); '' when unset */
  open?: string;
  /** @kunj_agent (SESSION_AGENT_OPTION); absent when unset (an earlier kunj, or a command kunj has no adapter for) */
  agent?: AgentKind;
}

// readTmuxSessions with each session's worktree tag, in the same one call. The fields are separated by
// a literal tab (tmux does not expand `\t` in a format).
export async function readTaggedTmuxSessions(): Promise<TaggedTmuxSession[] | 'missing' | 'failed'> {
  try {
    // -u: outside a UTF-8 locale tmux prints the tabs between the fields as underscores
    const { stdout } = await execFileAsync('tmux', ['-u', 'list-sessions', '-F', `#{session_name}\t#{${SESSION_WORKTREE_OPTION}}\t#{${SESSION_OPEN_OPTION}}\t#{${SESSION_AGENT_OPTION}}`]);
    return stdout.split('\n').filter(l => l.trim()).map(parseTaggedSessionLine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    const stderr = String((error as { stderr?: unknown }).stderr ?? '');
    return /no server running|error connecting to/.test(stderr) ? [] : 'failed';
  }
}

// `name<TAB>worktree<TAB>open<TAB>agent` (a session name has no tab); a worktree path may hold one, so
// the last fields are the agent and the open flag only when they hold a value those can have
export function parseTaggedSessionLine(line: string): TaggedTmuxSession {
  const tab = line.indexOf('\t');
  if (tab === -1) return { name: line.trim(), worktree: '' };
  const name = line.slice(0, tab);
  let rest = line.slice(tab + 1);
  let open = '';
  let agent: AgentKind | undefined;
  const end = rest.lastIndexOf('\t');
  if (end !== -1 && /^(claude|antigravity)?$/.test(rest.slice(end + 1).trim())) {
    agent = (rest.slice(end + 1).trim() || undefined) as AgentKind | undefined;
    rest = rest.slice(0, end);
  }
  const last = rest.lastIndexOf('\t');
  if (last !== -1 && /^(app)?$/.test(rest.slice(last + 1).trim())) {
    open = rest.slice(last + 1).trim();
    rest = rest.slice(0, last);
  }
  return { name, worktree: rest.trim(), open, ...(agent ? { agent } : {}) };
}

// The `--session` id of a kunj agent session name, null for a default one, undefined when not an agent
export function agentIdOf(session: string): string | null | undefined {
  const withId = AGENT_WITH_ID.exec(session);
  if (withId) return withId[1];
  return AGENT_DEFAULT.test(session) ? null : undefined;
}

// Any kunj agent or shell name, whatever branch it was named after: `<base>` / `<base>-a-<id>` and
// `kunjsh-…-sh-<id>`, the base ending in the 6-hex name hash (names.ts). The id form is tried first,
// so an id that is itself 6 hex digits is not read as a hash.
const AGENT_WITH_ID = /^kunj-.*-[0-9a-f]{6}-a-([A-Za-z0-9_-]{1,32})$/;
const AGENT_DEFAULT = /^kunj-.*-[0-9a-f]{6}$/;
const SHELL_WITH_ID = /^kunjsh-.*-[0-9a-f]{6}-sh-([A-Za-z0-9_-]{1,32})$/;

function sameWorktree(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

// A worktree's agent sessions: a tagged one by its tag, so one started before the worktree checked
// out another branch is still found (and one tagged with another worktree never is, even when its
// name is this branch's); an untagged one (started before the tag existed) by name.
export function worktreeAgentSessions(sessions: TaggedTmuxSession[], base: string, worktree: string): Array<{ session: string; id: string | null; agent?: AgentKind }> {
  return sessions.flatMap(({ name, worktree: tag, agent: kind }) => {
    const agent = kind ? { agent: kind } : {};
    if (!tag) {
      const id = agentSessionId(name, base);
      return id === undefined ? [] : [{ session: name, id, ...agent }];
    }
    if (!sameWorktree(tag, worktree)) return [];
    const withId = AGENT_WITH_ID.exec(name);
    if (withId) return [{ session: name, id: withId[1], ...agent }];
    return AGENT_DEFAULT.test(name) ? [{ session: name, id: null, ...agent }] : [];
  });
}

// A worktree's shell sessions (`prefix` = shellSessionName(…, '')), matched like worktreeAgentSessions
export function worktreeShellSessions(sessions: TaggedTmuxSession[], prefix: string, worktree: string): Array<{ session: string; id: string }> {
  return sessions.flatMap(({ name, worktree: tag }) => {
    if (!tag) return sessionsWithPrefix([name], prefix).map(session => ({ session, id: session.slice(prefix.length) }));
    if (!sameWorktree(tag, worktree)) return [];
    const m = SHELL_WITH_ID.exec(name);
    return m ? [{ session: name, id: m[1] }] : [];
  });
}

// The session to attach for `id` (null: the default one): the current branch's name when it runs,
// else one of the worktree's sessions with that id (named after an earlier branch), else `current`
export function pickSession(found: Array<{ session: string; id: string | null }>, id: string | null, current: string): string {
  const same = found.filter(s => s.id === id);
  return same.find(s => s.session === current)?.session ?? same[0]?.session ?? current;
}

// A worktree's identity is its path; the branch only makes its session names readable. So the name the
// current branch gives can already be another worktree's: that one had the branch checked out when its
// agent started and has moved on since. Attaching to it (`new-session -A`) would show this worktree the
// other one's agent and re-tag it. `alternate` is used then.
export function freeSessionName(name: string, sessions: TaggedTmuxSession[], worktree: string, alternate: string): string {
  return sessions.some(s => s.name === name && s.worktree !== '' && !sameWorktree(s.worktree, worktree)) ? alternate : name;
}

// The branch part of `alternate`: names this worktree as well, so its hash is its own
export function worktreeSessionKey(branch: string, worktree: string): string {
  return `${branch}@${path.resolve(worktree)}`;
}

// One session by exact name (`=`), for when the full listing failed; any failure reads as absent
export async function hasTmuxSession(name: string): Promise<boolean> {
  try {
    await execFileAsync('tmux', ['has-session', '-t', `=${name}`]);
    return true;
  } catch {
    return false;
  }
}

export function agentRunning(sessions: string[] | null, name: string): boolean | null {
  return sessions === null ? null : sessions.includes(name);
}

// -u: UTF-8 even without a locale. -T hyperlinks (tmux 3.2+, like -e): the attaching client passes OSC 8
// links through (Claude Code's markdown links, prismantis); tmux strips them from a terminal whose
// terminal-features lack `hyperlinks`, which xterm-256color's defaults do. window-size latest: the size follows the client that attached last.
// status off (agent.tmuxStatus turns it on): no tmux status line in kunj's sessions; the workspace app and the terminal show the
// session already, and the line costs the agent a row. Set on every start, so reattaching applies it.
// tmux runs a single command argument through the shell, so the setting keeps its quoting.
// -e (tmux 3.2+): a new session's environment comes from the tmux server, not this client, so the
// variables must be given here or a running server hands it an earlier agent's values.
// An array command is run by tmux as argv, without a shell in between.
// `worktree` tags a host session with the user option @kunj_worktree (SESSION_WORKTREE_OPTION), so
// `kunj sessions` finds its worktree whatever branch it has checked out since.
// `detach` starts the session without attaching (`-d` for `-A`: the caller made sure it does not run);
// `agent` sets @kunj_agent (SESSION_AGENT_OPTION), for a new session only: a reattach does not know it.
// `openInApp` sets @kunj_open (SESSION_OPEN_OPTION) so the workspace app opens a tab for it.
export function agentArgv(name: string, cwd: string, command: string | string[], env: Record<string, string>, opts: { status?: boolean; worktree?: string; detach?: boolean; openInApp?: boolean; agent?: AgentKind; container?: boolean } = {}): string[] {
  const vars = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const tag = [
    ...(opts.agent ? [';', 'set-option', '-t', name, SESSION_AGENT_OPTION, opts.agent] : []),
    ...(opts.worktree ? [';', 'set-option', '-t', name, SESSION_WORKTREE_OPTION, opts.worktree] : []),
    ...(opts.openInApp ? [';', 'set-option', '-t', name, SESSION_OPEN_OPTION, 'app'] : []),
  ];
  const args = ['new-session', opts.detach ? '-d' : '-A', '-s', name, '-c', cwd, ...vars, ...inDirectory(cwd, command), ';', 'set-option', '-t', name, 'window-size', 'latest', ';', 'set-option', '-t', name, 'status', opts.status ? 'on' : 'off', ...tag];
  // `container`: the image's tmux may predate -T (tmuxClientArgv)
  return opts.container ? tmuxClientArgv(args) : ['tmux', '-u', '-T', 'hyperlinks', ...args];
}

// A tmux client in a container: `-T hyperlinks` (see agentArgv) only where the image's tmux is 3.2 or
// newer, because an older one refuses the flag. The version is read in the container, by sh.
export const TMUX_CLIENT_SCRIPT = 'case "$(tmux -V 2>/dev/null)" in "tmux "1.*|"tmux "2.*|"tmux "3.[01]*|"tmux next-"[12].*|"tmux next-"3.[01]*) exec tmux -u "$@";; *) exec tmux -u -T hyperlinks "$@";; esac';
export function tmuxClientArgv(args: string[]): string[] {
  return ['sh', '-c', TMUX_CLIENT_SCRIPT, 'tmux', ...args];
}

// `command` with an explicit cd to `cwd` first. A tmux server whose own directory was deleted (it
// keeps the directory of the client that started it, which may be a worktree removed since, and not
// only one kunj started) ignores -c and starts every new session in that deleted directory, where
// node dies in process.cwd() and the pane shows only [exited]. The cd does not depend on the server.
export function inDirectory(cwd: string, command: string | string[]): string[] {
  if (Array.isArray(command)) return ['sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', cwd, ...command];
  return [`cd '${cwd.replace(/'/g, `'\\''`)}' && ${command}`];
}

export const SESSION_WORKTREE_OPTION = '@kunj_worktree';
// `app` on a session `kunj agent start --open-in-app` made: the workspace app opens and focuses it
export const SESSION_OPEN_OPTION = '@kunj_open';
// Which agent CLI a session was started with (AgentKind)
export const SESSION_AGENT_OPTION = '@kunj_agent';

// A login shell in the session (no KUNJ_* variables: it is not an agent)
export function shellArgv(name: string, cwd: string, shell: string, opts: { status?: boolean; worktree?: string } = {}): string[] {
  return agentArgv(name, cwd, [shell, '-l'], {}, opts);
}

// `argv` with the host secrets in its environment: `kunj run --env-script` unlocks the vault and prints
// them as export lines, which a small sh evals before it execs argv (so no node process stays beside
// every session: one waiting `kunj run` per agent and shell was about 30 node runtimes at once). tmux
// sessions start agents and shells this way: `new-session -e` would put the values in argv, and here
// they only pass through a pipe. Without a branch, run resolves with the branch checked out where it
// runs (the session's -c). --hold keeps the pane open on a failed unlock, so its message is not lost.
export const HOST_RUN_SCRIPT = 'n=$1; e=$2; b=$3; shift 3; s=$("$n" "$e" run --hold --env-script ${b:+--branch "$b"}) || exit $?; eval "$s"; exec "$@"';
export function hostRunArgv(branch: string | undefined, argv: string[]): string[] {
  return ['/bin/sh', '-c', HOST_RUN_SCRIPT, 'kunj-run', ...kunjSelf(), branch ?? '', ...argv];
}

// The branch's host secrets for a process started here without tmux (`kunj agent`, `kunj worktree shell`),
// file deliveries rendered into the worktree first (warnings on stderr). Loaded lazily: the listing
// imports this module and must not load the vault code.
export async function hostSecretEnv(branch: string | undefined, root: string): Promise<Record<string, string>> {
  const { hostSecrets } = await import('./secrets/host');
  const { env } = await hostSecrets({ branch, root, warn: (message) => process.stderr.write(`⚠ ${message}\n`) });
  return env;
}

// Without tmux: the agent runs in this terminal, through the login shell as tmux would run it
export function directArgv(command: string, shell = process.env.SHELL || 'sh'): string[] {
  return [shell, '-lc', command];
}

export const NO_TMUX_HINT = 'tmux is not installed: the agent stops when this terminal closes (brew install tmux to keep it running)';

// The directory to start argv in. A tmux client that starts the server hands it its own directory
// for good, and tmux (3.8) starts every later session in that directory, whatever -c says, once it
// is deleted: with a worktree there, removing the worktree broke every new agent and shell until the
// server was restarted. So tmux starts in the home directory; the session's directory is its -c.
export function spawnCwd(argv: string[], cwd: string): string {
  return argv[0] === 'tmux' ? os.homedir() : cwd;
}

// Run argv attached to the terminal; resolves with the exit code
/**
 * What runTmux(argv, cwd, env) would run, as one sh line for a wrapper to eval (`--exec-script`): the
 * wrapper's sh becomes tmux, so no node process waits beside every attached terminal. Only the
 * differences from this process's environment go on `env`'s command line (variables removed with -u,
 * the KUNJ_* ones set), never the whole environment, which stays inherited.
 */
export function execScript(argv: string[], cwd: string, env: Record<string, string | undefined>, base: NodeJS.ProcessEnv = process.env): string {
  const unset = Object.keys(base).filter(name => base[name] !== undefined && env[name] === undefined);
  const set = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && base[e[0]] !== e[1]);
  const words = ['env', ...unset.flatMap(name => ['-u', name]), ...set.map(([k, v]) => `${k}=${v}`), ...argv];
  return `cd ${shQuote(spawnCwd(argv, cwd))} && exec ${words.map(shQuote).join(' ')}\n`;
}

/** The sh a terminal runs for `kunj … --exec-script`: kunj prints the line, sh evals it (and so becomes tmux). */
export const EXEC_SCRIPT_RUNNER = 's=$("$@") || exit $?; eval "$s"';

export function runTmux(argv: string[], cwd: string, env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: spawnCwd(argv, cwd), env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

export async function killTmuxSession(name: string): Promise<void> {
  await execFileAsync('tmux', ['kill-session', '-t', name]);
}

// Exact name (`=`); false when there was no such session, no server or no tmux
export async function killTmuxSessionIfExists(name: string): Promise<boolean> {
  try {
    await execFileAsync('tmux', ['kill-session', '-t', `=${name}`]);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Agent state: "waiting for input" through Claude Code hooks
//
// tmux says whether an agent runs; whether it waits for the user is written by Claude Code hooks
// that kunj passes with `--settings` (only when the command is claude). Each hook is a printf into
// the file named by KUNJ_AGENT_STATE: on the host ~/.kunj/<repo>/agent-state/<session>, in a
// container /tmp/kunj-agent-state (read by the status script). `kunj events` watches the directory.
// ---------------------------------------------------------------------------

export const CONTAINER_AGENT_STATE_FILE = '/tmp/kunj-agent-state';

export function agentStateDir(kunjDir: string): string {
  return path.join(kunjDir, 'agent-state');
}

export function agentStateFile(kunjDir: string, session: string): string {
  return path.join(agentStateDir(kunjDir), session);
}

// Resuming: the SessionStart hook copies its input (JSON with Claude Code's `session_id`) to the
// file named by KUNJ_AGENT_RESUME, ~/.kunj/<repo>/agent-resume/<session>.json on the host. It
// outlives the tmux session (nothing removes it), so `kunj agent --resume` can run
// `claude --resume <id>` when the session was ended. A new conversation (/clear) rewrites it.
export function agentResumeFile(kunjDir: string, session: string): string {
  return path.join(kunjDir, 'agent-resume', `${session}.json`);
}

// The saved conversation id, or null when there is none or it does not look like one
export function readAgentResume(file: string): string | null {
  try {
    const id = JSON.parse(fs.readFileSync(file, 'utf8'))?.session_id;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Whose conversation it is: Claude's hook saves its input as it is, without an `agent`
export function savedAgentKind(saved: unknown): AgentKind {
  return (saved as { agent?: unknown } | null)?.agent === 'antigravity' ? 'antigravity' : 'claude';
}

export function readAgentResumeKind(file: string): AgentKind {
  try {
    return savedAgentKind(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return 'claude';
  }
}

export interface SavedAgent {
  agent: AgentKind;
  session: string;
  id: string | null;
  conversation: string;
  savedAt: string;
  title: string | null;
  /** ended by the idle suspend (agent.suspendAfterMinutes) */
  suspended?: boolean;
}

// The directory a saved conversation was started in (its worktree: agentArgv starts the agent there);
// null when the file does not say (an Antigravity one from an earlier kunj)
function savedCwd(file: string): string | null {
  try {
    const cwd = JSON.parse(fs.readFileSync(file, 'utf8'))?.cwd;
    return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null;
  } catch {
    return null;
  }
}

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The worktree asked about and the repository's other ones, to tell whose a saved conversation is. */
export interface WorktreeScope {
  worktree: string;
  others: string[];
}

// 'own': started in this worktree; 'other': in another one that still exists; null: unknown
function savedOwner(cwd: string | null, scope: WorktreeScope): 'own' | 'other' | null {
  if (!cwd) return null;
  const dir = realPath(cwd);
  if (dir === realPath(scope.worktree)) return 'own';
  return scope.others.some(o => realPath(o) === dir) ? 'other' : null;
}

/** Whether the conversation saved under `session` is another worktree's: starting here would overwrite it. */
export function savedByOtherWorktree(kunjDir: string, session: string, scope: WorktreeScope): boolean {
  return savedOwner(savedCwd(agentResumeFile(kunjDir, session)), scope) === 'other';
}

// The saved conversations of a worktree's agent sessions whose session is not running, newest first:
// the ones started in it, whatever branch it had checked out then, and, when a file does not say
// where, the ones named after its current branch (`base` and `base-a-<id>`). Without `scope` only the
// names count. `running` null: tmux could not be asked, so none is left out.
export function savedAgents(kunjDir: string, base: string, running: string[] | null, scope?: WorktreeScope): SavedAgent[] {
  const dir = path.join(kunjDir, 'agent-resume');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items: SavedAgent[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const session = name.slice(0, -'.json'.length);
    if (running?.includes(session)) continue;
    const file = path.join(dir, name);
    const owner = scope ? savedOwner(savedCwd(file), scope) : null;
    const id = owner === 'own' ? agentIdOf(session) : owner === 'other' ? undefined : agentSessionId(session, base);
    if (id === undefined) continue;
    const conversation = readAgentResume(file);
    if (!conversation) continue;
    let saved: any = null;
    let mtime: Date;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      mtime = fs.statSync(file).mtime;
    } catch {
      continue;
    }
    const suspended = fs.existsSync(agentSuspendedFile(agentStateFile(kunjDir, session)));
    const agent = savedAgentKind(saved);
    items.push({ session, id, agent, conversation, savedAt: mtime.toISOString(), title: adapterOf(agent).conversationTitle(saved?.transcript_path), ...(suspended ? { suspended } : {}) });
  }
  return items.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

// A Claude Code web session id for `claude --teleport` (`session_01Gsw…`), or the id at the end of its
// claude.ai/code URL. It is put in a shell command, so only letters, digits, _ and - pass, and it
// cannot start with - (claude would read an option).
export function checkTeleportId(value: string): string {
  const id = value.trim().replace(/^https?:\/\/[^\s]*\/(?=[^/]+$)/, '').replace(/[?#].*$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new AgentError('bad-teleport-id', `Not a Claude Code session id: ${value} (expected something like session_01GswEqFVAEhfqNDfU19ZpW8).`);
  }
  return id;
}

/** What the teleport guard prints when claude --teleport fails; startTeleportOutcome() looks for it. */
export const TELEPORT_FAILED_MARK = 'kunj: claude --teleport exited with';

/**
 * Runs a teleporting claude (`"$@"`) in a worktree created on a placeholder branch (`$1`):
 * - claude checks out the web session's branch; once the worktree is on another branch, the
 *   placeholder is deleted when nothing would be lost (its tip is on origin or in the new branch),
 *   checked every 5 s for 30 minutes (the folder-trust prompt may hold the teleport up);
 * - a failed teleport (`Session not found`, exits in seconds) keeps the pane open with claude's
 *   message, instead of the session ending and a reattaching tab starting a plain claude on the
 *   placeholder branch.
 * POSIX sh, so the user's login shell (zsh, fish) only has to pass words to it.
 */
export const TELEPORT_GUARD_SCRIPT = [
  'b=$1; shift',
  '(i=0; while [ $i -lt 360 ]; do sleep 5; i=$((i+1)); c=$(git branch --show-current 2>/dev/null) || continue;',
  ' if [ -n "$c" ] && [ "$c" != "$b" ]; then',
  '  if [ -n "$(git branch -r --contains "refs/heads/$b" 2>/dev/null)" ] || git merge-base --is-ancestor "refs/heads/$b" HEAD 2>/dev/null; then git branch -D -q "$b" 2>/dev/null; fi;',
  '  exit 0; fi; done) </dev/null >/dev/null 2>&1 &',
  '"$@"; rc=$?',
  `if [ $rc -ne 0 ]; then printf '\\n%s %s; this worktree stays on %s.\\nPress Enter to close. ' '${TELEPORT_FAILED_MARK}' "$rc" "$b"; read -r _ || true; fi`,
  'exit $rc',
].join('\n');

/** The command wrapped in TELEPORT_GUARD_SCRIPT for the placeholder branch the worktree was made on. */
export function withTeleportGuard(command: string, placeholder: string): string {
  return `/bin/sh -c ${shQuote(TELEPORT_GUARD_SCRIPT)} kunj-teleport ${shQuote(placeholder)} ${command.trim()}`;
}

export type TeleportOutcome =
  | { state: 'switched'; branch: string }
  | { state: 'failed'; message: string }
  | { state: 'pending'; message: string };

/**
 * Watches a detached teleporting session until claude has checked out the web session's branch
 * (`switched`), failed (`failed`, with the lines claude printed), or `timeoutMs` passed (`pending`:
 * often the folder-trust question, which only the user can answer in the agent's tab).
 */
export async function teleportOutcome(session: string, worktree: string, placeholder: string,
  timeoutMs = 20_000, intervalMs = 500): Promise<TeleportOutcome> {
  const deadline = Date.now() + timeoutMs;
  let pane = '';
  for (;;) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', worktree, 'branch', '--show-current'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
      const branch = stdout.trim();
      if (branch && branch !== placeholder) return { state: 'switched', branch };
    } catch { /* mid-checkout */ }
    try {
      pane = (await execFileAsync('tmux', ['capture-pane', '-p', '-J', '-t', `=${session}:`])).stdout;
    } catch {
      return { state: 'failed', message: 'The agent session ended before the teleport finished.' };
    }
    const mark = pane.indexOf(TELEPORT_FAILED_MARK);
    if (mark >= 0) {
      const lines = pane.slice(0, mark).split('\n').map(l => l.trim()).filter(Boolean);
      return { state: 'failed', message: lines.slice(-3).join('\n') || 'claude --teleport failed.' };
    }
    if (Date.now() >= deadline) {
      return { state: 'pending', message: /trust this folder/i.test(pane)
        ? 'Claude is asking whether to trust this folder; answer it in the agent\'s tab and the teleport continues.'
        : 'The teleport has not finished yet; watch the agent\'s tab.' };
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

/**
 * What an ended session's hooks left next to its state file (a subagent that was still working, a state
 * from before a crash): a new start must not read it. Not `.suspended`, which the start consumes.
 */
export function clearAgentState(stateFile: string): void {
  const name = path.basename(stateFile);
  let files: string[];
  try { files = fs.readdirSync(path.dirname(stateFile)); } catch { return; }
  for (const f of files) {
    if (f !== name && f !== `${name}.held` && f !== `${name}.wait` && !f.startsWith(`${name}.sub.`)) continue;
    try { fs.unlinkSync(path.join(path.dirname(stateFile), f)); } catch { /* gone */ }
  }
}

/** Marks a session ended by IDLE_SUSPEND_HOOK; its next start resumes. */
export function agentSuspendedFile(stateFile: string): string {
  return `${stateFile}.suspended`;
}

// The agents `kunj agent --agent <name>` knows. No name: agent.default, else agent.command. claude: agent.command when it
// runs claude (keeping its flags), else plain claude. antigravity: agent.antigravityCommand (agy).
export const AGENT_NAMES = ['claude', 'antigravity'] as const;

export function agentCommand(name: string | undefined, agent: { command?: string; antigravityCommand?: string; default?: string } | undefined): string {
  const configured = agent?.command?.trim() || 'claude';
  if (name === undefined) return agent?.default && agent.default !== 'command' ? agentCommand(agent.default, { ...agent, default: undefined }) : configured;
  if (name === 'claude') return isClaudeCommand(configured) ? configured : 'claude';
  if (name === 'antigravity') return agent?.antigravityCommand?.trim() || 'agy';
  throw new AgentError('unknown-agent', `Unknown agent ${JSON.stringify(name)}. --agent takes ${AGENT_NAMES.join(' or ')}.`);
}

export function agentPromptFile(kunjDir: string, session: string): string {
  return path.join(kunjDir, 'agent-prompts', `${session}.md`);
}

export function readAgentState(stateFile: string): AgentHookState | null {
  try {
    const s = fs.readFileSync(stateFile, 'utf8').trim();
    return s === 'running' || s === 'waiting' ? s : null;
  } catch {
    return null;
  }
}
