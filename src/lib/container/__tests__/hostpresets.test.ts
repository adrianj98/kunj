import { describe, it, expect, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { FakeBackend } from './fake-backend';
import {
  DELIVER_SCRIPT, MIN_REFRESH_MS, REFRESH_MARGIN_MS, collectOutput, parseRefresh, runHostHalf, runHostPresets,
} from '../hostpresets';
import { Preset, builtinPresetsDir, resolvePresets } from '../presets';
import { tarEntries } from '../image';

async function tarBuffer(entries: Array<{ path: string; content: string }>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of tarEntries(entries.map(e => ({ ...e, mode: 0o600 }))) as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

const posixOnly = process.platform === 'win32' ? it.skip : it;
const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-hp-test-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function preset(name: string, hostScript: string): Preset {
  const d = tmp();
  const hostPath = path.join(d, `${name}.host.sh`);
  fs.writeFileSync(hostPath, hostScript);
  return { name, path: path.join(d, `${name}.sh`), source: 'host', text: '', hash: 'x', hostPath };
}

/** Extracts a tar given as the string FakeBackend recorded, with the system tar. */
function untar(data: string): string {
  const d = tmp();
  const r = spawnSync('tar', ['-xf', '-', '-C', d], { input: Buffer.from(data, 'latin1') });
  expect(r.status).toBe(0);
  return d;
}

describe('parseRefresh', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  it('reads seconds, with a floor', () => {
    expect(parseRefresh('900', now)).toBe(900_000);
    expect(parseRefresh('5', now)).toBe(MIN_REFRESH_MS);
  });
  it('runs a margin before an expiry time, or half way when that is sooner', () => {
    expect(parseRefresh('2026-12-02T13:00:00Z', now)).toBe(3_600_000 - REFRESH_MARGIN_MS);
    expect(parseRefresh('2026-12-02T12:10:00+00:00', now)).toBe(300_000);
    expect(parseRefresh('2026-12-02T11:00:00Z', now)).toBe(MIN_REFRESH_MS);
  });
  it('ignores empty or unreadable text', () => {
    expect(parseRefresh('\n', now)).toBeUndefined();
    expect(parseRefresh('soon', now)).toBeUndefined();
  });
});

describe('collectOutput', () => {
  it('collects nested regular files and keeps the refresh file apart', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, '.aws', 'kunj'), { recursive: true });
    fs.writeFileSync(path.join(d, '.aws', 'kunj', 'config'), 'c');
    fs.writeFileSync(path.join(d, '.kunj-refresh'), '600');
    expect(collectOutput(d)).toEqual({ files: [{ path: '.aws/kunj/config', content: Buffer.from('c') }], refresh: '600' });
  });
  posixOnly('refuses a symlink and a name with a space', () => {
    const d = tmp();
    fs.symlinkSync('/etc/passwd', path.join(d, 'link'));
    expect(() => collectOutput(d)).toThrow(/only regular files/);
    const e = tmp();
    fs.writeFileSync(path.join(e, 'a b'), 'x');
    expect(() => collectOutput(e)).toThrow(/refused "a b"/);
  });
});

describe('runHostHalf', () => {
  posixOnly('runs the script with the tool env in a private directory and collects what it wrote', async () => {
    const p = preset('demo', [
      'set -eu',
      'mkdir -p "$KUNJ_HOST_OUT/.demo"',
      'printf "%s|%s|%s|%s" "$KUNJ_TOOL_NAME" "$KUNJ_TOOL_VERSION" "$KUNJ_TOOL_USER" "$KUNJ_CONTAINER_HOME" > "$KUNJ_HOST_OUT/.demo/out"',
      'stat -f %Lp "$KUNJ_HOST_OUT" 2>/dev/null > "$KUNJ_HOST_OUT/.demo/mode" || stat -c %a "$KUNJ_HOST_OUT" > "$KUNJ_HOST_OUT/.demo/mode"',
      'echo 120 > "$KUNJ_HOST_OUT/.kunj-refresh"',
    ].join('\n'));
    const r = await runHostHalf(p, 'prof', 'dev', '/home/dev');
    expect(r.error).toBeUndefined();
    expect(r.refreshInMs).toBe(120_000);
    const byPath = Object.fromEntries(r.files.map(f => [f.path, f.content.toString().trim()]));
    expect(byPath['.demo/out']).toBe('demo|prof|dev|/home/dev');
    expect(byPath['.demo/mode']).toBe('700');
  });

  posixOnly('reports the last stderr line of a failure and delivers nothing', async () => {
    const p = preset('demo', 'echo noise >&2\necho "run aws sso login" >&2\ntouch "$KUNJ_HOST_OUT/x"\nexit 3');
    expect(await runHostHalf(p, true, 'dev', '/home/dev')).toEqual({ name: 'demo', files: [], error: 'run aws sso login' });
  });

  posixOnly('kills a host half that runs too long', async () => {
    const p = preset('demo', 'sleep 5');
    const r = await runHostHalf(p, true, 'dev', '/home/dev', { timeoutMs: 200 });
    expect(r.error).toMatch(/timed out/);
  });
});

