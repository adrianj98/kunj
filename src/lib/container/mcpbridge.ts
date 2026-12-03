// Host MCP bridge: an MCP server that runs on the host (v1: a browser, Chrome DevTools MCP) made
// available to Claude Code in the container. The container cannot reach the host, so the host
// connects in: it keeps one `docker exec -i -u <user> … socat UNIX-LISTEN:/run/kunj-mcp/<name>.sock STDIO`
// open, and when a client connects (Claude Code's MCP entry runs `socat - UNIX-CONNECT:<sock>`) it
// starts the configured stdio server on the host and pipes the two together, line by line, through
// the request filter. One session at a time per server (socat without fork shares one stdio): when
// either side ends, both are stopped and a new listener waits for the next session.
//
// The server runs on the host, outside the sandbox, so what the agent may ask of it is deny by
// default: only the tools in BROWSER_TOOLS, never an argument naming a host path, navigation only to
// allowed origins. tools/list replies are rewritten so the agent never sees the rest.
//
// Running bridges are recorded in ~/.kunj/container-bridges.json (dead pids pruned on read) so
// `kunj ct list` can show them and `kunj ct agent` does not start a second one.
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { ContainerBackend } from './backend';
import { ContainerError } from './errors';
import { pidRegistry } from './pidregistry';

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Origins navigate_page/new_page may open; unset: only the host ports forwarded for the container */
  allowOrigins?: string[];
  /** Set for the default browser: each session gets its own Chrome profile and TMPDIR in a temp
   * directory (downloads refused, else kept there), deleted when the session ends */
  throwawayProfile?: boolean;
}

/** The only server v1 bridges: a browser on the host. */
export const BROWSER_SERVER = 'chrome';

/**
 * The pinned chrome-devtools-mcp. BROWSER_TOOLS and BROWSER_TOOL_ARGS were checked against this
 * version's tool definitions (build/src/tools/*.js in its npm package). To bump it: `npm pack
 * chrome-devtools-mcp@<new>`, read the tools' names and schema keys, update both lists (never add a
 * tool or argument that names a host path), then change this constant.
 */
export const CHROME_DEVTOOLS_MCP = 'chrome-devtools-mcp@1.12.0';

