import { describe, it, expect } from '@jest/globals';
import { testBackend } from './remote-harness';
import { ContainerInfo } from '../backend';
import { LABEL, containerNames, labelsFor } from '../names';
import {
  SHARED_ROLE,
  ServiceSpec,
  disconnectShared,
  ensureSharedServices,
  parseServices,
  serviceOrder,
  sharedNames,
  sharedRunSpec,
  splitShared,
} from '../services';
import { findOrphans } from '../prune';

const REPO = 'github.com/acme/app';
const names = containerNames('app', REPO, 'feature/x');
const shared = sharedNames('app', REPO, 'db');

function svc(name: string, over: Partial<ServiceSpec> = {}): ServiceSpec {
  return { name, image: `${name}:1`, env: {}, volumes: {}, dependsOn: [], ...over };
}

function sharedInfo(name: string, over: Partial<ContainerInfo> = {}): ContainerInfo {
  const sn = sharedNames('app', REPO, name);
  return {
    id: `${name}-id`, name: sn.container, image: `${name}:1`, state: 'running', createdAt: '', ports: [],
    labels: { [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE, [LABEL.service]: name, [LABEL.options]: '{"volumes":[]}' },
    ...over,
  };
}

function backend() {
  const b = testBackend();
  // The branch network exists and is kunj's (kunj serve checks it before a connect)
  b.networks.set(names.network, labelsFor(REPO, 'feature/x'));
  return b;
}

const ctx = (over: Record<string, unknown> = {}) => ({ repoName: 'app', repoId: REPO, network: names.network, warn: () => {}, ...over });

describe('shared services: parsing and order', () => {
  it('reads shared: true and refuses anything but a boolean', () => {
    expect(parseServices({ db: { image: 'postgres:16', shared: true } }, 'bp')[0]).toMatchObject({ name: 'db', shared: true });
    expect(parseServices({ db: { image: 'postgres:16', shared: false } }, 'bp')[0]).not.toHaveProperty('shared');
    expect(() => parseServices({ db: { image: 'postgres:16', shared: 'yes' } }, 'bp')).toThrow(/shared must be true or false/);
  });

  it('refuses a shared service that depends on a branch one', () => {
    expect(() => serviceOrder([svc('db', { shared: true, dependsOn: ['cache'] }), svc('cache')])).toThrow(/db is shared, so it cannot depend on cache/);
    expect(() => serviceOrder([svc('app', { dependsOn: ['db'] }), svc('db', { shared: true })])).not.toThrow();
  });

  it('splits them, dropping a branch service\'s dependency on a shared one', () => {
    const { branch, shared: s } = splitShared([svc('app', { dependsOn: ['db', 'cache'] }), svc('db', { shared: true }), svc('cache')]);
    expect(s.map(x => x.name)).toEqual(['db']);
    expect(branch.map(x => [x.name, x.dependsOn])).toEqual([['app', ['cache']], ['cache', []]]);
  });

  it('names them per repository, labels them without a branch and puts them on their own network', () => {
    expect(shared.container).toMatch(/^kunj-app-shared-db-[0-9a-f]{6}$/);
    expect(shared.network).toBe(sharedNames('app', REPO, 'other').network);
    expect(sharedNames('app', 'github.com/acme/other', 'db').container).not.toBe(shared.container);
    const spec = sharedRunSpec('app', REPO, svc('db', { shared: true, port: 5432, volumes: { pgdata: '/var/lib/postgresql/data' } }));
    expect(spec.labels).toMatchObject({ [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE, [LABEL.service]: 'db' });
    expect(spec.labels).not.toHaveProperty(LABEL.branch);
    expect(spec).toMatchObject({ network: shared.network, aliases: ['db'], publish: [], init: false });
    expect(spec.volumes).toEqual([{ name: `${shared.container}-pgdata`, path: '/var/lib/postgresql/data' }]);
    expect(JSON.parse(spec.labels[LABEL.options])).toEqual({ port: 5432, volumes: [`${shared.container}-pgdata`] });
  });
});

describe('ensureSharedServices', () => {
  it('creates the network, volumes and container once, health-checks it and joins it to the branch network', async () => {
    const b = backend();
    const db = svc('db', { shared: true, healthcheck: 'pg_isready', port: 5432, volumes: { pgdata: '/d' } });
    const joined: string[] = [];
    expect((await ensureSharedServices(b, [db], ctx({ joined }))).map(s => s.name)).toEqual(['db']);
    expect(b.callsOf('createNetwork')).toEqual([[shared.network, { [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE }]]);
    expect(b.callsOf('createVolume')).toEqual([[`${shared.container}-pgdata`, { [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE, [LABEL.service]: 'db' }]]);
    expect(b.callsOf('run').map(a => (a[0] as { name: string }).name)).toEqual([shared.container]);
    expect(b.callsOf('exec')[0].slice(0, 2)).toEqual(['id-1', ['sh', '-c', 'pg_isready']]);
    expect(b.callsOf('connectNetwork')).toEqual([[names.network, shared.container, ['db']]]);
    expect(joined).toEqual([shared.container]);
  });

  it('reuses a running one: nothing created, nothing started, joined only when not on the network yet', async () => {
    const b = backend();
    b.networks.set(shared.network, { [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE });
    b.existing = [sharedInfo('db')];
    const db = svc('db', { shared: true, healthcheck: 'pg_isready' });
    expect(await ensureSharedServices(b, [db], ctx())).toHaveLength(1);
    expect(await ensureSharedServices(b, [db], ctx())).toHaveLength(0);
    for (const m of ['createNetwork', 'createVolume', 'run', 'start', 'exec']) expect(b.callsOf(m)).toEqual([]);
  });

  it('starts a stopped one and keeps one whose image changed, with a warning', async () => {
    const b = backend();
    b.existing = [sharedInfo('db', { state: 'exited', image: 'db:0' })];
    const warnings: string[] = [];
    await ensureSharedServices(b, [svc('db', { shared: true })], ctx({ warn: (m: string) => warnings.push(m) }));
    expect(b.callsOf('start')).toEqual([['db-id']]);
    expect(b.callsOf('remove')).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/Shared service db runs db:0, not db:1: it is kept/)]);
  });

  it('uses the one another start made when its own run fails', async () => {
    const b = backend();
    b.failOn = 'run';
    // The listing after the failed run finds the container the other start made
    let lists = 0;
    const list = b.list.bind(b);
    b.list = async filter => (++lists > 1 ? [sharedInfo('db')] : list(filter));
    await ensureSharedServices(b, [svc('db', { shared: true })], ctx());
    expect(b.callsOf('connectNetwork')).toHaveLength(1);
  });

  it('does nothing without shared services', async () => {
    const b = backend();
    expect(await ensureSharedServices(b, [], ctx())).toEqual([]);
    expect(b.calls).toEqual([]);
  });
});

describe('disconnectShared', () => {
  it('takes every shared service of the repository off the network, and never fails', async () => {
    const b = backend();
    b.existing = [sharedInfo('db'), sharedInfo('cache')];
    await disconnectShared(b, REPO, names.network);
    expect(b.callsOf('disconnectNetwork')).toEqual([[names.network, sharedInfo('db').name], [names.network, sharedInfo('cache').name]]);
    b.failOn = 'list';
    await expect(disconnectShared(b, REPO, names.network)).resolves.toBeUndefined();
  });
});

describe('prune and shared services', () => {
  const NOW = new Date('2026-12-03T12:00:00Z');
  const OLD = '2026-11-01T00:00:00Z';
  const sharedLabels = { [LABEL.repo]: REPO, [LABEL.role]: SHARED_ROLE };
  const sharedObjects = () => ({
    containers: [sharedInfo('db', { createdAt: OLD })],
    volumes: [{ name: `${shared.container}-pgdata`, labels: { ...sharedLabels, [LABEL.service]: 'db' }, createdAt: OLD }],
    networks: [{ name: shared.network, labels: sharedLabels, createdAt: OLD }],
  });

  it('keeps them while any branch container of the repository exists', () => {
    const o = sharedObjects();
    const main: ContainerInfo = { ...sharedInfo('x'), name: names.container, labels: labelsFor(REPO, 'feature/x', { [LABEL.role]: 'main' }) };
    expect(findOrphans([main, ...o.containers], o.volumes, o.networks, NOW)).toEqual([]);
  });

  it('removes them once none is left, and not while one was made moments ago (a start in progress)', () => {
    const o = sharedObjects();
    expect(findOrphans(o.containers, o.volumes, o.networks, NOW)).toEqual([
      { kind: 'container', name: shared.container },
      { kind: 'volume', name: `${shared.container}-pgdata` },
      { kind: 'network', name: shared.network },
    ]);
    const young = [{ ...o.containers[0], createdAt: new Date(NOW.getTime() - 60_000).toISOString() }];
    expect(findOrphans(young, o.volumes, o.networks, NOW)).toEqual([]);
  });
});
