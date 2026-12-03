// `kunj ct prune`: what kunj left behind in Docker for one repository, and its removal.
//
// Removes branch containers whose branch is gone from origin (or that have been stopped longer than
// container.pruneAfterDays) when their remove guard is clean; orphans (helpers, services and
// networks labelled for a branch that has no main container; such volumes only with --force);
// leftover snapshot-build containers; snapshot images of another blueprint hash, and of the current one
// when no container uses them and they are older than container.snapshotPruneDays (they rebuild on
// demand); and kunj-sandbox / kunj-nethelper / kunj-sandbox-dind tags other than the current ones. Every rule fails safe: origin unreachable -> no branch is gone, a branch the clone never
// saw on origin -> not gone, hash unknown -> every snapshot is kept, an image in use or a guard that
// cannot run -> kept. The guard runs again at removal time.

import { execFile } from 'child_process';
import { ContainerBackend, ContainerInfo, LabelledObject } from './backend';
import { ContainerNames, LABEL, isMain, namesOfContainer, optionsLabel } from './names';
import { RemoveGuard, describeGuard } from './env';
import { inspectForRemove, removeContainer } from './lifecycle';
import { SHARED_ROLE, disconnectShared } from './services';
import { NETHELPER_IMAGE, SANDBOX_IMAGE } from './image';
import { SNAPSHOT_REPO } from './blueprint';
import { DIND_IMAGE } from './dind';
import { forwardsFile, updateForwards } from './autoforward';
import { nonInteractiveEnv } from './seed';

export interface PrunePlan {
  containers: Array<{
    branch: string;
    names: ContainerNames;
    reason: 'branch-gone' | 'age' | 'snapshot-leftover';
    /** The container's image, for the container-delete hooks */
    image: string;
    /** The recorded user the guard runs as */
    user: string;
    guard?: RemoveGuard;
    /** Why it stays despite the reason: the guard's problems, or why the guard could not run */
    kept?: string;
  }>;
  orphans: PruneOrphan[];
  /** Image tags to remove */
  images: string[];
  /** Why each tag in `images` goes (same keys) */
  imageReasons?: Record<string, string>;
  /** The images' size (each image once, whatever its number of tags) */
  bytes: number;
  /** What the plan could not decide, e.g. origin unreachable */
  warnings: string[];
}

export interface PruneOrphan {
  kind: 'container' | 'volume' | 'network';
  name: string;
  /** Why it stays: a volume can hold unpushed work and has no guard, so it goes only with --force */
  kept?: string;
}

export const KEPT_VOLUME = 'volume without a container; use --force to remove';

export interface PruneContext {
  repoId: string;
  repoName: string;
  /** Where `git ls-remote --heads origin` runs */
  cwd: string;
  kunjVersion: string;
  /** container.allowPrivileged, for the remove guard */
  allowPrivileged?: boolean;
  now?: Date;
  /** Stopped containers created longer ago than this are removed; unset or 0 = off */
  pruneAfterDays?: number;
  /** Skip the remove guard, and remove volumes without a container */
  force: boolean;
  /** Branch names on origin; null (or none) when origin cannot be reached. Default: one git ls-remote in cwd. */
  remoteBranches?: () => Promise<string[] | null>;
  /** Snapshots no container uses and created longer ago than this are removed, whatever their hash; unset or 0 = off */
  snapshotPruneDays?: number;
  /** The blueprint hash a snapshot would have now; null (or no function) keeps every snapshot of another hash. */
  currentBlueprintHash?: () => Promise<string | null>;
  /** The kunj image tags of this version (default: the sandbox, network helper and DinD tags) */
  currentImages?: string[];
  /** Look for superseded kunj images (default true; they are not per repository, so --all asks once) */
  kunjImages?: boolean;
}

export interface ApplyContext {
  repoId: string;
  kunjVersion: string;
  /** container.allowPrivileged, for the remove guard */
  allowPrivileged?: boolean;
  /** false: removeContainer runs the guard again, so work done since the plan is never lost */
  force: boolean;
  /** Runs pre-/post-container-delete; a throwing pre hook skips that container */
  hook?: (name: 'pre-container-delete' | 'post-container-delete', values: { branch: string; container: string; image: string }) => Promise<void>;
  forwardsFile?: string;
}

const LS_REMOTE_TIMEOUT_MS = 15000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** No snapshot build takes this long; a temporary container still live after it is a leftover */
const SNAPSHOT_LEFTOVER_MS = 24 * 60 * 60 * 1000;