// The performance and memory tools (trace and heap snapshot files) and file: navigations switched
// off; no usage statistics; no config file discovery, so a global cd4a config cannot switch them back
// on. Each session's own profile (throwawayProfile) replaces --isolated: an empty profile that also
// refuses downloads. Defence in depth only: the request filter below is what keeps host paths out.
const DEFAULT_BROWSER: McpServerConfig = {
  command: 'npx',
  args: ['-y', CHROME_DEVTOOLS_MCP, '--categoryPerformance=false', '--categoryMemory=false', '--fileNavigations=false', '--no-usage-statistics'],
  env: { CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1' },
  throwawayProfile: true,
};

/**
 * The tools the agent may call through the bridge and, for each, the arguments it may pass
 * (chrome-devtools-mcp 1.12.0; `pageId` is accepted on every tool, it selects a page). Everything else
 * is refused and hidden from tools/list: upload_file, take_heapsnapshot and the memory tools,
 * performance traces, lighthouse_audit, screencasts, extensions, PWAs, WebMCP and DevTools comments
 * read or write host files or reach beyond a page; the path arguments of the tools here
 * (take_screenshot/take_snapshot/evaluate_script filePath, evaluate_script sourcePath,
 * get_network_request requestFilePath/responseFilePath) are left out. Nested values are checked
 * once more by isPathKey.
 */
export const BROWSER_TOOL_ARGS: Readonly<Record<string, readonly string[]>> = {
  // pages and navigation
  list_pages: [],
  select_page: ['bringToFront'],
  // not isolatedContext: an off-the-record context may not inherit the profile's download block
  new_page: ['url', 'background', 'timeout'],
  navigate_page: ['type', 'url', 'ignoreCache', 'handleBeforeUnload', 'initScript', 'timeout'],
  close_page: [],
  wait_for: ['text', 'visible', 'timeout'],
  // input
  click: ['uid', 'dblClick', 'includeSnapshot'],
  hover: ['uid', 'includeSnapshot'],
  fill: ['uid', 'value', 'includeSnapshot'],
  fill_form: ['elements', 'includeSnapshot'],
  type_text: ['text', 'submitKey'],
  press_key: ['key', 'includeSnapshot'],
  drag: ['from_uid', 'to_uid', 'includeSnapshot'],
  handle_dialog: ['action', 'promptText'],
  // reading the page
  take_snapshot: ['verbose'],
  take_screenshot: ['format', 'quality', 'uid', 'fullPage'],
  evaluate_script: ['function', 'format', 'args', 'dialogAction', 'waitForStableDom', 'serviceWorkerId'],
  list_console_messages: ['pageSize', 'pageIdx', 'types', 'includePreservedMessages', 'includeStackTraces', 'serviceWorkerId'],
  get_console_message: ['msgid'],
  list_network_requests: ['pageSize', 'pageIdx', 'resourceTypes', 'includePreservedRequests'],
  get_network_request: ['reqid'],
  // emulation
  emulate: ['networkConditions', 'cpuThrottlingRate', 'geolocation', 'userAgent', 'colorScheme', 'forcedColors', 'prefersContrast', 'prefersReducedMotion', 'viewport', 'extraHttpHeaders'],
  resize_page: ['width', 'height'],
};
const ANY_TOOL_ARGS = ['pageId'];

export const BROWSER_TOOLS: readonly string[] = Object.keys(BROWSER_TOOL_ARGS);

function toolArgAllowed(tool: string, arg: string): boolean {
  return ANY_TOOL_ARGS.includes(arg) || (BROWSER_TOOL_ARGS[tool] ?? []).includes(arg);
}

/** JSON-RPC methods the container may send; responses (no method) and notifications/* also pass. */
const ALLOWED_METHODS = [
  'initialize', 'ping', 'tools/list', 'tools/call',
  'prompts/list', 'resources/list', 'resources/templates/list', 'logging/setLevel',
];

export const MCP_SOCKET_DIR = '/run/kunj-mcp';
// Both end up in a socat address or a path, where ',' ':' '/' matter: nothing but plain words
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/i;
const USER_NAME = /^[a-z_][a-z0-9_.-]*$/i;
// The tools that open a URL, and so are checked against the allowed origins
const NAVIGATING_TOOLS = ['navigate_page', 'new_page'];
/** A longer line from the container ends the session: the host does not buffer without bound. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** Output to the container that it is not reading; past this the session ends. */
export const MAX_BUFFERED_TO_CONTAINER = 8 * 1024 * 1024;
/** A longer line from the host server ends the session (screenshots come inline, so it is generous). */
export const MAX_SERVER_LINE_BYTES = 16 * 1024 * 1024;
/** A refusal the bridge writes itself is never longer than this; one that would be ends the session. */
export const MAX_REPLY_BYTES = 1024 * 1024;
/** Container-supplied text quoted in a refusal is cut to this many characters. */
const MAX_QUOTED = 100;
/** Requests whose replies are rewritten are remembered by id, at most this many (oldest dropped). */
const MAX_WATCHED = 1024;
const MAX_ID_LENGTH = 256;
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

const STATE_POLL_MS = 5000;
const RESTART_DELAY_MS = 500;
const MAX_RETRY_MS = 30000;
const SERVER_STOP_MS = 2000;

export function socketPath(name: string): string {
  return `${MCP_SOCKET_DIR}/${name}.sock`;
}

/** The container's Claude Code entry for a bridged server: a client of the bridge's socket. */
export function containerMcpEntry(name: string): { command: string; args: string[] } {
  return { command: 'socat', args: ['-', `UNIX-CONNECT:${socketPath(name)}`] };
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');
const isStringRecord = (v: unknown): v is Record<string, string> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string');

/**
 * The servers to bridge from `container.mcp` (host config only, never the blueprint). v1 bridges the
 * browser only: other names, and entries that are not valid, are reported to `warn` and skipped.
 * `chrome: {}` (or true) is Chrome DevTools MCP with an isolated profile.
 */
export function mcpServers(value: unknown, warn: (message: string) => void): Array<{ name: string; cfg: McpServerConfig }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const servers: Array<{ name: string; cfg: McpServerConfig }> = [];
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (name !== BROWSER_SERVER) {
      warn(`container.mcp.${name}: only the browser server "${BROWSER_SERVER}" is bridged for now; skipped`);
      continue;
    }
    const e = entry === true ? {} : entry;
    if (typeof e !== 'object' || e === null || Array.isArray(e)) {
      warn(`container.mcp.${name}: expected { command?, args?, env?, allowOrigins? }; skipped`);
      continue;
    }
    const raw = e as Record<string, unknown>;
    const custom = raw.command !== undefined;
    if (
      (custom && (typeof raw.command !== 'string' || !raw.command.trim())) ||
      (raw.args !== undefined && !isStringArray(raw.args)) ||
      (raw.env !== undefined && !isStringRecord(raw.env)) ||
      (raw.allowOrigins !== undefined && !isStringArray(raw.allowOrigins))
    ) {
      warn(`container.mcp.${name}: command must be a non-empty string, args and allowOrigins lists of strings, env strings; skipped`);
      continue;
    }
    if (!custom && raw.args !== undefined) {
      warn(
        `container.mcp.${name}.args replaces the default arguments: the pinned ${CHROME_DEVTOOLS_MCP}, its hardening flags ` +
          'and the throwaway profile (no downloads) are not added'
      );
    }
    servers.push({
      name,
      cfg: {
        command: custom ? (raw.command as string) : DEFAULT_BROWSER.command,
        args: (raw.args as string[] | undefined) ?? (custom ? [] : DEFAULT_BROWSER.args),
        env: { ...(custom ? {} : DEFAULT_BROWSER.env), ...((raw.env as Record<string, string> | undefined) ?? {}) },
        ...(raw.allowOrigins !== undefined ? { allowOrigins: raw.allowOrigins as string[] } : {}),
        ...(!custom && raw.args === undefined ? { throwawayProfile: true } : {}),
      },
    });
  }
  return servers;
}

/** The host server's environment: PATH and HOME, and what its config sets; never the forwarded container env. */
export function serverEnv(cfg: McpServerConfig, hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(hostEnv.PATH !== undefined ? { PATH: hostEnv.PATH } : {}),
    ...(hostEnv.HOME !== undefined ? { HOME: hostEnv.HOME } : {}),
    ...(cfg.env ?? {}),
  };
}

// ---------------------------------------------------------------------
// origins
// ---------------------------------------------------------------------