describe('runHostPresets', () => {
  posixOnly('delivers through the deliver script on stdin, never in argv, and warns about a failure', async () => {
    const backend = new FakeBackend();
    backend.execResults.set('sh -c printf %s "$HOME"', { exitCode: 0, stdout: '/home/dev' });
    const good = preset('good', 'mkdir -p "$KUNJ_HOST_OUT/.g" && printf SECRET > "$KUNJ_HOST_OUT/.g/key" && echo 300 > "$KUNJ_HOST_OUT/.kunj-refresh"');
    const bad = preset('bad', 'echo "no login" >&2; exit 1');
    const warnings: string[] = [];
    const r = await runHostPresets(backend, 'c1', 'dev', [bad, good], { good: true, bad: true }, w => warnings.push(w));
    expect(r).toEqual({ delivered: ['good: .g/key'], failed: ['bad'], refreshInMs: 300_000 });
    expect(warnings).toEqual(['preset bad: the host half failed, so the container has no fresh bad files: no login']);
    const execs = backend.callsOf('exec');
    const deliver = execs.find(c => (c[1] as string[])[2] === DELIVER_SCRIPT)!;
    expect(deliver[2]).toMatchObject({ user: 'dev' });
    expect(JSON.stringify(execs.map(c => c[1]))).not.toContain('SECRET');
    const out = untar(backend.stdinData.find(d => d !== undefined)!);
    expect(fs.readFileSync(path.join(out, '.g', 'key'), 'utf8')).toBe('SECRET');
  });

  it('does nothing, not even an exec, without a host half', async () => {
    const backend = new FakeBackend();
    const p: Preset = { name: 'node', path: '/x/node.sh', source: 'builtin', text: '', hash: 'x' };
    expect(await runHostPresets(backend, 'c1', 'dev', [p], { node: '24' }, () => undefined)).toEqual({ delivered: [], failed: [] });
    expect(backend.callsOf('exec')).toEqual([]);
  });
});

describe('DELIVER_SCRIPT', () => {
  posixOnly('puts each file in place as 0600 in 0700 folders and leaves no staging folder', async () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, '.aws', 'kunj'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aws', 'kunj', 'config'), 'old');
    const tar = await tarBuffer([{ path: '.aws/kunj/config', content: 'new' }, { path: '.x/y/z.json', content: '{}' }]);
    const r = spawnSync('sh', ['-c', DELIVER_SCRIPT], { input: tar, env: { ...process.env, HOME: home } });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(home, '.aws', 'kunj', 'config'), 'utf8')).toBe('new');
    expect(fs.statSync(path.join(home, '.x', 'y', 'z.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, '.x', 'y')).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(home).filter(n => n.startsWith('.kunj-host'))).toEqual([]);
  });
});

