import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { adapterFor } from '..';
import { claude } from '../claude';
import { kunjSelf } from '../common';
import type { AgentLaunch } from '../types';

// The command lines kunj built for claude before the adapters (kunj at /k/index.js, node at /n/node)
const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '__tests__', 'fixtures', 'claude-commands.json'), 'utf8')) as Record<string, string>;
const base: AgentLaunch = { command: 'claude', resumeId: null, teleportId: null, promptFile: null, hooks: true, plan: true, taskList: true, pluginDir: '/p' };
const build = (over: Partial<AgentLaunch>) => {
  const [node, kunj] = kunjSelf();
  return claude.build({ ...base, ...over }).split(`\\"${node}\\" \\"${kunj}\\"`).join('\\"/n/node\\" \\"/k/index.js\\"');
};

describe('the claude adapter', () => {
  const shell = process.env.SHELL;
  beforeAll(() => { process.env.SHELL = '/bin/zsh'; });
  afterAll(() => { if (shell === undefined) delete process.env.SHELL; else process.env.SHELL = shell; });

  it.each<[string, Partial<AgentLaunch>]>([
    ['full', { command: 'claude --dangerously-skip-permissions', pluginDir: "/p/it's", promptFile: '/h/p.md' }],
    ['resume', { resumeId: 'abc-1' }],
    ['teleport', { teleportId: 'session_01' }],
    ['noPlan', { plan: false, taskList: false }],
    ['noHooks', { hooks: false, plan: false, taskList: false, pluginDir: null }],
  ])('builds the same command as before: %s', (name, over) => {
    expect(build(over)).toBe(recorded[name]);
  });

  it('is chosen by the program, whatever its directory and flags; an unknown agent has no adapter', () => {
    expect(adapterFor('/usr/local/bin/claude --x')?.kind).toBe('claude');
    expect(adapterFor('aider')).toBeNull();
    expect(adapterFor('claude-wrapper')).toBeNull();
  });
});