function effectivePort(u: URL): string {
  return u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
}

// `http://localhost:3000` names a port; `http://localhost` (and `http://localhost/`) does not
const EXPLICIT_PORT = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^/:?#@]*):\d+/i;

/**
 * Scheme and host must equal one of `allow`'s; an entry with a port allows only that port, one
 * without allows any port. Entries that are not URLs are ignored.
 */
export function originAllowed(url: string, allow: string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return allow.some(entry => {
    try {
      const a = new URL(entry);
      if (a.protocol !== target.protocol || a.hostname !== target.hostname) return false;
      return !EXPLICIT_PORT.test(entry) || effectivePort(a) === effectivePort(target);
    } catch {
      return false;
    }
  });
}

/** The default: http(s) to localhost or 127.0.0.1 on one of `ports` (the container's forwarded host ports). */
export function forwardedOriginAllowed(url: string, ports: number[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return (
    (target.protocol === 'http:' || target.protocol === 'https:') &&
    LOCAL_HOSTS.includes(target.hostname) &&
    ports.map(String).includes(effectivePort(target))
  );
}

// ---------------------------------------------------------------------
// request filter (container → host)
// ---------------------------------------------------------------------

/** filePath, sourcePath, outputDirPath, filePaths, path, dir ...: an argument that names a host file or directory. */
export function isPathKey(key: string): boolean {
  return /^(path|paths|file|files|dir|dirs|directory)$/i.test(key) || /[a-z0-9](Path|Paths|File|Files|Dir|Dirs|Directory)$/.test(key);
}

const MAX_DEPTH = 32;

/** The first path-like key anywhere in `value` (objects and arrays, recursively); too deep counts as one. */
function findPathKey(value: unknown, depth = 0): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (depth > MAX_DEPTH) return '(nested too deep)';
  if (Array.isArray(value)) {
    for (const v of value) {
      const k = findPathKey(v, depth + 1);
      if (k) return k;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(value)) {
    if (isPathKey(k)) return k;
    const nested = findPathKey(v, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

export interface RequestPolicy {
  /** Whether navigate_page/new_page may open `url` */
  allowOrigin(url: string): boolean;
  /** For the error message: what is allowed */
  describeOrigins(): string;
}

export function originPolicy(cfg: McpServerConfig, forwardedPorts: () => number[]): RequestPolicy {
  if (cfg.allowOrigins) {
    const list = cfg.allowOrigins;
    return { allowOrigin: url => originAllowed(url, list), describeOrigins: () => `allowOrigins: ${list.join(', ') || 'none'}` };
  }
  return {
    allowOrigin: url => forwardedOriginAllowed(url, forwardedPorts()),
    describeOrigins: () => {
      const ports = forwardedPorts();
      return ports.length
        ? `the container's forwarded ports on localhost: ${ports.join(', ')}`
        : "the container's forwarded ports, and none is forwarded";
    },
  };
}

/** Why a message must not reach the host server; undefined when it may. */
/** A JSON-RPC id the bridge accepts: a string of at most 256 characters or a safe integer. */
export function validId(id: unknown): boolean {
  return (typeof id === 'string' && id.length <= MAX_ID_LENGTH) || (typeof id === 'number' && Number.isSafeInteger(id));
}

/** Container-supplied text as quoted in a refusal: at most 100 characters. */
export function clip(text: string): string {
  return text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text;
}

function refusal(msg: unknown, policy: RequestPolicy): string | undefined {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return 'kunj: not a JSON-RPC message';
  const m = msg as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
  if ('id' in m && !validId(m.id)) return 'kunj: the id must be a string of at most 256 characters or a safe integer';
  if (m.method === undefined) return undefined; // a response to a request of the server's
  if (typeof m.method !== 'string') return 'kunj: not a JSON-RPC message';
  // The bridge answers the server's roots/list itself: the container's roots are not the host's
  if (m.method === 'notifications/roots/list_changed') return 'kunj: roots are not forwarded';
  if (m.method.startsWith('notifications/')) return undefined;
  if (!ALLOWED_METHODS.includes(m.method)) return `kunj: ${clip(m.method)} is not allowed through the bridge`;
  if (m.method !== 'tools/call') return undefined;

  const name = m.params?.name;
  if (typeof name !== 'string' || !BROWSER_TOOLS.includes(name)) {
    return `kunj: the tool ${typeof name === 'string' ? clip(name) : '(none)'} is not available through the bridge`;
  }
  const args = m.params?.arguments;
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return 'kunj: arguments must be an object';
  const unknownArg = Object.keys(args ?? {}).find(k => !toolArgAllowed(name, k));
  if (unknownArg) return `kunj: ${name} does not take ${clip(unknownArg)} through the bridge`;
  const key = findPathKey(args);
  if (key) return `kunj: the argument ${clip(key)} is not allowed through the bridge: the browser runs on the host, and host files are out of reach`;
  if (NAVIGATING_TOOLS.includes(name) && typeof args === 'object' && args !== null && 'url' in args) {
    const url = (args as { url: unknown }).url;
    if (typeof url !== 'string') return 'kunj: url must be a string';
    if (!policy.allowOrigin(url)) {
      return `kunj: ${clip(url)} is not allowed (${policy.describeOrigins()}); forward the port with kunj ct forward, or set container.mcp.${BROWSER_SERVER}.allowOrigins on the host`;
    }
  }
  return undefined;
}

function errorReply(id: unknown, message: string): object {
  return { jsonrpc: '2.0', id: validId(id) ? id : null, error: { code: -32602, message } };
}

export type Verdict = { pass: true; msg: any } | { pass: false; malformed?: true; reply?: string };

export const BATCH_REFUSAL = 'kunj: JSON-RPC batches are not accepted through the bridge';

/**
 * The filter for the container→host direction of the JSON-RPC stream, one line at a time: a request
 * that is refused is answered with a JSON-RPC error carrying its id and not passed on (a batch with one
 * error, id null, whatever it holds); a line that is
 * not a JSON-RPC message is dropped (fail closed).
 */
export function makeRequestFilter(policy: RequestPolicy): (line: string) => Verdict {
  return line => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return { pass: false, malformed: true };
    }
    // MCP's stdio transport has no batches: one fixed error, never one per element
    if (Array.isArray(msg)) return { pass: false, reply: JSON.stringify(errorReply(null, BATCH_REFUSAL)) };
    if (typeof msg !== 'object' || msg === null) return { pass: false, malformed: true };
    const reason = refusal(msg, policy);
    if (reason === undefined) return { pass: true, msg };
    const m = msg as { id?: unknown; method?: unknown };
    // A notification (no id) and a response (no method) get no reply
    return m.id === undefined || m.method === undefined ? { pass: false } : { pass: false, reply: JSON.stringify(errorReply(m.id, reason)) };
  };
}

/** Removes path-like properties from a JSON schema (its properties and required), recursively. */
function stripPathProperties(schema: unknown, depth = 0): unknown {
  if (depth > 32 || typeof schema !== 'object' || schema === null) return schema;
  if (Array.isArray(schema)) return schema.map(s => stripPathProperties(s, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'properties' && typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out[k] = Object.fromEntries(
        Object.entries(v).filter(([name]) => !isPathKey(name)).map(([name, s]) => [name, stripPathProperties(s, depth + 1)])
      );
    } else if (k === 'required' && Array.isArray(v)) {
      out[k] = v.filter(name => typeof name !== 'string' || !isPathKey(name));
    } else {
      out[k] = stripPathProperties(v, depth + 1);
    }
  }
  return out;
}

/** A tool's input schema with only the top-level arguments it may take, path-like ones removed below. */
function allowedSchema(tool: string, schema: unknown): unknown {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return schema;
  const s = schema as { properties?: unknown; required?: unknown };
  const properties =
    typeof s.properties === 'object' && s.properties !== null && !Array.isArray(s.properties)
      ? Object.fromEntries(Object.entries(s.properties).filter(([k]) => toolArgAllowed(tool, k)))
      : s.properties;
  const required = Array.isArray(s.required) ? s.required.filter(k => typeof k === 'string' && toolArgAllowed(tool, k)) : s.required;
  return stripPathProperties({ ...s, ...(properties !== undefined ? { properties } : {}), ...(required !== undefined ? { required } : {}) });
}

/** Whether a reply's result is a tool list (filtered whatever request it answers). */
function hasToolList(result: unknown): boolean {
  return typeof result === 'object' && result !== null && Array.isArray((result as { tools?: unknown }).tools);
}

/** A tools/list result with only BROWSER_TOOLS, each schema cut down to the arguments the bridge lets through. */
export function filterToolsList(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || !Array.isArray((result as { tools?: unknown }).tools)) return result;
  const tools = (result as { tools: unknown[] }).tools
    .filter((t): t is { name: string; inputSchema?: unknown } => !!t && typeof t === 'object' && BROWSER_TOOLS.includes((t as { name?: unknown }).name as string))
    .map(t => ({ ...t, ...(t.inputSchema !== undefined ? { inputSchema: allowedSchema(t.name, t.inputSchema) } : {}) }));
  return { ...result, tools };
}

/** What the agent is told about ports: the browser runs on the host, so localhost is the host's. */
export function portHint(forwards: Array<{ port: number; hostPort: number }>): string {
  const head = "This browser runs on the user's machine, not in your container: localhost in it is the host.";
  if (forwards.length === 0) {
    return `${head} No container port is forwarded to the host yet, so there is nothing it may open; the user can forward one with kunj ct forward <port>.`;
  }
  const map = forwards
    .slice()
    .sort((a, b) => a.port - b.port)
    .map(f => `container port ${f.port} is http://localhost:${f.hostPort}`)
    .join('; ');
  return `${head} Forwarded ports: ${map}. Open those host URLs, not the container's ports. Tools that read or write files are not available.`;
}

// ---------------------------------------------------------------------
// the container's Claude Code config
// ---------------------------------------------------------------------

/** ~/.claude.json with `mcpServers.<name>` set for each name, other keys and servers kept; null when nothing changes. */
export function mergeClaudeConfig(text: string | null, names: string[]): string | null {
  let config: Record<string, unknown> = {};
  if (text !== null && text.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ContainerError('~/.claude.json in the container is not valid JSON, so it was not changed. Fix or delete it (kunj ct shell), then run kunj ct agent again.');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ContainerError('~/.claude.json in the container is not a JSON object, so it was not changed. Fix or delete it (kunj ct shell), then run kunj ct agent again.');
    }
    config = parsed as Record<string, unknown>;
  }
  const existing = config.mcpServers;
  const servers: Record<string, unknown> = typeof existing === 'object' && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
  let changed = text === null || typeof existing !== 'object' || existing === null;
  for (const name of names) {
    const entry = containerMcpEntry(name);
    if (JSON.stringify(servers[name]) !== JSON.stringify(entry)) {
      servers[name] = entry;
      changed = true;
    }
  }
  if (!changed) return null;
  return JSON.stringify({ ...config, mcpServers: servers }, null, 2) + '\n';
}

