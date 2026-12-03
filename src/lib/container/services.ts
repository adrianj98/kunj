// Sidecar services (Postgres, Redis, ...) for a branch container: one container per service on the
// branch's own network, reachable from the branch container by the service's name. Declared in the
// blueprint, container.services or the devcontainer's compose file. A service image comes from the
// branch, so it gets nothing from the host: no env but its own, no mounts but its named volumes, no
// added capabilities, no published ports.
import { ContainerBackend, ContainerInfo, ContainerSpec, ExecTimeoutError, Labels, isImageRef } from './backend';
import { ContainerError } from './errors';
import { createHash } from 'crypto';
import { ContainerNames, LABEL, dockerSafe, labelsFor, optionsLabel } from './names';

export interface ServiceSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  command?: string[];
  port?: number;
  healthcheck?: string;
  /** { volumeName: containerPath }; named volumes only, one per branch */
  volumes: Record<string, string>;
  dependsOn: string[];
  /** docker run --memory, e.g. 512m (MEMORY_LIMIT); none by default */
  memory?: string;
  /** false: no listener on the branch container's localhost:<port> (localPortsEnv); on by default */
  localhost?: boolean;
  /** One container per repository per Docker host, joined to every branch network (docs/specs/shared-services.md) */
  shared?: true;
}

/** A docker memory size (512m, 2g, 1.5GiB): digits and a unit, so it can never become an option. */
export const MEMORY_LIMIT = /^[0-9]+(\.[0-9]+)?[kmgtp]?i?b?$/i;

/** container.pidsLimit when unset: high enough for any build, low enough to stop a fork bomb */
export const DEFAULT_PIDS_LIMIT = 4096;

/** container.pidsLimit as a number of processes; 0 means no limit, anything invalid the default. */
export function pidsLimitOf(cfg: { pidsLimit?: unknown } | undefined): number {
  const v = cfg?.pidsLimit;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : DEFAULT_PIDS_LIMIT;
}

/** The most processes the network helper runs (socat tunnels and the port poll): its own, not container.pidsLimit */
export const HELPER_PIDS_LIMIT = 512;

export const SERVICE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYS = new Set(['image', 'env', 'command', 'port', 'healthcheck', 'volumes', 'dependsOn', 'memory', 'localhost', 'shared']);

export const HEALTH_TIMEOUT_MS = 120_000;
export const HEALTH_INTERVAL_MS = 2_000;
const PROBE_TIMEOUT_MS = 10_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(x => typeof x === 'string');
}

function validPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

/** `{ name: { image, env?, command?, port?, healthcheck?, volumes?, dependsOn?, memory? } }`; throws on anything else. */
export function parseServices(raw: unknown, source: string): ServiceSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) throw new ContainerError(`${source}: services must be an object of name: { image, ... }, e.g. {"postgres": {"image": "postgres:16"}}.`);
  const services: ServiceSpec[] = [];
  for (const [name, def] of Object.entries(raw)) {
    const where = `${source}: services.${name}`;
    if (!SERVICE_NAME.test(name)) throw new ContainerError(`${where}: a service name may only use a-z, 0-9 and -.`);
    if (!isRecord(def)) throw new ContainerError(`${where} must be an object with at least an image, e.g. {"image": "redis:7"}.`);
    const unknown = Object.keys(def).filter(k => !KEYS.has(k));
    if (unknown.length) throw new ContainerError(`${where}: unsupported keys ${unknown.sort().join(', ')}. A service may set image, env, command, port, healthcheck, volumes, dependsOn, memory, localhost, shared.`);
    if (typeof def.image !== 'string' || !def.image.trim()) throw new ContainerError(`${where}: image is required, e.g. "image": "postgres:16".`);
    if (!isImageRef(def.image.trim())) throw new ContainerError(`${where}: image "${def.image}" is not a valid image reference.`);

    const env: Record<string, string> = {};
    if (def.env !== undefined) {
      if (!isRecord(def.env)) throw new ContainerError(`${where}: env must be an object of NAME: value.`);
      for (const [k, v] of Object.entries(def.env)) {
        if (!ENV_NAME.test(k)) throw new ContainerError(`${where}: env.${k} is not a valid variable name; use letters, digits and _, not starting with a digit.`);
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new ContainerError(`${where}: env.${k} must be a string.`);
        env[k] = String(v);
      }
    }
    if (def.command !== undefined && (!isStringArray(def.command) || def.command.length === 0)) {
      throw new ContainerError(`${where}: command must be a non-empty array of strings, e.g. ["redis-server", "--appendonly", "yes"].`);
    }
    if (def.port !== undefined && !validPort(def.port)) throw new ContainerError(`${where}: port must be a number from 1 to 65535.`);
    if (def.healthcheck !== undefined && (typeof def.healthcheck !== 'string' || !def.healthcheck.trim())) {
      throw new ContainerError(`${where}: healthcheck must be a shell command string, e.g. "pg_isready".`);
    }

    const volumes: Record<string, string> = {};
    if (def.volumes !== undefined) {
      if (!isRecord(def.volumes)) throw new ContainerError(`${where}: volumes must be an object of volumeName: containerPath, e.g. {"pgdata": "/var/lib/postgresql/data"}.`);
      for (const [vol, target] of Object.entries(def.volumes)) {
        // Nothing from the host: a path where the volume name goes would be a bind mount
        if (/^[/.~]/.test(vol) || vol.includes('/')) throw new ContainerError(`${where}: volumes.${vol}: host paths are not allowed, only named volumes (a plain name such as pgdata).`);
        if (!VOLUME_NAME.test(vol)) throw new ContainerError(`${where}: volumes.${vol} is not a valid volume name.`);
        if (typeof target !== 'string' || !target.startsWith('/')) throw new ContainerError(`${where}: volumes.${vol} must be an absolute path in the container, e.g. "/data".`);
        volumes[vol] = target;
      }
    }
    if (def.memory !== undefined && (typeof def.memory !== 'string' || !MEMORY_LIMIT.test(def.memory) || /^0+(\.0+)?[a-z]*$/i.test(def.memory))) {
      throw new ContainerError(`${where}: memory must be a size such as "512m" or "2g".`);
    }
    if (def.localhost !== undefined && typeof def.localhost !== 'boolean') throw new ContainerError(`${where}: localhost must be true or false.`);
    // true: fully shared data, every branch sees the same; other sharing modes would be named values
    if (def.shared !== undefined && typeof def.shared !== 'boolean') throw new ContainerError(`${where}: shared must be true or false.`);
    if (def.dependsOn !== undefined && !isStringArray(def.dependsOn)) throw new ContainerError(`${where}: dependsOn must be an array of service names, e.g. ["postgres"].`);

    services.push({
      name,
      image: def.image.trim(),
      env,
      ...(def.command ? { command: def.command as string[] } : {}),
      ...(def.port !== undefined ? { port: def.port as number } : {}),
      ...(def.healthcheck ? { healthcheck: def.healthcheck as string } : {}),
      ...(def.localhost === false ? { localhost: false } : {}),
      ...(def.shared === true ? { shared: true as const } : {}),
      volumes,
      dependsOn: (def.dependsOn as string[] | undefined) ?? [],
      ...(def.memory !== undefined ? { memory: def.memory as string } : {}),
    });
  }
  return services;
}

