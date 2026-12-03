// The user's Claude Code configuration in a branch container (remote-parity.md G5,
// docs/specs/claude-config.md): CLAUDE.md, agents, commands, the safe part of settings.json, the enabled
// plugins and the user's MCP servers, copied on create and again on every start. Never hooks (they run
// host commands), settings env (it may hold tokens), MCP servers that name host paths or carry env or
// headers (credentials), nor anything outside ~/.claude.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { ContainerBackend } from './backend';
import { ContainerError } from './errors';
import { tarEntries } from './image';
import { READ_CLAUDE_CONFIG, WRITE_CLAUDE_CONFIG } from './mcpbridge';

/** settings.json keys that hold no host path, command or secret. */
export const SAFE_SETTINGS = [
  'model', 'permissions', 'enabledPlugins', 'theme', 'outputStyle', 'includeCoAuthoredBy',
  'alwaysThinkingEnabled', 'cleanupPeriodDays', 'spinnerTipsEnabled', 'autoUpdates',
];
const SMALL_ITEMS = ['CLAUDE.md', 'agents', 'commands'];
/** In the container's ~/.claude: `<path>\t<stamp>` per plugin folder kunj copied, so an unchanged one is not sent again. */
export const PLUGIN_STAMPS = 'plugins/.kunj-copied';
/** Host paths that mean nothing in a container */
const HOST_PATH = /(^|["'\s=:])(\/Users\/|\/Applications\/|\/opt\/homebrew\/|\/Volumes\/|\/private\/|~\/)/;

type Json = Record<string, unknown>;

function readJson(file: string): Json | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A folder to copy: `rel` under ~/.claude on both sides; `stamp` set for plugin folders (copied when it changed). */
export interface ClaudeDir {
  rel: string;
  host: string;
  stamp?: string;
}

export interface ClaudePlan {
  /** Folders and files to copy, relative to ~/.claude */
  dirs: ClaudeDir[];
  files: Array<{ rel: string; content: Buffer; mode: number }>;
  /** MCP servers for the container's ~/.claude.json */
  mcpServers: Json;
  /** What was left out, and why (shown on create) */
  skipped: string[];
}

/** The safe part of settings.json; enabledPlugins only lists the plugins that were copied. */
export function safeSettings(settings: Json, copiedPlugins: string[]): Json {
  const out: Json = {};
  for (const key of SAFE_SETTINGS) if (settings[key] !== undefined) out[key] = settings[key];
  if (isRecord(out.permissions)) {
    const { additionalDirectories: _dirs, ...rest } = out.permissions;
    out.permissions = rest;
  }
  if (out.enabledPlugins !== undefined) out.enabledPlugins = Object.fromEntries(copiedPlugins.map(k => [k, true]));
  return out;
}

const SECRET_WORD = /key|token|secret|passw|auth|bearer|credential/i;

/** A URL with userinfo or a query, or an argument naming a key, token, secret or password. */
export function carriesCredential(def: Json): boolean {
  if (typeof def.url === 'string') {
    try {
      const u = new URL(def.url);
      if (u.username || u.password || u.search) return true;
    } catch {
      return true;
    }
  }
  return Array.isArray(def.args) && def.args.some(a => typeof a === 'string' && SECRET_WORD.test(a));
}

/** The user's MCP servers a container can use: no host path, no env, no headers. */
export function containerMcpServers(claudeJson: Json | null): { servers: Json; skipped: string[] } {
  const servers: Json = {};
  const skipped: string[] = [];
  const all = claudeJson && isRecord(claudeJson.mcpServers) ? claudeJson.mcpServers : {};
  for (const [name, def] of Object.entries(all)) {
    if (!isRecord(def)) continue;
    if ((isRecord(def.env) && Object.keys(def.env).length) || (isRecord(def.headers) && Object.keys(def.headers).length)) {
      skipped.push(`MCP server ${name}: it has env or headers, which may hold credentials`);
    } else if (carriesCredential(def)) {
      skipped.push(`MCP server ${name}: its url or arguments look like they carry a credential`);
    } else if (HOST_PATH.test(JSON.stringify(def))) {
      skipped.push(`MCP server ${name}: it names a path on this computer`);
    } else {
      servers[name] = def;
    }
  }
  return { servers, skipped };
}

/** The real path of `p` when it is inside the real `root` (symlinks resolved), else null. */
function realInside(root: string, p: string): string | null {
  try {
    const r = fs.realpathSync(root);
    const real = fs.realpathSync(p);
    return real === r || under(r, real) ? real : null;
  } catch {
    return null;
  }
}

function under(parent: string, child: string): string | null {
  const rel = path.relative(parent, child);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}

/**
 * What to copy from `hostClaude` (~/.claude) to `containerClaude` (the container user's ~/.claude).
 * A plugin is copied with its installed folder, its marketplace's manifest and, when the manifest
 * points into the marketplace (`./plugin`), that folder; the index files are rewritten for the
 * container's paths. Claude Code refuses a plugin whose marketplace it does not know.
 */
export function planClaudeConfig(hostClaude: string, containerClaude: string, claudeJson: Json | null): ClaudePlan {
  const plan: ClaudePlan = { dirs: [], files: [], mcpServers: {}, skipped: [] };
  for (const item of SMALL_ITEMS) {
    const full = path.join(hostClaude, item);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) plan.dirs.push({ rel: item, host: full });
    else if (stat.isFile()) plan.files.push({ rel: item, content: fs.readFileSync(full), mode: stat.mode & 0o777 });
  }

  const settings = readJson(path.join(hostClaude, 'settings.json'));
  const installed = readJson(path.join(hostClaude, 'plugins', 'installed_plugins.json'));
  const known = readJson(path.join(hostClaude, 'plugins', 'known_marketplaces.json')) ?? {};
  const rewrite = (p: string) => path.posix.join(containerClaude, under(hostClaude, p)!);
  const plugins: Json = {};
  const marketplaces: Json = {};
  const copied: string[] = [];
  const enabled = settings && isRecord(settings.enabledPlugins) ? Object.entries(settings.enabledPlugins).filter(([, on]) => on === true).map(([k]) => k) : [];
  const installedPlugins = installed && isRecord(installed.plugins) ? installed.plugins : {};
  for (const key of enabled) {
    const [name, mp] = key.split('@');
    const raw = installedPlugins[key];
    const entries = (Array.isArray(raw) ? raw : [raw]).filter(isRecord).filter(e => typeof e.installPath === 'string');
    const market = isRecord(known[mp]) ? known[mp] : null;
    const location = market && typeof market.installLocation === 'string' ? market.installLocation : '';
    if (!name || !mp || !entries.length) {
      plan.skipped.push(`plugin ${key}: not installed`);
      continue;
    }
    const installRel = under(hostClaude, entries[0].installPath as string);
    const marketRel = location ? under(hostClaude, location) : null;
    if (!installRel || !marketRel) {
      plan.skipped.push(`plugin ${key}: it is installed or listed outside ~/.claude`);
      continue;
    }
    // A plugin is third-party content: a folder or manifest that is (or leads through) a symlink out
    // of ~/.claude/plugins would copy files of this computer into the container
    const pluginsRoot = path.join(hostClaude, 'plugins');
    const installReal = realInside(pluginsRoot, entries[0].installPath as string);
    const manifestFile = path.join(location, '.claude-plugin', 'marketplace.json');
    if (!installReal || !realInside(pluginsRoot, location) || (fs.existsSync(manifestFile) && !realInside(pluginsRoot, manifestFile))) {
      plan.skipped.push(`plugin ${key}: its folder leads outside ~/.claude/plugins`);
      continue;
    }
    plan.dirs.push({ rel: installRel, host: installReal, stamp: '' });
    const manifest = readJson(manifestFile);
    if (manifest) plan.files.push({ rel: `${marketRel}/.claude-plugin/marketplace.json`, content: fs.readFileSync(manifestFile), mode: 0o644 });
    const listed = manifest && Array.isArray(manifest.plugins) ? manifest.plugins.find(p => isRecord(p) && p.name === name) : undefined;
    const source = isRecord(listed) ? listed.source : undefined;
    if (typeof source === 'string' && source.startsWith('./')) {
      const inside = under(location, path.resolve(location, source));
      const real = inside ? realInside(location, path.join(location, inside)) : null;
      if (inside && real) plan.dirs.push({ rel: `${marketRel}/${inside}`, host: real, stamp: '' });
    }
    plugins[key] = entries.map(e => ({ ...e, installPath: rewrite(e.installPath as string) }));
    marketplaces[mp] = { ...market, installLocation: rewrite(location) };
    copied.push(key);
  }
  if (copied.length) {
    plan.files.push({ rel: 'plugins/installed_plugins.json', content: Buffer.from(JSON.stringify({ version: installed?.version ?? 2, plugins }, null, 2)), mode: 0o600 });
    plan.files.push({ rel: 'plugins/known_marketplaces.json', content: Buffer.from(JSON.stringify(marketplaces, null, 2)), mode: 0o600 });
  }
  if (settings) plan.files.push({ rel: 'settings.json', content: Buffer.from(JSON.stringify(safeSettings(settings, copied), null, 2) + '\n'), mode: 0o600 });

  const mcp = containerMcpServers(claudeJson);
  plan.mcpServers = mcp.servers;
  plan.skipped.push(...mcp.skipped);
  return plan;
}

/** The files of a folder, without .git, symlinks or anything but regular files. */
function walk(dir: string, rel: string, out: Array<{ path: string; content: Buffer; mode: number }>): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    if (name === '.git') continue;
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) walk(full, `${rel}/${name}`, out);
    else if (stat.isFile()) out.push({ path: `${rel}/${name}`, content: fs.readFileSync(full), mode: stat.mode & 0o777 });
  }
}