export const READ_CLAUDE_CONFIG = 'f="$HOME/.claude.json"; [ -e "$f" ] || exit 3; cat "$f"';
// Written next to it and renamed, private like Claude Code's own
export const WRITE_CLAUDE_CONFIG = 'umask 077; f="$HOME/.claude.json"; t="$f.kunj.$$"; cat > "$t" && mv "$t" "$f"';

/**
 * Adds the bridged servers to the container user's ~/.claude.json (as that user, after READY and
 * the seed); idempotent, and an unchanged file is not rewritten.
 */
export async function installMcpConfig(backend: ContainerBackend, id: string, user: string, names: string[]): Promise<void> {
  const as = user || undefined;
  const read = await backend.exec(id, ['sh', '-c', READ_CLAUDE_CONFIG], { user: as });
  if (read.exitCode !== 0 && read.exitCode !== 3) throw new ContainerError(`Could not read ~/.claude.json in the container (exit ${read.exitCode})`);
  const merged = mergeClaudeConfig(read.exitCode === 3 ? null : read.stdout, names);
  if (merged === null) return;
  const stdin = new PassThrough();
  stdin.end(merged);
  const write = await backend.exec(id, ['sh', '-c', WRITE_CLAUDE_CONFIG], { user: as, stdin });
  if (write.exitCode !== 0) throw new ContainerError(`Could not write ~/.claude.json in the container (exit ${write.exitCode})`);
}

