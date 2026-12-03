// Preset host halves (docs/specs/preset-host-half.md): `<name>.host.sh` runs on this computer, never
// in the container, and what it leaves in $KUNJ_HOST_OUT is delivered as private files in the
// sandbox user's home. Used for credentials minted from the user's own login (aws).
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContainerBackend } from './backend';
import { Blueprint } from './blueprint';
import { tarEntries } from './image';
import { Preset, presetEnv } from './presets';
import { pidRegistry } from './pidregistry';

export const HOST_HALF_TIMEOUT_MS = 60_000;
/** The file in $KUNJ_HOST_OUT that asks for another run; never delivered. */
export const REFRESH_FILE = '.kunj-refresh';
/** How long before an expiry time a refresh runs. */
export const REFRESH_MARGIN_MS = 10 * 60_000;
/** No refresh more often than this, whatever a host half asks. */
export const MIN_REFRESH_MS = 60_000;

/** A delivered path: relative, plain words, no `..`, no leading dot-dot or slash. */
const SAFE_PATH = /^(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const MAX_FILES = 32;
const MAX_BYTES = 1024 * 1024;

export interface HostFile { path: string; content: Buffer }

export interface HostHalfResult {
  name: string;
  files: HostFile[];
  /** When to run again, in ms from now; undefined: only at the next start */
  refreshInMs?: number;
  /** Why it produced nothing (exit status, timeout, a refused file) */
  error?: string;
}

/**
 * `.kunj-refresh` holds seconds until the next run, or an ISO time at which what the host half made
 * expires (the run then comes REFRESH_MARGIN_MS before it, or half way when that is sooner).
 */
export function parseRefresh(text: string, now: number = Date.now()): number | undefined {
  const t = text.trim();
  if (!t) return undefined;
  if (/^[0-9]+$/.test(t)) return Math.max(MIN_REFRESH_MS, Number(t) * 1000);
  const at = Date.parse(t);
  if (Number.isNaN(at)) return undefined;
  const left = at - now;
  return Math.max(MIN_REFRESH_MS, left > 2 * REFRESH_MARGIN_MS ? left - REFRESH_MARGIN_MS : Math.floor(left / 2));
}

/** The regular files under `dir`, relative; a symlink, a device or an unsafe name is refused. */
export function collectOutput(dir: string): { files: HostFile[]; refresh?: string } {
  const files: HostFile[] = [];
  let refresh: string | undefined;
  let bytes = 0;
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (r === REFRESH_FILE && entry.isFile()) {
        refresh = fs.readFileSync(path.join(dir, r), 'utf8');
        continue;
      }
      if (!SAFE_PATH.test(r)) throw new Error(`refused ${JSON.stringify(r)}: use letters, digits, ., _ and - only`);
      if (entry.isDirectory()) {
        walk(r);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(path.join(dir, r));
        bytes += content.length;
        if (files.length >= MAX_FILES || bytes > MAX_BYTES) throw new Error(`more than ${MAX_FILES} files or ${MAX_BYTES} bytes`);
        files.push({ path: r, content });
      } else {
        throw new Error(`refused ${r}: only regular files are delivered`);
      }
    }
  };
  walk('');
  return { files, ...(refresh !== undefined ? { refresh } : {}) };
}

/** The last non-empty line of a host half's stderr, for the warning. */
function lastLine(text: string): string {
  return text.trim().split('\n').filter(l => l.trim()).pop()?.trim().slice(0, 300) ?? '';
}