export function parseStamps(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) map.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return map;
}

/** Merges `servers` into ~/.claude.json's mcpServers; an entry already there under that name is replaced. */
export function mergeMcpServers(text: string | null, servers: Json): string | null {
  if (!Object.keys(servers).length) return null;
  let config: Json = {};
  if (text !== null && text.trim()) {
    try {
      const parsed = JSON.parse(text);
      if (!isRecord(parsed)) return null;
      config = parsed;
    } catch {
      return null; // not ours to repair; the MCP bridge step says so
    }
  }
  const existing = isRecord(config.mcpServers) ? config.mcpServers : {};
  const merged = { ...existing, ...servers };
  if (JSON.stringify(merged) === JSON.stringify(existing)) return null;
  return JSON.stringify({ ...config, mcpServers: merged }, null, 2) + '\n';
}

export interface ClaudeCopyResult {
  copied: string[];
  skipped: string[];
}

/**
 * Copies the plan into the container user's ~/.claude (as that user) and merges the MCP servers into
 * ~/.claude.json. Plugin folders whose stamp is unchanged are not sent again.
 */
export async function copyClaudeConfig(
  backend: ContainerBackend,
  id: string,
  user: string,
  opts: { hostHome?: string } = {}
): Promise<ClaudeCopyResult> {
  const hostHome = opts.hostHome ?? os.homedir();
  // Nothing configured on this computer: no exec at all
  if (!fs.existsSync(path.join(hostHome, '.claude')) && !fs.existsSync(path.join(hostHome, '.claude.json'))) return { copied: [], skipped: [] };
  const as = user || undefined;
  // The container user's home on the first line, then the plugin stamps
  const read = await backend.exec(id, ['sh', '-c', `printf '%s\\n' "$HOME"; cat "$HOME/.claude/${PLUGIN_STAMPS}" 2>/dev/null; true`], { user: as });
  const nl = read.stdout.indexOf('\n');
  const home = nl > 0 ? read.stdout.slice(0, nl) : '';
  if (read.exitCode !== 0 || !home.startsWith('/')) throw new ContainerError('Could not find the container user\'s home');
  const containerClaude = path.posix.join(home, '.claude');
  const plan = planClaudeConfig(path.join(hostHome, '.claude'), containerClaude, readJson(path.join(hostHome, '.claude.json')));
  const before = parseStamps(read.stdout.slice(nl + 1));
  const after = new Map(before);
  const files: Array<{ path: string; content: Buffer; mode: number }> = plan.files.map(f => ({ path: f.rel, content: f.content, mode: f.mode }));
  const copied = plan.files.map(f => f.rel);
  for (const d of plan.dirs) {
    const found: Array<{ path: string; content: Buffer; mode: number }> = [];
    walk(d.host, d.rel, found);
    if (d.stamp !== undefined) {
      // The stamp is the folder's content, so an edited plugin is sent again whatever its version
      const hash = crypto.createHash('sha256');
      for (const f of found) hash.update(`${f.path}\0${f.mode}\0`).update(f.content);
      const stamp = hash.digest('hex').slice(0, 16);
      if (before.get(d.rel) === stamp) continue;
      after.set(d.rel, stamp);
    }
    files.push(...found);
    copied.push(d.rel);
  }
  if ([...after].some(([k, v]) => before.get(k) !== v)) {
    files.push({ path: PLUGIN_STAMPS, content: Buffer.from([...after].map(([k, v]) => `${k}\t${v}`).join('\n') + '\n'), mode: 0o600 });
  }
  if (files.length) {
    const r = await backend.exec(id, ['sh', '-c', 'mkdir -p "$1" && tar -mxf - -C "$1"', 'sh', containerClaude], { user: as, stdin: tarEntries(files) });
    if (r.exitCode !== 0) throw new ContainerError(`Copying your Claude Code configuration into the container failed (exit ${r.exitCode})`);
  }
  if (Object.keys(plan.mcpServers).length) {
    const cfg = await backend.exec(id, ['sh', '-c', READ_CLAUDE_CONFIG], { user: as });
    const merged = mergeMcpServers(cfg.exitCode === 0 ? cfg.stdout : null, plan.mcpServers);
    if (merged !== null) {
      const stdin = new PassThrough();
      stdin.end(merged);
      const w = await backend.exec(id, ['sh', '-c', WRITE_CLAUDE_CONFIG], { user: as, stdin });
      if (w.exitCode !== 0) throw new ContainerError(`Could not write ~/.claude.json in the container (exit ${w.exitCode})`);
    }
    copied.push('~/.claude.json mcpServers');
  }
  return { copied, skipped: plan.skipped };
}