// ---------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------

export interface BridgeRecord {
  pid: number;
  container: string;
  name: string;
}

export function bridgesFile(): string {
  return path.join(os.homedir(), '.kunj', 'container-bridges.json');
}

const registry = pidRegistry<BridgeRecord>(bridgesFile, (r: any): r is BridgeRecord => typeof r.container === 'string' && typeof r.name === 'string');

/** The live bridges; entries of dead processes are pruned (and the file rewritten without them). */
export function readBridges(file: string = bridgesFile()): BridgeRecord[] {
  return registry.read(file);
}

export function writeBridges(records: BridgeRecord[], file: string = bridgesFile()): void {
  registry.write(records, file);
}

export function updateBridges(change: (records: BridgeRecord[]) => BridgeRecord[], file: string = bridgesFile()): BridgeRecord[] {
  return registry.update(change, file);
}

/** The pid of a live bridge for `container` (other than `exceptPid`), if one is registered. */
export function bridgeFor(container: string, file: string = bridgesFile(), exceptPid?: number): number | undefined {
  return readBridges(file).find(r => r.container === container && r.pid !== exceptPid)?.pid;
}

// ---------------------------------------------------------------------
// the bridge
// ---------------------------------------------------------------------

/**
 * Calls `onLine` with each complete line (without its '\n') of a byte stream; split on bytes, so
 * UTF-8 survives. A line growing past `maxBytes` calls `onOverflow` once and nothing more is read.
 */