/**
 * A snapshot build's temporary container is a leftover when it is dead or exited, was created and
 * never started for longer than the orphan grace, or has been live for a day. A paused one is a
 * build in `docker commit`, and a created one is a build starting: both are left alone while young.
 */
function isSnapshotLeftover(c: ContainerInfo, now: number): boolean {
  const state = c.state.toLowerCase();
  const age = now - createdTime(c.createdAt);
  if (state === 'exited' || state === 'dead') return true;
  if (state === 'created') return age > ORPHAN_GRACE_MS;
  return age > SNAPSHOT_LEFTOVER_MS;
}
const KUNJ_IMAGE_REPOS = ['kunj-sandbox', 'kunj-nethelper', 'kunj-sandbox-dind'];

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function parseLsRemoteHeads(output: string): string[] {
  return output
    .split('\n')
    .map(l => l.split('\t')[1]?.trim())
    .filter((ref): ref is string => !!ref && ref.startsWith('refs/heads/'))
    .map(ref => ref.slice('refs/heads/'.length));
}

/** Origin's branches, or null when origin cannot be reached (no prompt, bounded by a timeout). */
export function lsRemoteHeads(cwd: string): Promise<string[] | null> {
  return new Promise(resolve => {
    execFile('git', ['ls-remote', '--heads', 'origin'], { cwd, env: nonInteractiveEnv(), timeout: LS_REMOTE_TIMEOUT_MS }, (err, stdout) =>
      resolve(err ? null : parseLsRemoteHeads(String(stdout))));
  });
}

export { namesOfContainer };

export const isMainContainer = isMain;

/**
 * How long a branch's objects are not orphans after any of them was created: a start or --rebuild
 * waits on service health checks for minutes with no main container yet, and a listing then must
 * not call its services, network and volumes orphans (nor prune remove them).
 */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

const ownerKey = (labels: Record<string, string>): string | null =>
  labels[LABEL.repo] && labels[LABEL.branch] !== undefined ? `${labels[LABEL.repo]}\n${labels[LABEL.branch]}` : null;

/**
 * Containers, volumes and networks labelled for a repository and branch that has no main container
 * (e.g. one removed with `docker rm`). The labels decide, never the name. A branch with an object
 * created less than ORPHAN_GRACE_MS ago (or of unknown age) is taken to be starting, so none of its
 * objects is an orphan.
 */
export function findOrphans(containers: ContainerInfo[], volumes: LabelledObject[], networks: LabelledObject[], now: Date = new Date()): PruneOrphan[] {
  const owners = new Set(containers.filter(isMainContainer).map(c => ownerKey(c.labels)).filter(Boolean));
  const young = (createdAt: string | undefined) => {
    const t = createdAt ? createdTime(createdAt) : NaN;
    return Number.isNaN(t) || now.getTime() - t < ORPHAN_GRACE_MS;
  };
  for (const o of [...containers, ...volumes, ...networks]) {
    const key = ownerKey(o.labels);
    if (key !== null && young(o.createdAt)) owners.add(key);
  }
  const orphaned = (labels: Record<string, string>) => {
    const key = ownerKey(labels);
    return key !== null && !owners.has(key);
  };
  // Shared services (no branch label) go once the repository has no branch left on this Docker host:
  // no main container and nothing of a branch starting (a start creates its shared services first)
  const shared = (labels: Record<string, string>) => labels[LABEL.role] === SHARED_ROLE;
  const sharedUnused = owners.size === 0 && ![...containers, ...volumes, ...networks].some(o => shared(o.labels) && young(o.createdAt));
  const goes = (labels: Record<string, string>) => orphaned(labels) || (sharedUnused && shared(labels));
  return [
    ...containers.filter(c => !isMainContainer(c) && goes(c.labels)).map(c => ({ kind: 'container' as const, name: c.name })),
    ...volumes.filter(v => goes(v.labels)).map(v => ({ kind: 'volume' as const, name: v.name })),
    ...networks.filter(v => goes(v.labels)).map(v => ({ kind: 'network' as const, name: v.name })),
  ];
}

function recordedUser(c: ContainerInfo): string {
  return optionsLabel(c.labels).user ?? '';
}

// Docker's Created has nanoseconds; Date.parse wants at most milliseconds
function createdTime(createdAt: string): number {
  return Date.parse(createdAt.replace(/(\.\d{3})\d+/, '$1'));
}

