---
name: blueprint
description: Write or improve the kunj container blueprint (.kunj/blueprint.json) for the current repository - starts from `kunj ct blueprint init`, then reads how the project really installs and builds (README, CI workflows, Dockerfiles, compose files, Makefile, toolchain files) to set tools, setup, maintain, services and aliases, checks it with `kunj ct blueprint status`, and never puts a secret in it - secrets the project needs are listed by name only and routed to `kunj secret`. Use when the user says /blueprint, asks to generate, write, infer or fix a blueprint for this repo, or asks how to make branch containers of this repo start ready to work.
---

# Write a blueprint for this repository

A blueprint (`.kunj/blueprint.json`, JSONC) tells kunj how a new branch container of this repository is
set up. kunj runs it once in a sandbox and commits the result as a snapshot image; every later container
starts from that snapshot. Read `kunj ct --help` (the Blueprint section) if anything below is unclear.

| Key | What goes there |
| --- | --- |
| `tools` | Preset → version: `apt` (list), `node` (`"22"`, `"lts"`, `"nvmrc"`), `python`, `go`, `rust`, `java`, `yarn`/`pnpm` (`"corepack"` or a version), `bun`, `playwright` (`"chromium"`), `supabase`, `aws` (`true` or a profile name of the laptop's AWS config). Installed as root. Values match `[A-Za-z0-9][A-Za-z0-9._+:=~@-]*`: no spaces, no `_`, no paths. |
| `setup` | Commands run once, as the sandbox user, in `/workspace`, when the snapshot is built: install dependencies, build. |
| `maintain` | Commands run on every container start to absorb drift: the install without the build (`npm install`, not `npm ci`). |
| `services` | Sidecars (`postgres`, `redis`…): `{ "image", "env", "command", "port", "healthcheck", "volumes", "dependsOn", "memory" }`, reached by name and on `localhost:<port>`. |
| `aliases` | Name → one-line command for interactive shells. |
| `image` | Leave `"sandbox"` unless the user asks otherwise. |
| `notes` | Free text shown by `kunj ct blueprint status`. |
| `lockfiles` | Leave out unless the user wants the snapshot rebuilt when a lockfile changes. |

## Secrets: the rules

A blueprint is a committed file that an agent on any branch can read and change, and the snapshot is an
image anyone with Docker access can open. So **the blueprint never holds a secret, and you never read
one**:

1. **Do not read secret values.** Never open `.env`, `.env.local`, `.env.*` other than templates
   (`.env.example`, `.env.sample`, `.env.template`), `*.pem`, `*.key`, `credentials*`, `~/.aws`,
   `~/.npmrc`, `.npmrc` with an auth line, or the output of `kunj secret get|env`. When you need to know
   which variables a real `.env` sets, read **names only**:
   ```bash
   sed -n 's/^[[:space:]]*\(export[[:space:]]*\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\2/p' .env
   ```
   Names come from templates, compose `environment:` keys, CI `${{ secrets.X }}`, and code
   (`process.env.X`, `os.environ["X"]`, `os.Getenv("X")`).
2. **Nothing secret goes into the file.** No tokens, keys, passwords, connection strings with a
   password, private registry auth, or `export X=...` in `setup`/`maintain`. A `services` password is
   allowed only as a throwaway local value (`"POSTGRES_PASSWORD": "dev"`): the service lives on the
   branch's private network and is never published. Never copy a real password there, even a staging one.
3. **`setup` runs with no secrets at all.** The snapshot is built with no forwarded environment, no
   keep files and no token (kunj clones a host-made git bundle). A step that needs a credential
   (a private npm/pip registry, `git lfs pull`, downloading a licensed binary, seeding from a real
   database) cannot be in `setup`. Put it in `maintain`: that runs on every start in a login shell of the
   branch container, which has the repository's container secrets. Say in `notes` why it is there.
4. **Secrets reach the container through kunj, not the blueprint.** For each secret the project needs,
   give the user the command, and let them run it themselves (it prompts with hidden input; values are
   never an argument):
   ```bash
   kunj secret set NAME --targets container          # one value, hidden prompt
   kunj secret import .env --targets host,container  # a whole .env, repo scope, encrypted; --delete removes the plain file
   kunj secret set NAME --file .env --no-env         # only rendered into the worktree's .env, never in the environment
   ```
   They are encrypted in `~/.kunj/<repo>/secrets.enc`, go into the container's env file only when it is
   created (a changed one needs `kunj ct start --rebuild`), and never into a snapshot. Never run
   `kunj secret set` or `import` yourself with a value.
5. **Cloud credentials use the host-half preset, not keys.** For AWS add `"aws": true` (or `"aws": "<profile>"`) to `tools`: its
   host half mints short-lived credentials from the user's own AWS login on the laptop at every
   `kunj ct start`/`agent` and refreshes them; no access key is stored anywhere. Never add
   `AWS_ACCESS_KEY_ID` as a secret when the user has an AWS login.
6. **The GitHub token is automatic.** A GitHub origin gets `gh auth token` as `GH_TOKEN`; do not list it.
7. **Check before writing.** Scan the JSON you are about to write for anything that looks like a credential
   (`ghp_`, `github_pat_`, `sk-`, `xox`, `AKIA`, `-----BEGIN`, `://user:pass@`, long random strings) and
   take it out. If the repository already committed one (in `.env`, a compose file, CI), do not copy it;
   tell the user it is exposed.

## Steps

1. **Start from kunj's inference.** If `.kunj/blueprint.json` exists, read it and improve it rather than
   start over (keep its `image` and `aliases`). Otherwise run
   ```bash
   kunj ct blueprint init --yes
   ```
   which writes what kunj can infer from the lockfiles, `.nvmrc`, `.tool-versions`, `go.mod`, `Cargo.toml`
   and so on. Never pass `--yes` over an existing file.
2. **Read how the project is really built**, briefly: README and CONTRIBUTING install sections, CI
   workflows (`.github/workflows/*.yml`: the setup actions give tool versions, the install and build
   steps give `setup`, `services:` gives sidecars), Dockerfile and `docker-compose*.yml` (services and
   their images, OS packages for `apt`), Makefile `setup`/`install`/`bootstrap` targets,
   `.devcontainer/`, `package.json` scripts (`postinstall`, `prepare`, `build`), monorepo layout.
   While reading, collect the **names** of the environment variables the project needs (rule 1).
3. **Fill in the blueprint.**
   - `tools`: only what the sandbox lacks (it has Node 22, git, curl, build tools). OS libraries from the
     Dockerfile or CI (`libpq-dev`, `postgresql-client`) go in `apt`.
   - `setup`: the install, then the build or codegen that a fresh checkout needs to compile and run tests.
     No long test runs, no deploys, nothing that needs a secret (rule 3).
   - `maintain`: the install command that tolerates an existing install, plus any secret-needing step.
   - `services`: databases and queues the tests or dev server expect, with the image tag CI or compose
     uses, local throwaway credentials, a `port` and a `healthcheck` when the image has a known one.
     Point the app at them through variables the user sets as secrets, or a `.env` delivered with
     `kunj secret ... --file .env`.
   - `aliases`: a few the README makes obvious (`dev`, `test`), only if useful.
   - `notes`: one or two lines: what `setup` builds, and the secrets the container needs **by name**
     (`Needs secrets: STRIPE_KEY, SENTRY_DSN (kunj secret set NAME --targets container)`).
4. **Write and check.** Write `.kunj/blueprint.json` (or, if the user wants it private to this machine,
   `~/.kunj/<repo>/blueprint.json`, the path `kunj ct blueprint init --global` uses). Then run
   ```bash
   kunj ct blueprint status --json
   ```
   and fix any error or unknown-key warning it reports. Do not build the snapshot (`kunj ct blueprint
   snapshot`, minutes long, needs Docker) unless the user asks; the next `kunj ct start` builds it.
5. **Report**, short:
   - the blueprint, with one line per non-obvious choice and where it came from (`setup: pnpm build`,
     from CI `ci.yml`);
   - **Secrets**: a table of the names found, where each was seen, and the command to store it
     (`kunj secret set NAME --targets container`, or the `aws` preset, or `import` for a whole `.env`);
     values never appear. Say which ones the container probably cannot run without;
   - anything that cannot work in the sandbox (a private registry `setup` needs, a sibling repository
     outside this one, a service with no public image);
   - that the file is not committed until they say so, unless their instructions say to commit.