function lineSplitter(onLine: (line: string) => void, maxBytes = Infinity, onOverflow: () => void = () => {}): { push(chunk: Buffer): void } {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let overflowed = false;
  const overflow = () => {
    overflowed = true;
    pending = [];
    onOverflow();
  };
  return {
    push(chunk) {
      if (overflowed) return;
      let start = 0;
      let i: number;
      while ((i = chunk.indexOf(0x0a, start)) !== -1) {
        if (pendingBytes + (i - start) > maxBytes) return overflow();
        pending.push(chunk.subarray(start, i));
        const line = Buffer.concat(pending).toString('utf8');
        pending = [];
        pendingBytes = 0;
        start = i + 1;
        onLine(line);
      }
      const rest = chunk.length - start;
      if (pendingBytes + rest > maxBytes) return overflow();
      if (rest > 0) {
        pending.push(chunk.subarray(start));
        pendingBytes += rest;
      }
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

// The only command run as root, with "$1" the user: the directory, owned by the user. Nothing is
// ever written into it as root. Exit 3: no socat; 4: the directory could not be made.
const PREPARE =
  `d=${MCP_SOCKET_DIR}; command -v socat >/dev/null || exit 3; [ -L "$d" ] && exit 4; ` +
  'mkdir -p "$d" && chown "$1" "$d" && chmod 700 "$d" || exit 4';

/** As the user, "$1" the server name: stops the listener in the pid file, only if it is that socat. */
export function stopCommand(name: string): string[] {
  const dir = MCP_SOCKET_DIR;
  return [
    'sh',
    '-c',
    `p="${dir}/$1.pid"; [ -f "$p" ] || exit 0; o=$(cat "$p"); rm -f "$p"; ` +
      'case "$o" in ""|*[!0-9]*) exit 0;; esac; ' +
      `grep -qaF "UNIX-LISTEN:${dir}/$1.sock," "/proc/$o/cmdline" 2>/dev/null && kill "$o" 2>/dev/null; exit 0`,
    'sh',
    name,
  ];
}

/** As the user: the listener, its pid in the pid file (sh execs socat, so the pid is socat's). */
export function listenCommand(name: string): string[] {
  return [
    'sh',
    '-c',
    `echo $$ > "${MCP_SOCKET_DIR}/$1.pid"; exec socat UNIX-LISTEN:"${MCP_SOCKET_DIR}/$1.sock",unlink-early,mode=600 STDIO`,
    'sh',
    name,
  ];
}

export interface BridgeOptions {
  /** The container user the socket and listener belong to; '' resolves it with `id -un` */
  user: string;
  signal: AbortSignal;
  spawn?: typeof childProcess.spawn;
  /** Where PATH and HOME for the host server come from (default process.env) */
  hostEnv?: NodeJS.ProcessEnv;
  /** The host ports forwarded for the container, read at each check: the default allowed origins */
  forwardedPorts?: () => number[];
  /** Appended to the instructions of the server's initialize result (the port map) */
  instructions?: () => string | undefined;
  log?: (message: string) => void;
  /** The clock for the refusal log's rate limit (default Date.now) */
  now?: () => number;
  restartDelayMs?: number;
  stateIntervalMs?: number;
  /** Output waiting for the container past which the session ends (default MAX_BUFFERED_TO_CONTAINER) */
  maxBufferedToContainer?: number;
}

/**
 * Bridges `cfg`'s stdio server into the container at /run/kunj-mcp/<name>.sock for one run of the
 * container: until `signal` aborts, the container is seen not running or restarted (its StartedAt
 * changed), or two state checks in a row fail.
 */
export async function runBridge(
  backend: ContainerBackend,
  containerId: string,
  name: string,
  cfg: McpServerConfig,
  opts: BridgeOptions,
): Promise<void> {
  if (!SERVER_NAME.test(name)) throw new ContainerError(`Invalid MCP server name "${name}" in container.mcp: use letters, digits, _ and -.`);
  if (opts.user && !USER_NAME.test(opts.user)) throw new ContainerError(`Invalid container user "${opts.user}".`);
  const { signal } = opts;
  const log = opts.log ?? (() => {});

  const run = await backend.containerRun(containerId);
  if (!run || run.state !== 'running') throw new ContainerError('The container is not running, so there is nothing to bridge to. Start it with kunj ct start.');

  let user = opts.user;
  if (!user) {
    const r = await backend.exec(containerId, ['id', '-un']);
    user = r.stdout.trim();
    if (r.exitCode !== 0 || !USER_NAME.test(user)) throw new ContainerError('Cannot tell which user the container runs as, so the MCP bridge was not started.');
  }

  const policy = originPolicy(cfg, opts.forwardedPorts ?? (() => []));
  const filter = makeRequestFilter(policy);
  const restartDelayMs = opts.restartDelayMs ?? RESTART_DELAY_MS;
  const stateIntervalMs = opts.stateIntervalMs ?? STATE_POLL_MS;
  const ctx: SessionContext = { backend, containerId, name, user, cfg, filter, opts, log, warnedMalformed: false, refusedLog: { last: -Infinity, suppressed: 0 } };
  let failedChecks = 0;
  // A listener only ends without a client when something is wrong: retry ever more slowly
  let retryMs = restartDelayMs;

  const onAbort = () => {
    backend.exec(containerId, stopCommand(name), { user }).catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort);
  try {
    while (!signal.aborted) {
      // Bound to the run it started in: a restarted container is a new run, and nothing is exec'd in
      // it before its own start has the firewall up again
      const now = await backend.containerRun(containerId);
      if (!now) {
        if (++failedChecks >= 2) return;
        await sleep(stateIntervalMs, signal);
        continue;
      }
      failedChecks = 0;
      if (now.state !== 'running' || now.startedAt !== run.startedAt) return;

      const prepared = await backend.exec(containerId, ['sh', '-c', PREPARE, 'sh', user], { user: 'root' });
      if (prepared.exitCode === 3) throw new ContainerError('socat is not installed in the container, and the MCP bridge needs it. Add it to the image (kunj\'s sandbox image has it), or remove container.mcp.');
      if (prepared.exitCode !== 0) throw new ContainerError(`Could not create ${MCP_SOCKET_DIR} in the container (exit ${prepared.exitCode})`);
      // A listener left by a bridge that died
      await backend.exec(containerId, stopCommand(name), { user });
      if (signal.aborted) break;

      const connected = await session(ctx);
      if (signal.aborted) break;
      if (connected) {
        retryMs = restartDelayMs;
        await sleep(restartDelayMs, signal);
      } else {
        await sleep(retryMs, signal);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface SessionContext {
  backend: ContainerBackend;
  containerId: string;
  name: string;
  user: string;
  cfg: McpServerConfig;
  filter: (line: string) => Verdict;
  opts: BridgeOptions;
  log: (message: string) => void;
  warnedMalformed: boolean;
  /** The "refused a request" line is logged at most once per REFUSED_LOG_MS; the rest are counted */
  refusedLog: { last: number; suppressed: number };
}

/**
 * A temp directory for one session of the default browser: a Chrome profile whose preferences refuse
 * downloads (and would keep any in its own directory), and the server's TMPDIR (large screenshots).
 * Removed when the session ends.
 */
export function makeThrowawayProfile(): { dir: string; profile: string; downloads: string; tmp: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-mcp-'));
  const profile = path.join(dir, 'profile');
  const downloads = path.join(dir, 'downloads');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.mkdirSync(downloads);
  fs.mkdirSync(tmp);
  const prefs = {
    download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: downloads },
    // DownloadRestrictions 3: block all downloads
    download_restrictions: 3,
  };
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify(prefs));
  return { dir, profile, downloads, tmp };
}

const REFUSED_LOG_MS = 1000;

/** A bounded insertion-ordered set of id keys: past `max` the oldest is dropped. */
function boundedKeys(max: number) {
  const keys = new Set<string>();
  return {
    has: (k: string) => keys.has(k),
    delete: (k: string) => keys.delete(k),
    add(k: string) {
      if (keys.size >= max) keys.delete(keys.values().next().value as string);
      keys.add(k);
    },
  };
}

/** One listener and, once a client sends a message that may pass, one server process. True when a client connected. */
async function session(ctx: SessionContext): Promise<boolean> {
  const { backend, containerId, name, user, cfg, filter, opts, log } = ctx;
  const spawn = opts.spawn ?? childProcess.spawn;
  const maxBuffered = opts.maxBufferedToContainer ?? MAX_BUFFERED_TO_CONTAINER;
  const toContainer = new PassThrough();
  const fromContainer = new PassThrough();
  const stderr = new PassThrough();
  // socat's own errors, kept (bounded) for the log when the listener fails
  let errText = '';
  stderr.on('data', (d: Buffer) => {
    if (errText.length < 2000) errText += d.toString();
  });

  let server: childProcess.ChildProcess | undefined;
  let serverExited: Promise<void> = Promise.resolve();
  let connected = false;
  let execDone = false;
  let ended = false;
  const idKey = (id: unknown) => JSON.stringify(id);
  // The container's requests in flight, by id: a second request under the same id is refused, so it
  // can never be taken for the first one's reply. Values: initialize gets the port hint.
  const inFlight = new Map<string, string>();
  // Requests of the server's that the bridge answered itself: the container's replies to them are dropped
  const answered = boundedKeys(MAX_WATCHED);
  // Ids of every request the server issued: a reply from the container to any other id is dropped, so
  // a reply cannot be forged ahead of the request (the server may issue an id after the reply arrived)
  const issued = boundedKeys(MAX_WATCHED);

  // The throwaway profile goes on every way out: the session's end, and the process exiting
  let profileDir: string | undefined;
  const removeProfile = () => {
    if (!profileDir) return;
    const dir = profileDir;
    profileDir = undefined;
    process.off('exit', removeProfile);
    try {
      // Chrome may still be writing as it exits
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      log(`MCP ${name}: could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const stopListener = () => {
    if (!execDone) backend.exec(containerId, stopCommand(name), { user }).catch(() => undefined);
  };
  const endSession = (why: string) => {
    if (ended) return;
    ended = true;
    log(`MCP ${name}: ${why}; session ended`);
    fromContainer.pause();
    server?.stdout?.pause();
    if (!toContainer.writableEnded) toContainer.end();
    stopListener();
  };

  // Reading from the container stops while either the server or the container is not keeping up
  const holds = new Set<'server' | 'container'>();
  const hold = (why: 'server' | 'container') => {
    holds.add(why);
    fromContainer.pause();
  };
  const release = (why: 'server' | 'container') => {
    holds.delete(why);
    if (!holds.size && !ended) fromContainer.resume();
  };

  // Everything to the container, the server's output and the bridge's own refusals alike
  const toClient = (line: string) => {
    if (ended || toContainer.writableEnded) return;
    if (!toContainer.write(line + '\n')) {
      if (toContainer.writableLength > maxBuffered) return endSession(`the container is not reading (over ${maxBuffered} bytes waiting)`);
      if (!holds.has('container')) {
        hold('container');
        server?.stdout?.pause();
        toContainer.once('drain', () => {
          release('container');
          if (!ended) server?.stdout?.resume();
        });
      }
    }
  };
  // A reply the bridge makes up itself: bounded, whatever the request held
  const reply = (text: string) => {
    if (Buffer.byteLength(text) > MAX_REPLY_BYTES) return endSession(`a refusal would be over ${MAX_REPLY_BYTES} bytes`);
    toClient(text);
  };

  const toServer = (line: string) => {
    const stdin = server?.stdin;
    if (stdin && !stdin.writableEnded && !stdin.write(line + '\n') && !holds.has('server')) {
      hold('server');
      stdin.once('drain', () => release('server'));
    }
  };

  // host → container: every tool list cut down to the allowlist, the port map added to initialize; the
  // server's roots/list is answered here (the container's roots mean nothing on the host)
  const onServerLine = (line: string) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return toClient(line); // not JSON: passed on as it is (the host server is trusted)
    }
    if (msg && typeof msg === 'object' && typeof msg.method === 'string' && msg.id !== undefined) issued.add(idKey(msg.id));
    if (msg && typeof msg === 'object' && msg.method === 'roots/list' && msg.id !== undefined) {
      answered.add(idKey(msg.id));
      return toServer(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [] } }));
    }
    if (msg && typeof msg === 'object' && msg.method === undefined && msg.id !== undefined) {
      const key = idKey(msg.id);
      const method = inFlight.get(key);
      // Any reply ends the request, an error as well as a result
      inFlight.delete(key);
      let changed = false;
      if (hasToolList(msg.result)) {
        // by shape, not by id: no reply can carry the unfiltered list
        msg.result = filterToolsList(msg.result);
        changed = true;
      }
      if (method === 'initialize' && msg.result && typeof msg.result === 'object') {
        const extra = opts.instructions?.();
        if (extra) {
          const own = typeof msg.result.instructions === 'string' && msg.result.instructions ? `${msg.result.instructions}\n\n` : '';
          msg.result.instructions = own + extra;
          changed = true;
        }
      }
      if (changed) line = JSON.stringify(msg);
    }
    toClient(line);
  };
  const fromServer = lineSplitter(
    line => {
      if (ended) return;
      try {
        onServerLine(line);
      } catch (err) {
        endSession(`could not pass on a reply: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    MAX_SERVER_LINE_BYTES,
    () => endSession(`a line from the server is longer than ${MAX_SERVER_LINE_BYTES} bytes`),
  );

  const startServer = () => {
    log(`MCP ${name}: client connected; starting ${cfg.command}`);
    let args = cfg.args ?? [];
    let env = serverEnv(cfg, opts.hostEnv ?? process.env);
    if (cfg.throwawayProfile) {
      const p = makeThrowawayProfile();
      profileDir = p.dir;
      process.on('exit', removeProfile);
      args = [...args, `--userDataDir=${p.profile}`];
      env = { ...env, TMPDIR: p.tmp };
    }
    const child = spawn(cfg.command, args, { stdio: ['pipe', 'pipe', 'inherit'], env });
    server = child;
    serverExited = new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.once('error', err => {
        log(`MCP ${name}: could not start ${cfg.command}: ${err.message}`);
        resolve();
      });
    });
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', (d: Buffer) => fromServer.push(d));
    // The server is gone: end the session, so socat closes the client's connection
    serverExited.then(() => {
      if (!toContainer.writableEnded) toContainer.end();
      // socat normally exits on that EOF; make sure the listener does not linger
      setTimeout(stopListener, SERVER_STOP_MS).unref();
    });
  };

  // container → host: through the request filter; the server starts on the first message that passes
  const onClientLine = (line: string) => {
    const verdict = filter(line);
    if (!verdict.pass) {
      if (verdict.malformed) {
        if (!ctx.warnedMalformed) log(`MCP ${name}: dropped a line from the container that is not a JSON-RPC message`);
        ctx.warnedMalformed = true;
      } else {
        const now = (opts.now ?? Date.now)();
        if (now - ctx.refusedLog.last >= REFUSED_LOG_MS) {
          const more = ctx.refusedLog.suppressed;
          log(`MCP ${name}: refused a request${more ? ` (${more} more refused since the last line)` : ''}`);
          ctx.refusedLog = { last: now, suppressed: 0 };
        } else {
          ctx.refusedLog.suppressed++;
        }
      }
      if (verdict.reply) reply(verdict.reply);
      return;
    }
    const msg = verdict.msg;
    if (msg.method === undefined) {
      // A reply to a request of the server's; never to one the bridge answered itself or one the server never issued
      const key = idKey(msg.id);
      if (answered.has(key) || !issued.has(key)) return;
      issued.delete(key);
    } else if (msg.id !== undefined) {
      const key = idKey(msg.id);
      if (inFlight.has(key)) {
        return reply(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'kunj: a request with this id is already in flight' } }));
      }
      // Bounded: a client that never gets (or never waits for) its replies cannot grow it
      if (inFlight.size >= MAX_WATCHED) inFlight.delete(inFlight.keys().next().value as string);
      inFlight.set(key, msg.method);
    }
    if (msg.method === 'initialize' && msg.params && typeof msg.params === 'object' && msg.params.capabilities && typeof msg.params.capabilities === 'object' && 'roots' in msg.params.capabilities) {
      // The container's roots are paths in the container; the server must not ask for them
      const { roots: _roots, ...capabilities } = msg.params.capabilities;
      line = JSON.stringify({ ...msg, params: { ...msg.params, capabilities } });
    }
    if (!server) startServer();
    toServer(line);
  };
  const fromClient = lineSplitter(
    line => {
      if (ended) return;
      try {
        onClientLine(line);
      } catch (err) {
        endSession(`could not handle a request: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    MAX_LINE_BYTES,
    () => endSession(`a line from the container is longer than ${MAX_LINE_BYTES} bytes`),
  );
  fromContainer.on('data', (chunk: Buffer) => {
    connected = true;
    fromClient.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  try {
    const r = await backend.exec(containerId, listenCommand(name), { user, stdin: toContainer, stdout: fromContainer, stderr });
    if (!connected && !opts.signal.aborted) {
      // container-supplied text: no control characters in the log line
      const detail = errText.trim().split('\n')[0].replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
      log(`MCP ${name}: listener ended without a client (exit ${r.exitCode})${detail ? `: ${detail}` : ''}`);
    }
  } catch (err) {
    log(`MCP ${name}: listener failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    execDone = true;
  }

  try {
    if (!toContainer.writableEnded) toContainer.end();
    const s = server as childProcess.ChildProcess | undefined;
    if (s && s.exitCode === null && s.signalCode === null) {
      s.stdin?.end();
      s.kill('SIGTERM');
      const killer = setTimeout(() => s.kill('SIGKILL'), SERVER_STOP_MS);
      await serverExited;
      clearTimeout(killer);
    }
  } finally {
    removeProfile();
  }
  if (connected) log(`MCP ${name}: session ended`);
  return connected;
}