export async function planPrune(backend: ContainerBackend, ctx: PruneContext): Promise<PrunePlan> {
  const plan: PrunePlan = { containers: [], orphans: [], images: [], imageReasons: {}, bytes: 0, warnings: [] };
  // Every container: an image is in use whichever repository's container runs it
  const everything = await backend.list({});
  const containers = everything.filter(c => c.labels[LABEL.repo] === ctx.repoId);
  const mains = containers.filter(isMainContainer);

  // 1. Branch containers: branch gone from origin, or stopped for too long. An empty answer is
  // treated as unreachable: a repository always has a branch, so it means something went wrong.
  const answer = await (ctx.remoteBranches ?? (() => lsRemoteHeads(ctx.cwd)))();
  const remote = answer && answer.length ? new Set(answer) : null;
  if (!remote) plan.warnings.push('origin is unreachable, so no container is removed because its branch is gone');
  const now = (ctx.now ?? new Date()).getTime();
  const days = ctx.pruneAfterDays ?? 0;
  for (const c of mains) {
    const branch = c.labels[LABEL.branch] ?? '';
    // A snapshot build's temporary container (`<branch>:snapshot`) is not a branch. It holds nothing
    // to protect (no keep files, token or agent), so a leftover of a killed build goes without a guard.
    if (branch.endsWith(':snapshot')) {
      if (isSnapshotLeftover(c, now)) {
        plan.containers.push({ branch, names: namesOfContainer(c.name), reason: 'snapshot-leftover', image: c.image, user: recordedUser(c) });
      }
      continue;
    }
    const missing = !!remote && !remote.has(branch);
    const old = days > 0 && c.state !== 'running' && now - createdTime(c.createdAt) > days * DAY_MS;
    if (!missing && !old) continue;

    const names = namesOfContainer(c.name);
    const user = recordedUser(c);
    // Missing from origin is not enough: a branch made with `start -c` and never pushed was never
    // there. The guard's exec says whether the clone has origin's ref for it, so it runs even with --force.
    let guard: RemoveGuard | undefined;
    let guardError: string | undefined;
    if (missing || !ctx.force) {
      try {
        guard = await inspectForRemove(backend, names, { user, kunjVersion: ctx.kunjVersion, allowPrivileged: ctx.allowPrivileged });
      } catch (err) {
        guardError = message(err);
      }
    }
    const gone = missing && !!guard?.originBranches?.includes(branch);
    if (missing && !guard) plan.warnings.push(`${c.name} could not be inspected, so it is not treated as gone: ${guardError}`);
    if (!gone && !old) continue;

    const entry: PrunePlan['containers'][number] = { branch, names, reason: gone ? 'branch-gone' : 'age', image: c.image, user };
    if (guard) entry.guard = guard;
    if (!ctx.force) {
      const problems = guard ? describeGuard(guard) : [guardError ?? 'the container could not be inspected'];
      if (problems.length) entry.kept = problems.join('; ');
    }
    plan.containers.push(entry);
  }

  // 2. Orphans
  const [volumes, networks] = await Promise.all([
    backend.listVolumes({ [LABEL.repo]: ctx.repoId }),
    backend.listNetworks({ [LABEL.repo]: ctx.repoId }),
  ]);
  plan.orphans = findOrphans(containers, volumes, networks, ctx.now).map(o =>
    o.kind === 'volume' && !ctx.force ? { ...o, kept: KEPT_VOLUME } : o);

  // 3. Images nobody uses: snapshots of another hash or unused for long, kunj images not current.
  // Every container counts, stopped ones too: they still need their image to start again.
  const inUse = new Set(everything.map(c => c.image));
  const sized = new Map<string, number>();
  const take = (tag: string, id: string, size: number, why: string) => {
    if (plan.images.includes(tag)) return;
    plan.images.push(tag);
    plan.imageReasons![tag] = why;
    sized.set(id, size);
  };
  const prefix = `${SNAPSHOT_REPO(ctx.repoName)}:`;
  const snapshots = (await backend.listImages({ [LABEL.repo]: ctx.repoId })).filter(i => i.tag.startsWith(prefix));
  if (snapshots.length) {
    const hash = ctx.currentBlueprintHash ? await ctx.currentBlueprintHash().catch(() => null) : null;
    if (hash) {
      for (const i of snapshots) {
        if (i.labels[LABEL.blueprintHash] !== hash && !inUse.has(i.tag)) take(i.tag, i.id, i.size, 'snapshot of an older blueprint');
      }
    }
    const snapshotDays = ctx.snapshotPruneDays ?? 0;
    if (snapshotDays > 0) {
      for (const i of snapshots) {
        if (inUse.has(i.tag)) continue;
        // The label is when kunj committed it; the engine's Created is the fallback. Unknown age: kept.
        const created = createdTime(i.labels[LABEL.blueprintCreatedAt] || i.createdAt || '');
        if (Number.isNaN(created) || now - created <= snapshotDays * DAY_MS) continue;
        take(i.tag, i.id, i.size, `snapshot no container uses, built over ${snapshotDays} days ago (rebuilt on the next start)`);
      }
    }
  }
  const current = new Set(ctx.currentImages ?? [SANDBOX_IMAGE(ctx.kunjVersion), NETHELPER_IMAGE(ctx.kunjVersion), DIND_IMAGE(ctx.kunjVersion)]);
  const kunjImages = ctx.kunjImages === false ? [] : await backend.listImages({}, { references: KUNJ_IMAGE_REPOS });
  for (const i of kunjImages) {
    if (!current.has(i.tag) && !inUse.has(i.tag)) take(i.tag, i.id, i.size, 'kunj image of another version or build');
  }
  plan.bytes = [...sized.values()].reduce((a, b) => a + b, 0);
  return plan;
}

