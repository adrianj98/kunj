# Shared services

On the laptop every worktree of alertd-core uses one Postgres. A branch container gets its own `db`, so
several containers on one Docker host run several databases, each starting empty. A service may
therefore be **shared**: one container, with one set of volumes, per repository per Docker host,
joined to every branch network of that repository under the service's name. `db:5432`, and through the
network helper `localhost:5432` (remote-parity.md G2), work unchanged in every branch container.

Asked in remote-parity.md (G13). Decided with the user: the data is fully shared by default (every branch
sees the same database, like the laptop's), and the way it is shared is set in the blueprint.

## Status

| Part | State |
| --- | --- |
| `"shared": true` on a service; create, connect on start and resume, disconnect on remove and rollback | Built, unit tested; `connectNetwork`/`disconnectNetwork` checked against a real Docker |
| `ct prune` removes a shared service of a repository with no container left | Built, unit tested |
| Not yet tried with two branch containers on alertd-core | To do |
| Other sharing modes (one database per branch) | Not started; the value would name them |

## Shape

```json
"services": {
  "db": { "image": "pgvector/pgvector:pg16", "port": 5432, "shared": true,
          "volumes": { "pgdata": "/var/lib/postgresql/data" } }
}
```

| Object | Name | Labels |
| --- | --- | --- |
| Container | `kunj-<repo>-shared-<service>-<hash of repo id>` | `kunj.repo`, `kunj.role=shared`, `kunj.service`, `kunj.version`, `kunj.options` (port, health check, volume names, `localhost`); no `kunj.branch` |
| Its network | `kunj-<repo>-shared-<hash>-net` | `kunj.repo`, `kunj.role=shared` |
| Volumes | `<container>-<volume>` | `kunj.repo`, `kunj.role=shared`, `kunj.service` |

No branch label, so nothing that works per branch (branch prune, `servicesOf`, `ct remove`) sees them.

## Lifecycle

- **Start (create or resume)**: shared services come first. One that does not exist is created like a
  branch service (its declared env and named volumes only, no capability, no published port, its image's
  own init) on its own network, health-checked, then `docker network connect --alias <name>` joins it to
  the branch network (connecting twice is not an error). One that exists but is stopped is started. When
  its image differs from the one declared now, it is kept and a warning says so: another branch may be
  using it, and `kunj ct service rm`-like replacement is left to the user (`docker rm` it, or prune).
- **The network helper's localhost listeners** include shared services with a port, like branch ones.
  On a resume they come from the services the blueprint declares now. `connectNetwork` says whether the
  service newly joined: on a running container that is what replaces a current helper, so the new
  service gets its listener (one already on the network changes nothing).
- **Order**: shared services before the branch's own, and a branch service may depend on a shared one
  (that dependency is met before the branch services start). A shared service may not depend on a branch
  one (refused when the services are read).
- **A service that becomes shared** on an existing container: the container's own copy is not touched on
  a resume (a running one keeps answering to the name too, and a warning says
  `kunj ct start --rebuild <branch>` removes it); `--rebuild` removes it as an undeclared service.
- **Stop** a branch container: the shared service keeps running (other branches may use it).
- **Remove** a branch container: the shared service is disconnected from its network first (Docker
  refuses to remove a network with endpoints), then the branch is removed as before.
- **Rollback** of a failed start: the shared service is disconnected from the branch network, never
  removed, whether or not this start created it.
- **`ct prune`**: a shared service (and its network) of a repository that has no main container on that
  Docker host, and nothing shared made in the last `ORPHAN_GRACE_MS` (a start creates its shared services
  before its branch container), is removed; its volumes only with `--force`, like orphan volumes. Before
  an orphaned branch network is removed the shared services are taken off it.

## Guard (kunj serve)

`connectNetwork` and `disconnectNetwork` are new backend calls. On a `kunj serve` box both need a kunj
network and a kunj container, like `remove`.

## Not in this step

Another branch's agent can read and change the shared data: that is the point of fully shared, and the
reason it is opt-in per service. Shared services are not listed per branch in `ct list` and
`forward <service>:<port>` does not tunnel to them yet. On cloud machines (one Docker per machine) a
shared service is still one per branch.