// ---------------------------------------------------------------------------------------------
// Compose import

// Keys that would give a branch-controlled image host powers or host data, or that change how the
// service runs but are not supported; reported when dropped
const DROPPED_KEYS = [
  'build', 'privileged', 'cap_add', 'network_mode', 'devices', 'pid', 'ipc', 'security_opt',
  'volumes_from', 'userns_mode', 'cgroup_parent', 'env_file', 'extra_hosts', 'sysctls', 'runtime',
  'entrypoint', 'user', 'working_dir', 'tmpfs',
];

/** `${NAME:-default}` and `${NAME-default}` become the default; any other `${...}` is null (never read from the host). */
function substituteDefaults(value: string): string | null {
  let unresolved = false;
  const out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:?-([^}]*))?\}/g, (_m, _name, dflt, text) => {
    if (dflt === undefined) {
      unresolved = true;
      return '';
    }
    return text;
  });
  return unresolved || /\$\{/.test(out) ? null : out.replace(/\$\$/g, '$');
}

/** Shell-like split of a compose string command: whitespace separates, quotes group. */
export function splitWords(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < text.length) {
      word += text[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || word) words.push(word);
      word = '';
      has = false;
    } else {
      word += c;
    }
  }
  if (has || word) words.push(word);
  return words;
}

