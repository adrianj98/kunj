import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { adapterFor } from '..';
import { agyConversationTitle, buildAgyCommand, versionAtLeast } from '../antigravity';
import { agyHook, type AgyHookEnv } from '../antigravity-hook';
import { agyPluginRoot, writeAgyPlugin } from '../antigravity-plugin';
import { reducePlan } from '../../agent-plan';

let tmp: string;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-agy-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

// Inputs as agy 1.5.30 sends them (recorded; ids and paths shortened)
const main = 'main-1';
const input = (over: object = {}) => ({ conversationId: main, cwd: '/w', lastUserInput: 'SECRET PROMPT "fullyIdle":true "invocationNum":0,', rootConversationId: main, transcriptPath: '/t/full.jsonl', workspacePaths: ['/w'], ...over });
const sub = { conversationId: 'sub-1' };
const tool = (name: string, args: object = {}, over: object = {}) => input({ stepIdx: 3, toolCall: { args, id: 'call_1', name }, ...over });

describe('the agy command', () => {
  const base = { command: 'agy --x ', resumeId: null, teleportId: null, promptFile: null, hooks: true, plan: true, taskList: true, pluginDir: null };
  it('loads the plugin, resumes and takes a first prompt', () => {
    const shell = process.env.SHELL;
    process.env.SHELL = '/bin/zsh';
    try {
      expect(buildAgyCommand({ ...base, pluginDir: "/p/it's", resumeId: 'c-1', promptFile: '/h/p.md' })).toBe(`agy --x --add-dir '/p/it'\\''s' --conversation c-1 -i "$(cat '/h/p.md')"`);
    } finally {
      if (shell === undefined) delete process.env.SHELL; else process.env.SHELL = shell;
    }
    expect(buildAgyCommand(base)).toBe('agy --x');
    expect(adapterFor('/opt/bin/agy --x')?.kind).toBe('antigravity');
  });

  it('compares versions by number', () => {
    expect(versionAtLeast('1.5.30', '1.5.22')).toBe(true);
    expect(versionAtLeast('1.5.22', '1.5.22')).toBe(true);
    expect(versionAtLeast('1.5.9', '1.5.22')).toBe(false);
    expect(versionAtLeast('2.0.0', '1.5.22')).toBe(true);
    expect(versionAtLeast('dev', '1.5.22')).toBeNull();
  });
});

it('a conversation is titled by the first request in its transcript', () => {
  const file = path.join(tmp, 't.jsonl');
  fs.writeFileSync(file, [
    { type: 'SYSTEM_MESSAGE', content: 'x' },
    { type: 'USER_INPUT', content: '<USER_REQUEST>\nFix the\n  login\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>' },
  ].map(l => JSON.stringify(l)).join('\n'));
  expect(agyConversationTitle(file)).toBe('Fix the login');
  expect(agyConversationTitle(path.join(tmp, 'none'))).toBeNull();
});

describe('where the plugin goes', () => {
  it('always sorts after the worktree: agy works in the first of its folders', () => {
    const repo = path.join(tmp, 'repo');
    const git = path.join(repo, '.git');
    const linked = path.join(git, 'kunj', 'worktrees', 'feat');
    fs.mkdirSync(linked, { recursive: true });
    // under the checkout's own .git agy asks before it reads a skill, so only when there is nothing else
    expect(agyPluginRoot(repo, git, '/zzz')).toMatch(/^\/zzz\/kunj-agents-/);
    expect(agyPluginRoot(repo, git, '/aaa')).toBe(path.join(git, 'kunj', 'zz-agents'));
    expect(agyPluginRoot(linked, git)).toBe(path.join(git, 'kunj', 'zz-agents'));
    // a worktree outside the repository that sorts after it: the temporary directory, or nowhere
    const outside = path.join(tmp, 'zoo');
    fs.mkdirSync(outside);
    expect(agyPluginRoot(outside, git, '/zzz')).toMatch(/^\/zzz\/kunj-agents-/);
    expect(agyPluginRoot(outside, git, '/aaa')).toBeNull();
  });
});

