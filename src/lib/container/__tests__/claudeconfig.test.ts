import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { containerMcpServers, mergeMcpServers, parseStamps, planClaudeConfig, safeSettings } from '../claudeconfig';

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('claude config for containers', () => {
  let host: string;
  beforeEach(() => {
    host = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-claudecfg-'));
  });
  afterEach(() => fs.rmSync(host, { recursive: true, force: true }));

  it('keeps only safe settings: no hooks, env, statusLine; enabledPlugins limited to copied ones', () => {
    const out = safeSettings(
      {
        model: 'opus',
        hooks: { Stop: [] },
        env: { TOKEN: 'x' },
        statusLine: { command: '/Users/a/s.sh' },
        permissions: { allow: ['Bash(ls)'], additionalDirectories: ['/Users/a'] },
        enabledPlugins: { 'a@m': true, 'b@m': true },
      },
      ['a@m']
    );
    expect(out).toEqual({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'a@m': true } });
  });

  it('copies MCP servers with no host path, env or headers', () => {
    const { servers, skipped } = containerMcpServers({
      mcpServers: {
        web: { type: 'http', url: 'https://mcp.example.com' },
        npx: { command: 'npx', args: ['-y', 'some-server'] },
        local: { command: '/Users/a/bin/server' },
        home: { command: 'node', args: ['~/x.js'] },
        keyed: { command: 'npx', args: ['s'], env: { KEY: 'secret' } },
        hdr: { type: 'http', url: 'https://x', headers: { Authorization: 'Bearer s' } },
        query: { type: 'http', url: 'https://mcp.example.com/sse?token=ghp_secret' },
        user: { type: 'http', url: 'https://u:secret@mcp.example.com' },
        argkey: { command: 'npx', args: ['-y', 'srv', '--api-key=sk-secret'] },
      },
    });
    expect(Object.keys(servers)).toEqual(['web', 'npx']);
    expect(skipped).toHaveLength(7);
    expect(skipped.join('\n')).not.toContain('secret');
  });

  it('plans CLAUDE.md, agents, commands, plugins with their marketplace manifest and rewritten paths', () => {
    const c = path.join(host, '.claude');
    write(path.join(c, 'CLAUDE.md'), '# mine');
    write(path.join(c, 'agents', 'a.md'), 'agent');
    write(path.join(c, 'skills', 's', 'SKILL.md'), 'not copied here: container.files does skills');
    write(path.join(c, 'hooks', 'h.sh'), 'never');
    const install = path.join(c, 'plugins', 'cache', 'mp', 'p', '1.0');
    write(path.join(install, '.claude-plugin', 'plugin.json'), '{}');
    const market = path.join(c, 'plugins', 'marketplaces', 'mp');
    write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'p', source: './plugin' }] }));
    write(path.join(market, 'plugin', 'x.md'), 'in marketplace');
    write(path.join(market, 'big', 'unrelated.bin'), 'not copied');
    write(path.join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'p@mp': [{ scope: 'user', installPath: install, version: '1.0', gitCommitSha: 'abc' }] } }));
    write(path.join(c, 'plugins', 'known_marketplaces.json'), JSON.stringify({ mp: { source: { source: 'github' }, installLocation: market, lastUpdated: 't' }, other: { installLocation: '/x' } }));
    write(path.join(c, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@mp': true, 'gone@mp': true, 'off@mp': false }, hooks: {} }));

    const plan = planClaudeConfig(c, '/home/dev/.claude', { mcpServers: { web: { type: 'http', url: 'https://x' } } });
    expect(plan.dirs.map(d => d.rel)).toEqual(['agents', 'plugins/cache/mp/p/1.0', 'plugins/marketplaces/mp/plugin']);
    const files = Object.fromEntries(plan.files.map(f => [f.rel, f.content.toString()]));
    expect(Object.keys(files).sort()).toEqual([
      'CLAUDE.md',
      'plugins/installed_plugins.json',
      'plugins/known_marketplaces.json',
      'plugins/marketplaces/mp/.claude-plugin/marketplace.json',
      'settings.json',
    ]);
    expect(JSON.parse(files['plugins/installed_plugins.json']).plugins['p@mp'][0].installPath).toBe('/home/dev/.claude/plugins/cache/mp/p/1.0');
    const known = JSON.parse(files['plugins/known_marketplaces.json']);
    expect(Object.keys(known)).toEqual(['mp']);
    expect(known.mp.installLocation).toBe('/home/dev/.claude/plugins/marketplaces/mp');
    expect(JSON.parse(files['settings.json'])).toEqual({ enabledPlugins: { 'p@mp': true } });
    expect(plan.skipped).toEqual(['plugin gone@mp: not installed']);
    expect(plan.mcpServers).toEqual({ web: { type: 'http', url: 'https://x' } });
  });

  it('a marketplace source outside the marketplace is not followed', () => {
    const c = path.join(host, '.claude');
    const install = path.join(c, 'plugins', 'cache', 'mp', 'p', '1');
    write(path.join(install, 'f'), '');
    const market = path.join(c, 'plugins', 'marketplaces', 'mp');
    write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'p', source: './../../../../..' }] }));
    write(path.join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@mp': [{ installPath: install }] } }));
    write(path.join(c, 'plugins', 'known_marketplaces.json'), JSON.stringify({ mp: { installLocation: market } }));
    write(path.join(c, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@mp': true } }));
    expect(planClaudeConfig(c, '/h/.claude', null).dirs.map(d => d.rel)).toEqual(['plugins/cache/mp/p/1']);
  });

  it('a plugin folder or marketplace source that is a symlink out of ~/.claude/plugins is left out', () => {
    const c = path.join(host, '.claude');
    const secret = path.join(host, 'secret');
    write(path.join(secret, 'id_rsa'), 'KEY');
    const market = path.join(c, 'plugins', 'marketplaces', 'mp');
    write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'p', source: './plugin' }, { name: 'q', source: './plugin' }] }));
    fs.symlinkSync(secret, path.join(market, 'plugin'));
    const okInstall = path.join(c, 'plugins', 'cache', 'mp', 'q', '1');
    write(path.join(okInstall, 'f'), '');
    fs.mkdirSync(path.join(c, 'plugins', 'cache', 'mp', 'p'), { recursive: true });
    const badInstall = path.join(c, 'plugins', 'cache', 'mp', 'p', '1');
    fs.symlinkSync(secret, badInstall);
    write(path.join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@mp': [{ installPath: badInstall }], 'q@mp': [{ installPath: okInstall }] } }));
    write(path.join(c, 'plugins', 'known_marketplaces.json'), JSON.stringify({ mp: { installLocation: market } }));
    write(path.join(c, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@mp': true, 'q@mp': true } }));
    const plan = planClaudeConfig(c, '/h/.claude', null);
    expect(plan.dirs.map(d => d.rel)).toEqual(['plugins/cache/mp/q/1']);
    expect(plan.skipped).toEqual(['plugin p@mp: its folder leads outside ~/.claude/plugins']);
  });

  it('merges MCP servers into ~/.claude.json, leaving other keys and servers alone', () => {
    const merged = mergeMcpServers(JSON.stringify({ oauthAccount: 1, mcpServers: { chrome: { a: 1 } } }), { web: { url: 'u' } });
    expect(JSON.parse(merged!)).toEqual({ oauthAccount: 1, mcpServers: { chrome: { a: 1 }, web: { url: 'u' } } });
    expect(mergeMcpServers(merged, { web: { url: 'u' } })).toBeNull();
    expect(mergeMcpServers('not json', { web: {} })).toBeNull();
    expect(JSON.parse(mergeMcpServers(null, { web: {} })!)).toEqual({ mcpServers: { web: {} } });
  });

  it('parses the plugin stamps', () => {
    expect([...parseStamps('a/b\tsha\n\nbad\nc\t\n')]).toEqual([['a/b', 'sha'], ['c', '']]);
  });
});