function shellWord(s: string): string {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function composeHealthcheck(hc: unknown): string | undefined {
  if (!isRecord(hc) || hc.disable === true) return undefined;
  const test = hc.test;
  if (typeof test === 'string') return test.trim() || undefined;
  if (!isStringArray(test) || test.length === 0) return undefined;
  if (test[0] === 'NONE') return undefined;
  if (test[0] === 'CMD-SHELL') return test.slice(1).join(' ') || undefined;
  if (test[0] === 'CMD') return test.slice(1).map(shellWord).join(' ') || undefined;
  return test.map(shellWord).join(' ');
}

function firstPort(svc: Record<string, unknown>): number | undefined {
  for (const p of Array.isArray(svc.ports) ? svc.ports : []) {
    const target = isRecord(p) ? Number(p.target) : parseInt(String(p).split(':').pop() ?? '', 10);
    if (validPort(target)) return target;
  }
  for (const e of Array.isArray(svc.expose) ? svc.expose : []) {
    const port = parseInt(String(e), 10);
    if (validPort(port)) return port;
  }
  return undefined;
}

/**
 * Services from `docker compose config --format json` output, without the devcontainer's own
 * service. `dropped` lists what was left out (`<service>.<key>`), for one warning.
 */
export function servicesFromCompose(config: any, excludeService?: string): { services: ServiceSpec[]; dropped: string[] } {
  const services: ServiceSpec[] = [];
  const dropped: string[] = [];
  const all = isRecord(config) && isRecord(config.services) ? config.services : {};
  for (const [name, raw] of Object.entries(all)) {
    if (name === excludeService) continue;
    if (!isRecord(raw)) continue;
    if (!SERVICE_NAME.test(name)) {
      dropped.push(`${name} (invalid name)`);
      continue;
    }
    const image = typeof raw.image === 'string' ? substituteDefaults(raw.image) : null;
    if (!image) {
      dropped.push(`${name} (no image${raw.build !== undefined ? '; build is not supported' : ''})`);
      continue;
    }
    if (!isImageRef(image)) {
      dropped.push(`${name} (invalid image "${image}")`);
      continue;
    }
    for (const key of DROPPED_KEYS) if (raw[key] !== undefined) dropped.push(`${name}.${key}`);

    const env: Record<string, string> = {};
    const environment = isRecord(raw.environment) ? raw.environment : {};
    for (const [k, v] of Object.entries(environment)) {
      const value = v === null || v === undefined ? null : substituteDefaults(String(v));
      if (value === null || !ENV_NAME.test(k)) dropped.push(`${name}.environment.${k}`);
      else env[k] = value;
    }

    let command: string[] | undefined;
    if (isStringArray(raw.command) && raw.command.length) command = raw.command;
    else if (typeof raw.command === 'string' && raw.command.trim()) command = splitWords(raw.command);

    const volumes: Record<string, string> = {};
    for (const v of Array.isArray(raw.volumes) ? raw.volumes : []) {
      if (isRecord(v) && v.type === 'volume' && typeof v.source === 'string' && VOLUME_NAME.test(v.source) && typeof v.target === 'string' && v.target.startsWith('/')) {
        volumes[v.source] = v.target;
      } else {
        const target = isRecord(v) ? v.target : v;
        dropped.push(`${name}.volumes ${String(target)}${isRecord(v) && v.type === 'bind' ? ' (host bind mount)' : ''}`);
      }
    }
    if (Array.isArray(raw.ports) && raw.ports.some(p => !isRecord(p) || p.published !== undefined)) dropped.push(`${name}.ports (published)`);

    const deps = raw.depends_on;
    const dependsOn = (isRecord(deps) ? Object.keys(deps) : isStringArray(deps) ? deps : []).filter(d => d !== excludeService);
    const port = firstPort(raw);
    const healthcheck = composeHealthcheck(raw.healthcheck);
    services.push({
      name,
      image,
      env,
      ...(command ? { command } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(healthcheck ? { healthcheck } : {}),
      volumes,
      dependsOn,
    });
  }
  // A dependency on a service left out above would fail every start; it is left out too
  const kept = new Set(services.map(s => s.name));
  for (const svc of services) {
    const gone = svc.dependsOn.filter(d => !kept.has(d));
    for (const d of gone) dropped.push(`${svc.name}: depends_on ${d} (dropped)`);
    if (gone.length) svc.dependsOn = svc.dependsOn.filter(d => kept.has(d));
  }
  return { services, dropped };
}

/** One list by name; the first layer that names a service wins. */
export function mergeServices(...layers: ServiceSpec[][]): ServiceSpec[] {
  const byName = new Map<string, ServiceSpec>();
  for (const layer of layers) for (const svc of layer) if (!byName.has(svc.name)) byName.set(svc.name, svc);
  return [...byName.values()];
}

/** Dependencies first, otherwise in declaration order; an unknown dependency or a cycle throws. */
export function serviceOrder(services: ServiceSpec[]): ServiceSpec[] {
  const byName = new Map(services.map(s => [s.name, s]));
  for (const s of services) {
    for (const d of s.dependsOn) if (!byName.has(d)) throw new ContainerError(`Service ${s.name} depends on unknown service ${d}. Declare ${d} or remove it from dependsOn.`);
    for (const d of s.dependsOn) {
      if (s.shared && !byName.get(d)!.shared) throw new ContainerError(`Service ${s.name} is shared, so it cannot depend on ${d}, which is not: make ${d} shared too, or ${s.name} not shared.`);
    }
  }
  const ordered: ServiceSpec[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (s: ServiceSpec, path: string[]) => {
    const seen = state.get(s.name);
    if (seen === 'done') return;
    if (seen === 'visiting') throw new ContainerError(`Services have a dependency cycle: ${[...path.slice(path.indexOf(s.name)), s.name].join(' -> ')}. Remove one of these dependsOn entries.`);
    state.set(s.name, 'visiting');
    for (const d of s.dependsOn) visit(byName.get(d)!, [...path, s.name]);
    state.set(s.name, 'done');
    ordered.push(s);
  };
  for (const s of services) visit(s, []);
  return ordered;
}

// ---------------------------------------------------------------------------------------------
// Names, run spec, state

export function serviceNames(names: ContainerNames, svc: string): { container: string; volume: (v: string) => string } {
  const container = `${names.container}-svc-${svc}`;
  return { container, volume: (v: string) => `${container}-${v}` };
}

/** What a service records about itself in its kunj.options label (no env: values may be secrets). */
interface ServiceRecord {
  port?: number;
  healthcheck?: string;
  volumes: string[];
  dependsOn?: string[];
  /** Only when false (the default is on) */
  localhost?: false;
}

function serviceRecord(info: ContainerInfo): ServiceRecord {
  const r = optionsLabel(info.labels);
  return {
    port: r.port,
    healthcheck: r.healthcheck,
    volumes: Array.isArray(r.volumes) ? r.volumes : [],
    dependsOn: isStringArray(r.dependsOn) ? r.dependsOn : [],
    ...(r.localhost === false ? { localhost: false as const } : {}),
  };
}

/**
 * KUNJ_LOCAL_PORTS for the network helper: `<port>=<service>:<port>` for every service with a port
 * and localhost not false, so the branch container reaches it at localhost:<port> as on the laptop.
 * The first service wins a port two of them declare.
 */
export function localPortsEnv(services: Array<{ name: string; port?: number; localhost?: boolean }>): string {
  const seen = new Set<number>();
  const pairs: string[] = [];
  for (const s of services) {
    if (s.port === undefined || s.localhost === false || seen.has(s.port) || !SERVICE_NAME.test(s.name) || !validPort(s.port)) continue;
    seen.add(s.port);
    pairs.push(`${s.port}=${s.name}:${s.port}`);
  }
  return pairs.join(' ');
}

/** The services of a branch container as recorded in their labels, for localPortsEnv on a resume. */
export function recordedLocalServices(found: ContainerInfo[]): Array<{ name: string; port?: number; localhost?: boolean }> {
  return found.map(c => {
    const r = serviceRecord(c);
    return { name: c.labels[LABEL.service] ?? '', ...(r.port !== undefined ? { port: r.port } : {}), ...(r.localhost === false ? { localhost: false } : {}) };
  });
}

/** Resource limits of a service container besides its own `memory`: container.pidsLimit (0 = none). */
export interface ServiceLimits {
  pidsLimit?: number;
}

// ---------------------------------------------------------------------------------------------
// Shared services: one container per repository per Docker host, no branch label

export const SHARED_ROLE = 'shared';

/** The branch services and the shared ones; a branch service's dependsOn on a shared one is met before it starts. */
export function splitShared(services: ServiceSpec[]): { branch: ServiceSpec[]; shared: ServiceSpec[] } {
  const shared = services.filter(s => s.shared);
  const sharedNames = new Set(shared.map(s => s.name));
  const branch = services.filter(s => !s.shared).map(s => ({ ...s, dependsOn: s.dependsOn.filter(d => !sharedNames.has(d)) }));
  return { branch, shared };
}

export function sharedNames(repoName: string, repoId: string, svc: string): { container: string; network: string; volume: (v: string) => string } {
  const hash = createHash('sha1').update(repoId).digest('hex').slice(0, 6);
  const base = `kunj-${dockerSafe(repoName).slice(0, 30).replace(/[-.]+$/, '')}-shared`;
  const container = `${base}-${svc}-${hash}`;
  return { container, network: `${base}-${hash}-net`, volume: (v: string) => `${container}-${v}` };
}

function sharedLabels(repoId: string, extra: Labels): Labels {
  return { [LABEL.repo]: repoId, [LABEL.role]: SHARED_ROLE, ...extra };
}

/** A shared service's run spec: as a branch service's, on the repository's shared network, no branch label. */
export function sharedRunSpec(repoName: string, repoId: string, svc: ServiceSpec, kunjVersion = '', limits: ServiceLimits = {}): ContainerSpec {
  const sn = sharedNames(repoName, repoId, svc.name);
  const volumes = Object.entries(svc.volumes).map(([v, p]) => ({ name: sn.volume(v), path: p }));
  const record: ServiceRecord = {
    port: svc.port,
    healthcheck: svc.healthcheck,
    volumes: volumes.map(v => v.name),
    ...(svc.localhost === false ? { localhost: false as const } : {}),
  };
  return {
    name: sn.container,
    image: svc.image,
    labels: sharedLabels(repoId, { [LABEL.service]: svc.name, [LABEL.version]: kunjVersion, [LABEL.options]: JSON.stringify(record) }),
    env: { ...svc.env },
    network: sn.network,
    aliases: [svc.name],
    workdir: '',
    volumes,
    publish: [],
    ...(svc.memory ? { memory: svc.memory } : {}),
    ...(limits.pidsLimit ? { pidsLimit: limits.pidsLimit } : {}),
    init: false,
    command: svc.command ?? [],
  };
}

export async function listShared(backend: ContainerBackend, repoId: string): Promise<ContainerInfo[]> {
  return backend.list(sharedLabels(repoId, {}));
}

export interface SharedContext {
  repoName: string;
  repoId: string;
  /** The branch network the shared services join under their names */
  network: string;
  warn: (msg: string) => void;
  kunjVersion?: string;
  pidsLimit?: number;
  timeoutMs?: number;
  intervalMs?: number;
  /** Filled with each shared container this call joined to `network` for the first time */
  joined?: string[];
}

/**
 * Creates (or starts) each shared service and joins it to the branch network under its name. Never
 * removes or replaces one: other branches may be using it. Returns the services that newly joined.
 */
export async function ensureSharedServices(backend: ContainerBackend, shared: ServiceSpec[], ctx: SharedContext): Promise<ServiceSpec[]> {
  if (!shared.length) return [];
  const { network } = sharedNames(ctx.repoName, ctx.repoId, '');
  const netLabels = sharedLabels(ctx.repoId, ctx.kunjVersion ? { [LABEL.version]: ctx.kunjVersion } : {});
  if (!(await backend.listNetworks(sharedLabels(ctx.repoId, {}))).some(n => n.name === network)) {
    try {
      await backend.createNetwork(network, netLabels);
    } catch (err) {
      if (!/already exists/i.test(message(err))) throw err; // two starts at once
    }
  }
  const existing = new Map((await listShared(backend, ctx.repoId)).map(c => [c.name, c]));
  const joined: ServiceSpec[] = [];
  for (const svc of serviceOrder(shared)) {
    const spec = sharedRunSpec(ctx.repoName, ctx.repoId, svc, ctx.kunjVersion, { pidsLimit: ctx.pidsLimit });
    let found = existing.get(spec.name);
    let id: string | null = null;
    if (!found) {
      for (const v of spec.volumes) {
        if (await backend.volumeExists(v.name)) continue;
        try {
          await backend.createVolume(v.name, sharedLabels(ctx.repoId, { [LABEL.service]: svc.name }));
        } catch (err) {
          if (!/already exists/i.test(message(err))) throw err;
        }
      }
      try {
        id = await backend.run(spec);
      } catch (err) {
        // Another start made it a moment ago: use that one
        found = (await listShared(backend, ctx.repoId)).find(c => c.name === spec.name);
        if (!found) throw err;
      }
    }
    if (found) {
      if (found.image !== svc.image) {
        ctx.warn(`Shared service ${svc.name} runs ${found.image}, not ${svc.image}: it is kept, other branches may use it (docker rm -f ${found.name} to replace it)`);
      }
      if (found.state !== 'running') {
        await backend.start(found.id);
        id = found.id;
      }
    }
    if (id) await waitHealthy(backend, id, svc, ctx);
    if (await backend.connectNetwork(ctx.network, spec.name, [svc.name])) {
      joined.push(svc);
      ctx.joined?.push(spec.name);
    }
  }
  return joined;
}

/** Takes every shared service of the repository off a branch network, before it is removed. Never fails. */
export async function disconnectShared(backend: ContainerBackend, repoId: string | undefined, network: string): Promise<void> {
  let shared: ContainerInfo[];
  try {
    shared = await backend.list(repoId ? sharedLabels(repoId, {}) : { [LABEL.role]: SHARED_ROLE });
  } catch {
    return;
  }
  for (const c of shared) {
    try {
      await backend.disconnectNetwork(network, c.name);
    } catch {
      // The network removal that follows says what is wrong
    }
  }
}

/** The run spec of one service: nothing from the host, on the branch network under its own name. */
export function serviceRunSpec(names: ContainerNames, repoId: string, branch: string, svc: ServiceSpec, kunjVersion = '', limits: ServiceLimits = {}): ContainerSpec {
  const sn = serviceNames(names, svc.name);
  const volumes = Object.entries(svc.volumes).map(([v, p]) => ({ name: sn.volume(v), path: p }));
  const record: ServiceRecord = {
    port: svc.port,
    healthcheck: svc.healthcheck,
    volumes: volumes.map(v => v.name),
    ...(svc.dependsOn.length ? { dependsOn: svc.dependsOn } : {}),
    ...(svc.localhost === false ? { localhost: false as const } : {}),
  };
  return {
    name: sn.container,
    image: svc.image,
    labels: labelsFor(repoId, branch, {
      [LABEL.role]: 'service',
      [LABEL.service]: svc.name,
      [LABEL.version]: kunjVersion,
      [LABEL.options]: JSON.stringify(record),
    }),
    env: { ...svc.env },
    network: names.network,
    aliases: [svc.name],
    workdir: '',
    volumes,
    publish: [],
    ...(svc.memory ? { memory: svc.memory } : {}),
    ...(limits.pidsLimit ? { pidsLimit: limits.pidsLimit } : {}),
    // The image's own entrypoint and init: database images expect to be PID 1
    init: false,
    command: svc.command ?? [],
  };
}

/** Whose services: the kunj.repo and kunj.branch labels of the branch container. */
export interface ServiceOwner {
  repoId: string;
  branch: string;
}

/**
 * The service containers of a branch container, among `all` (any listing that includes them). The
 * labels decide; the name prefix alone could match another branch whose name extends this one's.
 */
export function servicesOf(all: ContainerInfo[], containerName: string, owner?: ServiceOwner): ContainerInfo[] {
  const prefix = `${containerName}-svc-`;
  return all.filter(c =>
    c.labels[LABEL.role] === 'service' &&
    c.name.startsWith(prefix) &&
    (!owner || (c.labels[LABEL.repo] === owner.repoId && c.labels[LABEL.branch] === owner.branch)));
}

export async function findServices(backend: ContainerBackend, names: ContainerNames, owner: ServiceOwner): Promise<ContainerInfo[]> {
  return servicesOf(await backend.list(labelsFor(owner.repoId, owner.branch, { [LABEL.role]: 'service' })), names.container, owner);
}

export interface ServiceState {
  name: string;
  state: string;
  port: number | null;
}

export function describeServices(found: ContainerInfo[]): ServiceState[] {
  return found
    .map(c => ({ name: c.labels[LABEL.service] ?? c.name, state: c.state, port: serviceRecord(c).port ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function serviceStates(backend: ContainerBackend, names: ContainerNames, owner: ServiceOwner): Promise<ServiceState[]> {
  return describeServices(await findServices(backend, names, owner));
}

/** Containers and volumes to remove with the branch container. */
export function serviceRemoval(found: ContainerInfo[], keepVolumes: boolean): { containers: string[]; volumes: string[] } {
  return {
    containers: found.map(c => c.name),
    volumes: keepVolumes ? [] : found.flatMap(c => serviceRecord(c).volumes),
  };
}

// ---------------------------------------------------------------------------------------------
// Start

/**
 * Says which services are not running once the branch container is up. A service without a health
 * check is only started, so one that dies a moment later (a JVM that cannot get its heap) would
 * otherwise be listed as started. One listing; a failed listing says nothing.
 */
export async function warnStoppedServices(backend: ContainerBackend, names: ContainerNames, owner: ServiceOwner, warn: (msg: string) => void): Promise<void> {
  let states: ServiceState[];
  try {
    states = await serviceStates(backend, names, owner);
  } catch {
    return;
  }
  for (const s of states) {
    if (s.state !== 'running') warn(`Service ${s.name} is not running (${s.state}); see kunj ct logs ${owner.branch} ${s.name}`);
  }
}

export interface ServiceStartOptions {
  warn: (msg: string) => void;
  timeoutMs?: number;
  intervalMs?: number;
  kunjVersion?: string;
  /** container.pidsLimit for each service (0 or unset: none) */
  pidsLimit?: number;
  /** Remove and recreate existing service containers (volumes are kept) */
  recreate?: boolean;
  /** With recreate: a service no longer declared keeps its data volumes (`--keep-volumes`) */
  keepVolumes?: boolean;
  /** Filled as objects are created, so a caller can roll back after a failure part way */
  created?: { containers: string[]; volumes: string[] };
  /** Ids of the service containers this call started or created, so a caller can stop them after a failure */
  started?: string[];
}

function svcStub(name: string): ServiceSpec {
  return { name, image: '', env: {}, volumes: {}, dependsOn: [] };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Polls the health check; a service that is still not healthy after the timeout is a warning, not a failure. */
export async function waitHealthy(
  backend: ContainerBackend,
  id: string,
  svc: { name: string; healthcheck?: string },
  opts: Pick<ServiceStartOptions, 'warn' | 'timeoutMs' | 'intervalMs'>
): Promise<boolean> {
  if (!svc.healthcheck) return true;
  const timeoutMs = opts.timeoutMs ?? HEALTH_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? HEALTH_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await backend.exec(id, ['sh', '-c', svc.healthcheck], { timeoutMs: Math.min(PROBE_TIMEOUT_MS, Math.max(timeoutMs, 1)) });
      if (r.exitCode === 0) return true;
    } catch (err) {
      if (!(err instanceof ExecTimeoutError)) {
        opts.warn(`Service ${svc.name} is not running (${message(err)}); see kunj ct logs <branch> ${svc.name}`);
        return false;
      }
    }
    if (Date.now() >= deadline) {
      const secs = timeoutMs >= 1000 ? Math.round(timeoutMs / 1000) : timeoutMs / 1000;
      opts.warn(`Service ${svc.name} did not pass its health check within ${secs}s; continuing`);
      return false;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

/**
 * Creates (or starts) each service in dependency order and waits for its health check before the
 * next. Volumes that already exist and containers that already run are reused.
 */
export async function startServices(
  backend: ContainerBackend,
  names: ContainerNames,
  repoId: string,
  branch: string,
  services: ServiceSpec[],
  opts: ServiceStartOptions
): Promise<{ created: string[]; volumes: string[] }> {
  const created = { containers: [] as string[], volumes: [] as string[] };
  const track = (kind: 'containers' | 'volumes', name: string) => {
    created[kind].push(name);
    opts.created?.[kind].push(name);
  };
  const ordered = serviceOrder(services);
  if (services.length === 0 && !opts.recreate) return { created: [], volumes: [] };
  const existing = new Map((await findServices(backend, names, { repoId, branch })).map(c => [c.name, c]));
  if (opts.recreate) {
    // --rebuild (the user's explicit rebuild): a service no longer declared goes, with its data
    // volumes unless --keep-volumes, as `remove` does
    const declared = new Set(ordered.map(svc => serviceNames(names, svc.name).container));
    const undeclared = [...existing.values()].filter(c => !declared.has(c.name));
    if (undeclared.length) {
      const volumes = opts.keepVolumes ? [] : undeclared.flatMap(c => serviceRecord(c).volumes);
      await backend.remove({ containers: undeclared.map(c => c.name), ...(volumes.length ? { volumes } : {}) });
      for (const c of undeclared) {
        existing.delete(c.name);
        const own = serviceRecord(c).volumes;
        opts.warn(`Removed service ${c.labels[LABEL.service] ?? c.name}: it is no longer declared` +
          (!own.length
            ? ''
            : opts.keepVolumes
              ? `; its volumes are kept (${own.join(', ')}; docker volume rm them when you no longer need the data)`
              : `; its volumes were removed too (${own.join(', ')})`));
      }
    }
  }
  const volumeLabels: Labels = labelsFor(repoId, branch, { [LABEL.role]: 'service', ...(opts.kunjVersion ? { [LABEL.version]: opts.kunjVersion } : {}) });

  for (const svc of ordered) {
    const spec = serviceRunSpec(names, repoId, branch, svc, opts.kunjVersion, { pidsLimit: opts.pidsLimit });
    for (const v of spec.volumes) {
      if (await backend.volumeExists(v.name)) continue;
      await backend.createVolume(v.name, volumeLabels);
      track('volumes', v.name);
    }
    let id: string;
    const found = existing.get(spec.name);
    if (found && !opts.recreate) {
      // Already running (a resume): it passed its health check when it was started
      if (found.state === 'running') continue;
      await backend.start(found.id);
      id = found.id;
    } else {
      if (found) await backend.remove({ containers: [found.name] });
      // Listed before run: a run that creates the container but fails to start it leaves it behind
      track('containers', spec.name);
      id = await backend.run(spec);
    }
    opts.started?.push(id);
    await waitHealthy(backend, id, svc, opts);
  }
  return { created: created.containers, volumes: created.volumes };
}

/** Starts the stopped services among `found` (resume), dependencies first (as recorded in their labels). */
export async function resumeServices(
  backend: ContainerBackend,
  found: ContainerInfo[],
  opts: Pick<ServiceStartOptions, 'warn' | 'timeoutMs' | 'intervalMs' | 'started'>
): Promise<void> {
  const byName = new Map(found.map(c => [c.labels[LABEL.service] ?? c.name, c]));
  let ordered = found;
  try {
    const specs = [...byName].map(([name, c]) => ({
      ...svcStub(name),
      dependsOn: (serviceRecord(c).dependsOn ?? []).filter(d => byName.has(d)),
    }));
    ordered = serviceOrder(specs).map(s => byName.get(s.name)!);
  } catch {
    // A recorded cycle cannot happen (it was refused at start); keep the listing order if it does
  }
  for (const c of ordered) {
    if (c.state === 'running') continue;
    await backend.start(c.id);
    opts.started?.push(c.id);
    await waitHealthy(backend, c.id, { name: c.labels[LABEL.service] ?? c.name, healthcheck: serviceRecord(c).healthcheck }, opts);
  }
}

export async function stopServices(
  backend: ContainerBackend,
  names: ContainerNames,
  owner: ServiceOwner,
  warn: (m: string) => void = () => {}
): Promise<void> {
  for (const c of await findServices(backend, names, owner)) {
    if (c.state !== 'running') continue;
    try {
      await backend.stop(c.id);
    } catch (err) {
      warn(`Could not stop service ${c.labels[LABEL.service] ?? c.name}: ${message(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Resolution

export interface ComposeSource {
  path: string;
  text: string;
}

/**
 * Why kunj will not import a compose file, or null. `include` and `extends.file` make docker compose
 * read other files from the host (even with an empty project directory), so another project's
 * compose env could end up in a service this branch controls. The parsed document decides (an
 * explicit key, an alias key or an escaped key all read as `include` there); the text checks are a
 * backstop for anything a YAML parser and compose's might read differently.
 */
export function composeRefusal(text: string): string | null {
  // yaml.v3 (compose) ends comments and block scalars at NEL, LS and PS; the parsers and patterns
  // here do not, so a key could hide behind one. Control characters and a BOM past the start too.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/.test(text) || text.indexOf('\ufeff', 1) !== -1) {
    return 'control characters and Unicode line breaks are not supported';
  }
  // Unanchored, so flow style ({ extends: { file: ... } }) and JSON are caught as well as block style
  const key = (name: string) => new RegExp(`(^|[\\s{,\\-])["']?${name}["']?\\s*:`, 'm');
  if (key('include').test(text)) return 'include is not supported';
  // Conservative: any extends in a file that has a `file:` key anywhere (extends within the file is fine)
  if (key('extends').test(text) && key('file').test(text)) return 'extends with a file is not supported';
  // Keys the text checks above cannot read: compose decodes "\x69nclude" to include, an alias key
  // (*a :) is whatever its anchor says, and an explicit key (? include) can sit on its own line
  if (escapedKey(text)) return 'a double-quoted key with a backslash escape is not supported';
  if (/(^|[\s{,?])\*[^\s,[\]{}]+[ \t]+:/m.test(text)) return 'an alias as a key is not supported';
  if (/(^[ \t]*(-[ \t]+)*|[{,][ \t]*)\?([ \t]|$)/m.test(text)) return 'an explicit key (?) is not supported';
  return structuralRefusal(text);
}

// Tags compose itself uses in override files; any other (!!binary decodes to bytes) is refused
const COMPOSE_TAGS = new Set(['!reset', '!override']);

/** The parsed document: a top-level include, or an extends that is not a service name. Unparsable: refused. */
function structuralRefusal(text: string): string | null {
  // Loaded here: only a start that imports a compose file needs it
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const YAML = require('yaml') as typeof import('yaml');
  let value: unknown;
  try {
    const docs = YAML.parseAllDocuments(text, { merge: true });
    if (!Array.isArray(docs)) return 'it could not be parsed';
    if (docs.length > 1) return 'more than one YAML document is not supported';
    const doc = docs[0];
    if (!doc) return null;
    if (doc.errors.length) return `it could not be parsed (${doc.errors[0].message.split('\n')[0]})`;
    let tag: string | undefined;
    YAML.visit(doc, (_key, node) => {
      const t = (node as { tag?: string }).tag;
      if (t === 'tag:yaml.org,2002:binary') tag = '!!binary';
      else if (t && !COMPOSE_TAGS.has(t) && !t.startsWith('tag:yaml.org,2002:')) tag = t;
      return tag ? YAML.visit.BREAK : undefined;
    });
    if (tag) return `the YAML tag ${tag} is not supported`;
    value = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    return `it could not be parsed (${message(err).split('\n')[0]})`;
  }
  // Not a mapping: nothing to read files with (docker compose rejects it)
  if (!isRecord(value)) return null;
  if ('include' in value) return 'include is not supported';
  const services = isRecord(value.services) ? value.services : {};
  for (const svc of Object.values(services)) {
    if (!isRecord(svc)) continue;
    // Compose reads these files from the host; never let their contents reach a service
    for (const key of ['env_file', 'label_file']) if (key in svc) return `${key} is not supported`;
    if (!('extends' in svc)) continue;
    const ext = svc.extends;
    const plain = typeof ext === 'string' || (isRecord(ext) && Object.keys(ext).every(k => k === 'service'));
    if (!plain) return 'extends with a file is not supported';
  }
  return null;
}

/**
 * True when a double-quoted scalar in a key position (its closing quote followed by `:`, past any
 * whitespace and comments) contains a backslash. Each unescaped quote followed by a colon is paired
 * with the unescaped quote before it, so a stray quote elsewhere cannot shift the pairing. One pass.
 */
function escapedKey(text: string): boolean {
  let backslashes = 0;
  let lastQuote = -1;
  let lastBackslash = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      backslashes++;
      lastBackslash = i;
      continue;
    }
    const escaped = backslashes % 2 === 1;
    backslashes = 0;
    if (c !== '"' || escaped) continue;
    let j = i + 1;
    for (;;) {
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] !== '#') break;
      while (j < text.length && text[j] !== '\n') j++;
    }
    if (text[j] === ':' && lastQuote >= 0 && lastBackslash > lastQuote) return true;
    lastQuote = i;
  }
  return false;
}

/**
 * Blueprint services, then container.services, then the devcontainer's compose services (without
 * its own `service`), merged by name. Throws on an invalid definition or dependency graph.
 */
export async function resolveServices(
  backend: ContainerBackend,
  input: {
    blueprint?: ServiceSpec[];
    config?: unknown;
    compose?: ComposeSource[];
    devcontainerService?: string;
    warn: (msg: string) => void;
  }
): Promise<ServiceSpec[]> {
  const fromConfig = parseServices(input.config, 'container.services');
  const fromCompose: ServiceSpec[] = [];
  for (const file of input.compose ?? []) {
    const refused = composeRefusal(file.text);
    if (refused) {
      input.warn(`${file.path}: ${refused} by kunj's compose import; its services are not started`);
      continue;
    }
    let json: unknown;
    try {
      json = await backend.composeConfig(file.text);
    } catch (err) {
      input.warn(`${file.path}: could not read the compose file, its services are not started (${message(err)})`);
      continue;
    }
    const { services, dropped } = servicesFromCompose(json, input.devcontainerService);
    if (dropped.length) input.warn(`${file.path}: ignoring ${dropped.join(', ')}`);
    // A later compose file overrides an earlier one, as with docker compose -f a -f b
    fromCompose.unshift(...services);
  }
  const merged = mergeServices(input.blueprint ?? [], fromConfig, mergeServices(fromCompose));
  serviceOrder(merged);
  return merged;
}