export async function applyPrune(
  backend: ContainerBackend,
  plan: PrunePlan,
  ctx: ApplyContext
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  const attempt = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      removed.push(name);
    } catch (err) {
      failed.push(`${name}: ${message(err)}`);
    }
  };

  for (const c of plan.containers.filter(c => !c.kept)) {
    const values = { branch: c.branch, container: c.names.container, image: c.image };
    await attempt(c.names.container, async () => {
      // Checked again: the agent may have committed since the plan (or while the prompt waited).
      // Before the pre hook, as `remove` does, so the hook only runs for a container that goes.
      const leftover = c.reason === 'snapshot-leftover';
      if (!ctx.force && !leftover) {
        const problems = describeGuard(await inspectForRemove(backend, c.names, { user: c.user, kunjVersion: ctx.kunjVersion, allowPrivileged: ctx.allowPrivileged }));
        if (problems.length) throw new Error(`kept, it now holds work origin does not have: ${problems.join('; ')}`);
      }
      if (!leftover) await ctx.hook?.('pre-container-delete', values);
      await removeContainer(backend, c.names, {
        user: c.user,
        kunjVersion: ctx.kunjVersion,
        force: true,
        keepVolumes: false,
        owner: { repoId: ctx.repoId, branch: c.branch },
      });
      if (!leftover) await ctx.hook?.('post-container-delete', values);
    });
  }
  // Containers before their volumes and networks, which are in use until they are gone
  for (const kind of ['container', 'volume', 'network'] as const) {
    for (const o of plan.orphans.filter(o => o.kind === kind && !o.kept)) {
      const ids = kind === 'container' ? { containers: [o.name] } : kind === 'volume' ? { volumes: [o.name] } : { networks: [o.name] };
      await attempt(o.name, async () => {
        if (kind === 'network') await disconnectShared(backend, ctx.repoId, o.name);
        await backend.remove(ids);
      });
    }
  }
  for (const tag of plan.images) await attempt(tag, () => backend.removeImage(tag));

  // Registry entries of containers that no longer exist
  try {
    const all = await backend.list({});
    const ids = new Set(all.map(c => c.id));
    const names = new Set(all.map(c => c.name));
    updateForwards(records => records.filter(r => (r.containerId ? ids.has(r.containerId) : names.has(r.container))), ctx.forwardsFile ?? forwardsFile());
  } catch (err) {
    failed.push(`forward registry: ${message(err)}`);
  }
  return { removed, failed };
}

/** What applying the plan would remove (kept entries are not counted). */
export function removalCount(plan: PrunePlan): number {
  return plan.containers.filter(c => !c.kept).length + plan.orphans.filter(o => !o.kept).length + plan.images.length;
}

/** One plan of several repositories' (`prune --all`), for the JSON output. */
export function mergePlans(plans: PrunePlan[]): PrunePlan {
  if (plans.length === 1) return plans[0];
  return {
    containers: plans.flatMap(p => p.containers),
    orphans: plans.flatMap(p => p.orphans),
    images: plans.flatMap(p => p.images),
    imageReasons: Object.assign({}, ...plans.map(p => p.imageReasons ?? {})),
    bytes: plans.reduce((sum, p) => sum + p.bytes, 0),
    warnings: plans.flatMap(p => p.warnings),
  };
}