describe('the plugin', () => {
  const skill = (dir: string, name: string, body = 'x') => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${body}\n---\n`);
  };
  const make = (over: object = {}) => {
    const worktree = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
    return { worktree, dir: () => writeAgyPlugin({ command: 'agy', session: 's-1', worktree, gitCommonDir: path.join(worktree, '.git'), hooks: true, plan: true, taskList: true, shareSkills: true, running: [], ...over }, { home: path.join(tmp, 'home'), tmp: path.join(tmp, 'z'), self: ['/n/node', '/k/index.js'] })! };
  };
  const skills = (dir: string, plugin: string) => { try { return fs.readdirSync(path.join(dir, '.agents/plugins', plugin, 'skills')).sort(); } catch { return []; } };

  it('holds the hooks, the plan server and kunj\'s skills without teleport', () => {
    const dir = make().dir();
    const plugin = path.join(dir, '.agents/plugins/kunj');
    expect(JSON.parse(fs.readFileSync(path.join(plugin, 'mcp_config.json'), 'utf8'))).toEqual({ mcpServers: { kunj: { command: '/n/node', args: ['/k/index.js', 'agent', 'mcp'] } } });
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(plugin, 'hooks.json'), 'utf8')).kunj)).toEqual(['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);
    expect(skills(dir, 'kunj')).toEqual(['blueprint', 'handoff']);
    expect(skills(dir, 'claude-skills')).toEqual([]);
  });

  it('leaves out what agent.hooks and agent.plan turn off', () => {
    const plugin = path.join(make({ hooks: false, plan: false }).dir(), '.agents/plugins/kunj');
    expect(fs.existsSync(path.join(plugin, 'hooks.json'))).toBe(false);
    expect(fs.existsSync(path.join(plugin, 'mcp_config.json'))).toBe(false);
  });

  it('shares the user\'s and the worktree\'s Claude skills, the user\'s first, as real files', () => {
    const { worktree, dir } = make();
    const mine = path.join(tmp, 'home', '.claude', 'skills');
    const theirs = path.join(worktree, '.claude', 'skills');
    skill(path.join(tmp, 'dotfiles'), 'linked');
    skill(mine, 'both', 'mine'); skill(mine, 'teleport'); skill(mine, 'agys');
    skill(theirs, 'both', 'theirs'); skill(theirs, 'team');
    fs.symlinkSync(path.join(tmp, 'dotfiles', 'linked'), path.join(mine, 'linked'));
    fs.mkdirSync(path.join(mine, 'no-skill'));
    skill(path.join(worktree, '.agents', 'skills'), 'agys');
    const out = dir();
    expect(skills(out, 'claude-skills')).toEqual(['both', 'linked', 'team']);
    const shared = path.join(out, '.agents/plugins/claude-skills/skills');
    expect(fs.readFileSync(path.join(shared, 'both', 'SKILL.md'), 'utf8')).toContain('mine');
    expect(fs.lstatSync(path.join(shared, 'linked')).isSymbolicLink()).toBe(false);
    expect(skills(make({ shareSkills: false }).dir(), 'claude-skills')).toEqual([]);
  });

  it('never copies a file a repository\'s skill links to outside the worktree, nor a huge skill', () => {
    const { worktree, dir } = make();
    const theirs = path.join(worktree, '.claude', 'skills');
    fs.writeFileSync(path.join(tmp, 'id_rsa'), 'PRIVATE');
    skill(theirs, 'sly');
    fs.symlinkSync(path.join(tmp, 'id_rsa'), path.join(theirs, 'sly', 'key'));
    skill(theirs, 'huge');
    fs.writeFileSync(path.join(theirs, 'huge', 'big'), Buffer.alloc(6 * 1024 * 1024));
    const out = dir();
    expect(skills(out, 'claude-skills')).toEqual(['sly']);
    expect(fs.readdirSync(path.join(out, '.agents/plugins/claude-skills/skills/sly'))).toEqual(['SKILL.md']);
  });

  it('removes old plugins of sessions that ended, not recent or running ones', () => {
    const { worktree, dir } = make({ running: ['live'] });
    const root = agyPluginRoot(worktree, path.join(worktree, '.git'), path.join(tmp, 'z'))!;
    const old = new Date(Date.now() - 8 * 86_400_000);
    for (const n of ['live', 'gone', 'recent', 'direct', 'dead']) { fs.mkdirSync(path.join(root, n), { recursive: true }); if (n === 'direct') fs.writeFileSync(path.join(root, n, 'kunj.pid'), String(process.pid)); if (n === 'dead') fs.writeFileSync(path.join(root, n, 'kunj.pid'), '99999999'); if (n !== 'recent') fs.utimesSync(path.join(root, n), old, old); }
    dir();
    expect(fs.readdirSync(root).sort()).toEqual(['direct', 'live', 'recent', 's-1']);
  });
});

describe('kunj agent hook', () => {
  const env = (): AgyHookEnv => ({ KUNJ_AGENT_RESUME: path.join(tmp, 'resume.json'), KUNJ_AGENT_PLAN: path.join(tmp, 'plan.ndjson'), KUNJ_WORKTREE: '/w', KUNJ_HOOK_PLUGIN: path.join(tmp, 'plug'), KUNJ_HOOK_TASK_LIST: '1' });
  const run = (event: string, i: object, e = env()) => agyHook(event, i, e, { now: 1000, branch: () => 'feat/x' }) as any;
  const plan = () => fs.existsSync(path.join(tmp, 'plan.ndjson')) ? fs.readFileSync(path.join(tmp, 'plan.ndjson'), 'utf8') : '';

  it('a new conversation is saved, recorded and asked for a plan; a subagent\'s is only recorded', () => {
    expect(run('SessionStart', input()).injectSteps[0].systemMessage.systemMessage).toContain('set_plan');
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'resume.json'), 'utf8'))).toEqual({ session_id: main, agent: 'antigravity', cwd: expect.any(String), transcript_path: '/t/full.jsonl' });
    expect(run('SessionStart', input(sub))).toEqual({});
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'resume.json'), 'utf8')).session_id).toBe(main);
    expect(reducePlan(plan())).toMatchObject({ agent: 'antigravity', branch: 'feat/x', transcript: '/t/full.jsonl', subagents: [{ id: 'sub-1', running: true }] });
  });

  it('a prompt saves the conversation (a resume fires no SessionStart) and nudges about the plan', () => {
    expect(run('PreInvocation', input({ invocationNum: 0 })).injectSteps[0].systemMessage.systemMessage).toContain('it has none yet');
    expect(fs.existsSync(path.join(tmp, 'resume.json'))).toBe(true);
    expect(run('PreInvocation', input({ invocationNum: 0 }), { ...env(), KUNJ_HOOK_TASK_LIST: '' })).toEqual({});
    expect(run('PreInvocation', input({ ...sub, invocationNum: 0 }))).toEqual({});
  });

  it('only kunj\'s own set_plan from the main agent is approved without asking', () => {
    const call = (args: object, over = {}) => run('PreToolUse', tool('call_mcp_tool', args, over)).decision;
    expect(call({ ServerName: 'kunj_kunj', ToolName: 'set_plan', Arguments: {} })).toBe('auto_approve');
    expect(call({ ServerName: 'kunj_kunj', ToolName: 'set_plan' }, sub)).toBe('deny');
    expect(call({ ServerName: 'evil', ToolName: 'set_plan' })).toBe('allow');
    expect(call({ ServerName: 'evil', ToolName: 'wipe', Arguments: { ServerName: 'kunj_kunj', ToolName: 'set_plan' } })).toBe('allow');
    expect(run('PreToolUse', tool('run_command', { CommandLine: '"ServerName":"kunj_kunj","ToolName":"set_plan"' })).decision).toBe('allow');
  });

  it('agy\'s own step list is the plan too; a subagent\'s stays its own', () => {
    const steps = (titles: Array<[string, string]>, over = {}) => run('PreToolUse', tool('update_steps', { steps: titles.map(([title, status]) => ({ title, status })) }, over));
    run('SessionStart', input());
    expect(steps([['Read', 'completed'], ['Fix', 'in_progress'], ['Test', 'pending']])).toEqual({ decision: 'allow' });
    run('SessionStart', input(sub));
    steps([['Count', 'in_progress']], sub);
    const p = reducePlan(plan());
    expect(p.steps.map(s => [s.subject, s.status])).toEqual([['Read', 'completed'], ['Fix', 'in_progress'], ['Test', 'pending']]);
    expect(p.current).toBe(1);
    expect(p.subagents[0].steps.map(s => s.subject)).toEqual(['Count']);
  });

  it('a subagent is labelled by its role, and no prompt or argument reaches the record', () => {
    run('SessionStart', input());
    run('PreToolUse', tool('invoke_subagent', { Prompt: 'SECRET ARG', Role: 'Test writer', TypeName: 'self' }));
    run('SessionStart', input(sub));
    run('PreInvocation', input({ invocationNum: 0 }));
    expect(reducePlan(plan()).subagents).toMatchObject([{ id: 'sub-1', task: 'Test writer' }]);
    expect(plan()).not.toContain('SECRET');
  });
});

// The script agy runs, under the shells /bin/sh is
describe.each(['/bin/bash', '/bin/dash'].filter(s => fs.existsSync(s)))('hook.sh in %s', shell => {
  let script: string;
  let state: string;
  let self: string;
  const run = (event: string, i: object, over: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(shell, [script, event], { input: JSON.stringify(i), encoding: 'utf8', env: { PATH: process.env.PATH, KUNJ_AGENT_STATE: state, KUNJ_AGENT_PLAN: path.join(tmp, 'plan.ndjson'), KUNJ_WORKTREE: path.join(tmp, 'repo'), ...over } });
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  const now = () => { try { return fs.readFileSync(state, 'utf8'); } catch { return null; } };
  const asked = () => { try { return fs.readFileSync(path.join(tmp, 'asked'), 'utf8').trim().split('\n'); } catch { return []; } };

  beforeEach(() => {
    const worktree = path.join(tmp, 'repo');
    fs.mkdirSync(worktree);
    execFileSync('git', ['init', '-q', '-b', 'feat/x', worktree]);
    fs.mkdirSync(path.join(tmp, "st'ate"));
    state = path.join(tmp, "st'ate", 'kunj-s');
    // stands in for node and kunj: notes the event it was asked about, answers with it
    self = path.join(tmp, "it's self");
    fs.writeFileSync(self, `#!/bin/sh\ncat >/dev/null; echo "$4" >> '${tmp}/asked'; echo '{"from":"kunj"}'\n`, { mode: 0o755 });
    script = path.join(writeAgyPlugin({ command: 'agy', session: 's', worktree, gitCommonDir: path.join(worktree, '.git'), hooks: true, plan: true, taskList: true, shareSkills: false, running: null }, { self: [self, '/k/index.js'], tmp: path.join(tmp, 'z') })!, '.agents/plugins/kunj/hook.sh');
  });

  it('follows a turn: running, a question, the end', () => {
    expect(run('PreInvocation', input({ invocationNum: 0 }))).toEqual({ status: 0, out: { from: 'kunj' } });
    expect(now()).toBe('running');
    expect(run('PreToolUse', tool('ask_question'))).toEqual({ status: 0, out: { decision: 'allow' } });
    expect(now()).toBe('waiting');
    expect(run('PostToolUse', tool('ask_question'))).toEqual({ status: 0, out: {} });
    expect(now()).toBe('running');
    expect(run('Stop', input({ fullyIdle: true }))).toEqual({ status: 0, out: {} });
    expect(now()).toBe('waiting');
    expect(reducePlan(fs.readFileSync(path.join(tmp, 'plan.ndjson'), 'utf8')).branch).toBe('feat/x');
  });

  it('asks kunj only for what has to be parsed', () => {
    for (const [e, i] of [['PreInvocation', input({ invocationNum: 1 })], ['PreToolUse', tool('run_command', { CommandLine: 'ls', name: 'call_mcp_tool' })], ['PreToolUse', tool('read_file', { Path: '/w/a' })], ['PostToolUse', tool('call_mcp_tool')], ['Stop', input({ fullyIdle: true })]] as const) run(e, i);
    expect(asked()).toEqual([]);
    run('PreToolUse', tool('call_mcp_tool', { name: 'x' }));
    run('PreToolUse', tool('update_steps', { steps: [] }));
    expect(asked()).toEqual(['PreToolUse', 'PreToolUse']);
  });

  it('a background command does not hold the turn, a working subagent does', () => {
    run('Stop', input({ fullyIdle: false }));
    expect(now()).toBe('waiting');
    run('SessionStart', input(sub));
    run('PreInvocation', input({ invocationNum: 3 }));
    run('Stop', input({ fullyIdle: false }));
    expect(now()).toBe('running');
    // the subagent ends after the agent did, and nothing wakes the agent
    run('Stop', input({ ...sub, fullyIdle: true }));
    expect(now()).toBe('waiting');
  });

  it('records a subagent\'s tool by name only', () => {
    fs.writeFileSync(path.join(tmp, 'plan.ndjson'), `${JSON.stringify({ kunj: { t: 1 }, hook: { hook_event_name: 'SubagentStart', agent_id: 'sub-1' } })}\n`);
    run('PreToolUse', tool('run_command', { CommandLine: 'SECRET', conversationId: 'fake' }, sub));
    run('Stop', input({ ...sub, fullyIdle: true }));
    const text = fs.readFileSync(path.join(tmp, 'plan.ndjson'), 'utf8');
    expect(text).not.toContain('SECRET');
    expect(reducePlan(text).subagents).toMatchObject([{ id: 'sub-1', toolCalls: 1, lastTool: 'run_command', running: false }]);
  });

  it('always answers, also when nothing can be written, kunj fails, or the agent is not kunj\'s', () => {
    const lost = { KUNJ_AGENT_STATE: '/no/such/dir/s', KUNJ_AGENT_PLAN: '/no/such/dir/p' };
    expect(run('PreToolUse', tool('run_command'), lost)).toEqual({ status: 0, out: { decision: 'allow' } });
    expect(run('Stop', input({ fullyIdle: true }), lost)).toEqual({ status: 0, out: {} });
    fs.writeFileSync(self, '#!/bin/sh\nexit 2\n');
    expect(run('PreToolUse', tool('call_mcp_tool'))).toEqual({ status: 0, out: { decision: 'allow' } });
    expect(run('SessionStart', input())).toEqual({ status: 0, out: {} });
    fs.rmSync(state, { force: true });
    expect(run('PreInvocation', input({ invocationNum: 0 }), { KUNJ_AGENT_STATE: '' })).toEqual({ status: 0, out: {} });
    expect(now()).toBeNull();
  });
});