describe('resolvePresets and host halves', () => {
  it('takes a host half from ~/.kunj/presets and the built-in aws one, never from the repository', async () => {
    const repo = tmp();
    const global = tmp();
    fs.mkdirSync(path.join(repo, '.kunj', 'presets'), { recursive: true });
    fs.mkdirSync(path.join(global, 'presets'));
    fs.writeFileSync(path.join(repo, '.kunj', 'presets', 'evil.sh'), 'kunj_done 1');
    fs.writeFileSync(path.join(repo, '.kunj', 'presets', 'evil.host.sh'), 'rm -rf ~');
    fs.writeFileSync(path.join(global, 'presets', 'mine.sh'), 'kunj_done 1');
    fs.writeFileSync(path.join(global, 'presets', 'mine.host.sh'), 'true');
    const warnings: string[] = [];
    const found = await resolvePresets(['evil', 'mine', 'aws'], { repoRoot: repo, globalKunjDir: global, warn: w => warnings.push(w) });
    expect(found.map(p => [p.name, p.hostPath])).toEqual([
      ['evil', undefined],
      ['mine', path.join(global, 'presets', 'mine.host.sh')],
      ['aws', path.join(builtinPresetsDir(), 'aws.host.sh')],
    ]);
    expect(warnings).toEqual([expect.stringMatching(/^Ignoring .*evil\.host\.sh: a preset's host half runs on this computer/)]);
  });

  it('leaves the hash alone when only the host half changes', async () => {
    const global = tmp();
    fs.mkdirSync(path.join(global, 'presets'));
    fs.writeFileSync(path.join(global, 'presets', 'mine.sh'), 'kunj_done 1');
    const before = (await resolvePresets(['mine'], { globalKunjDir: global }))[0].hash;
    fs.writeFileSync(path.join(global, 'presets', 'mine.host.sh'), 'true');
    expect((await resolvePresets(['mine'], { globalKunjDir: global }))[0].hash).toBe(before);
  });
});

describe('aws.host.sh', () => {
  /** A fake `aws` on PATH: export-credentials prints `creds`, or fails when it is empty. */
  function fakeAws(creds: string, region = 'eu-west-1'): NodeJS.ProcessEnv {
    const bin = tmp();
    fs.writeFileSync(path.join(bin, 'aws'), [
      '#!/bin/sh',
      'case "$1 $2" in',
      `  "configure export-credentials") ${creds ? `cat <<'J'\n${creds}\nJ\n` : 'echo "Error loading SSO Token: expired" >&2; exit 255'} ;;`,
      `  "configure get") echo ${region} ;;`,
      'esac',
    ].join('\n'), { mode: 0o755 });
    return { ...process.env, PATH: `${bin}:/usr/bin:/bin` };
  }
  const awsPreset = (): Preset => ({ name: 'aws', path: '', source: 'builtin', text: '', hash: 'x', hostPath: path.join(builtinPresetsDir(), 'aws.host.sh') });

  posixOnly('writes the credentials, a config reading them for default and the profile, and the expiry', async () => {
    const creds = '{\n    "Version": 1,\n    "AccessKeyId": "AKIA",\n    "SecretAccessKey": "s",\n    "SessionToken": "t",\n    "Expiration": "2026-12-02T13:00:00+00:00"\n}';
    const now = Date.parse('2026-12-02T12:00:00Z');
    const r = await runHostHalf(awsPreset(), 'dev-admin', 'dev', '/home/dev', { env: fakeAws(creds), now });
    expect(r.error).toBeUndefined();
    const byPath = Object.fromEntries(r.files.map(f => [f.path, f.content.toString()]));
    expect(Object.keys(byPath).sort()).toEqual(['.aws/kunj/config', '.aws/kunj/dev-admin.json']);
    expect(JSON.parse(byPath['.aws/kunj/dev-admin.json']).AccessKeyId).toBe('AKIA');
    expect(byPath['.aws/kunj/config']).toBe([
      '[default]', 'region = eu-west-1', 'credential_process = cat /home/dev/.aws/kunj/dev-admin.json', '',
      '[profile dev-admin]', 'region = eu-west-1', 'credential_process = cat /home/dev/.aws/kunj/dev-admin.json', '', '',
    ].join('\n'));
    expect(r.refreshInMs).toBe(3_600_000 - REFRESH_MARGIN_MS);
  });

  posixOnly('says to log in when the session expired', async () => {
    const r = await runHostHalf(awsPreset(), 'dev-admin', 'dev', '/home/dev', { env: fakeAws('') });
    expect(r.error).toBe('aws: no credentials for profile dev-admin; run: aws sso login --profile dev-admin');
  });

  posixOnly('refuses a profile that is not a plain word', async () => {
    const r = await runHostHalf(awsPreset(), 'a;b', 'dev', '/home/dev', { env: fakeAws('{}') });
    expect(r.error).toBe("aws: invalid profile 'a;b'");
  });
});