/** Runs one host half in a fresh 0700 directory and collects what it wrote; never throws. */
export async function runHostHalf(
  preset: Preset,
  value: Blueprint['tools'][string],
  user: string,
  containerHome: string,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; now?: number } = {}
): Promise<HostHalfResult> {
  const name = preset.name;
  if (!preset.hostPath) return { name, files: [] };
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-host-'));
  fs.chmodSync(out, 0o700);
  try {
    const env = { ...(opts.env ?? process.env), ...presetEnv(name, value, user), KUNJ_CONTAINER_HOME: containerHome, KUNJ_HOST_OUT: out };
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>(resolve => {
      // Its own process group, so a timeout kills what it started too (a hung `aws` would otherwise
      // keep the stderr pipe open)
      const child = spawn('/bin/sh', [preset.hostPath!], { cwd: out, env, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
      let err = '';
      let done = false;
      const finish = (code: number | null, text: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, stderr: text });
      };
      child.stderr!.on('data', (c: Buffer) => { if (err.length < 64 * 1024) err += c.toString('utf8'); });
      const timer = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        finish(null, `${err}\ntimed out after ${(opts.timeoutMs ?? HOST_HALF_TIMEOUT_MS) / 1000}s`);
      }, opts.timeoutMs ?? HOST_HALF_TIMEOUT_MS);
      child.on('error', e => finish(-1, e.message));
      child.on('close', c => finish(c, err));
    });
    if (code !== 0) return { name, files: [], error: lastLine(stderr) || `exit ${code}` };
    const { files, refresh } = collectOutput(out);
    const refreshInMs = refresh !== undefined ? parseRefresh(refresh, opts.now) : undefined;
    return { name, files, ...(refreshInMs !== undefined ? { refreshInMs } : {}) };
  } catch (err) {
    return { name, files: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

// Extracted into a staging directory in the home, then each file renamed into place: a reader such
// as credential_process never sees a half-written file. umask 077: files 0600, directories 0700.
// $1 is the staging prefix; the names come from collectOutput (SAFE_PATH), one per line.
export const DELIVER_SCRIPT =
  'umask 077 && t=$(mktemp -d "$HOME/.kunj-host.XXXXXX") && tar -mxf - -C "$t" && ' +
  '(cd "$t" && find . -type f | while IFS= read -r f; do mkdir -p "$HOME/$(dirname "$f")" && mv -f "$f" "$HOME/$f" || exit 1; done); ' +
  'r=$?; rm -rf "$t"; exit $r';

/** The sandbox user's home in the container. */
export async function containerHomeOf(backend: ContainerBackend, id: string, user: string): Promise<string> {
  const r = await backend.exec(id, ['sh', '-c', 'printf %s "$HOME"'], { user: user || undefined });
  return r.stdout.trim() || '/root';
}

export async function deliverHostFiles(backend: ContainerBackend, id: string, user: string, files: HostFile[]): Promise<void> {
  if (!files.length) return;
  const tar = tarEntries(files.map(f => ({ path: f.path, content: f.content, mode: 0o600 })));
  const r = await backend.exec(id, ['sh', '-c', DELIVER_SCRIPT], { user: user || undefined, stdin: tar });
  if (r.exitCode !== 0) throw new Error(`delivering into the container failed (exit ${r.exitCode})`);
}

export interface HostPresetsResult {
  /** "<preset>: <path>" for each delivered file, relative to the home */
  delivered: string[];
  /** The soonest refresh any host half asked for */
  refreshInMs?: number;
  failed: string[];
}

/** Runs every preset's host half and delivers the files; a failure is a warning, never a throw. */
export async function runHostPresets(
  backend: ContainerBackend,
  id: string,
  user: string,
  presets: Preset[],
  tools: Blueprint['tools'],
  warn: (msg: string) => void,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; now?: number } = {}
): Promise<HostPresetsResult> {
  const result: HostPresetsResult = { delivered: [], failed: [] };
  const halves = presets.filter(p => p.hostPath);
  if (!halves.length) return result;
  const home = await containerHomeOf(backend, id, user);
  for (const p of halves) {
    const r = await runHostHalf(p, tools[p.name] ?? true, user, home, opts);
    if (r.error) {
      warn(`preset ${p.name}: the host half failed, so the container has no fresh ${p.name} files: ${r.error}`);
      result.failed.push(p.name);
    } else {
      try {
        await deliverHostFiles(backend, id, user, r.files);
        result.delivered.push(...r.files.map(f => `${p.name}: ${f.path}`));
      } catch (err) {
        warn(`preset ${p.name}: ${err instanceof Error ? err.message : String(err)}`);
        result.failed.push(p.name);
      }
    }
    // A failed run is retried at the interval it asked for last time, or in MIN_REFRESH_MS * 5
    const next = r.refreshInMs ?? (r.error ? 5 * MIN_REFRESH_MS : undefined);
    if (next !== undefined) result.refreshInMs = Math.min(result.refreshInMs ?? Infinity, next);
  }
  return result;
}

// ---------------------------------------------------------------------
// the refresher registry (`kunj ct refresh --watch`)
// ---------------------------------------------------------------------

export interface RefresherRecord { pid: number; container: string }

export function refreshersFile(): string {
  return path.join(os.homedir(), '.kunj', 'container-refreshers.json');
}

const registry = pidRegistry<RefresherRecord>(refreshersFile, (r: any): r is RefresherRecord => typeof r.container === 'string');

export function updateRefreshers(change: (records: RefresherRecord[]) => RefresherRecord[], file: string = refreshersFile()): RefresherRecord[] {
  return registry.update(change, file);
}

/** The pid of a live refresher for `container` (other than `exceptPid`), if one is registered. */
export function refresherFor(container: string, file: string = refreshersFile(), exceptPid?: number): number | undefined {
  return registry.read(file).find(r => r.container === container && r.pid !== exceptPid)?.pid;
}
