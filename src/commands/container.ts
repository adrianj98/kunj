// Container command - a sandboxed container per branch, cloned from origin.
//
//   kunj container start [branch] [-c] [--base <ref>]   create or resume a branch's container
//   kunj container shell [branch] [--session <id>]      interactive login shell in /workspace (tmux sh-<id>)
//   kunj container exec [branch] -- <cmd...>            run a command
//   kunj container agent [branch] [-- <args>]           the agent in a tmux session (--session <id>: agent-<id>)
//   kunj container attach [branch]                      reattach to that session
//   kunj container open [branch] [--new-window]         attach the editor (worktree.editorCommand)
//   kunj container forward [branch] <port>|<host>:<port>|<service>:<port>...
//   kunj container forward [branch] --auto [--detach]  forward every port the container listens on
//   kunj container mcp [branch]                        bridge container.mcp's host servers in the foreground
//   kunj container logs [branch] [service] [--follow]
//   kunj container list [--all] [--no-status]
//   kunj container stop [branch]
//   kunj container remove [branch] [--force] [--keep-volumes]
//   kunj container prune [--all] [--dry-run] [--force] [--yes]
//   kunj container blueprint init|snapshot|status|remove
//   kunj container file read|write [branch] <path>
//   kunj container cache status|pull|push [branch]   the repository's caches and their copy in the coordinator's store
//   kunj container token status                       where a new container's GitHub token comes from
//   kunj container token setup                        claude setup-token, checked and stored for containers
//   kunj container token check                        whether the Claude Code token for containers works
//
// `ct` is an alias. The command is on the fast path (src/commands/fast.ts): keep heavy
// imports out of this module, and load inquirer lazily.

import chalk from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BaseCommand } from '../lib/command';
import { getGlobalKunjDir, getKunjDir, getOriginUrl, getRepoCommonDir, getRepoCommonRoot, getRepoName, loadConfig, loadResolvedConfig, resetRepoCache } from '../lib/config';
import { getCurrentBranch, getGitRoot } from '../lib/git';
import { HookError, runActionHook } from '../lib/hooks';
import { listRepos, recordRepo } from '../lib/repos';
import { getVersion } from '../lib/version';
import { shellQuote } from '../lib/config-vars';
import { detectDefaultBranch } from '../lib/base-branch';
import { ContainerBackend, ContainerInfo } from '../lib/container/backend';
import { LocalDockerBackend } from '../lib/container/docker';
import { BackendSelection, LOCAL_MACHINES, remoteNameOf, selectBackend } from '../lib/container/select-backend';
import { IMAGE_BUILD_BRANCH } from '../lib/machines/provider';
import { CacheStore, parseCaches, syncCaches } from '../lib/container/caches';
import { readRemotes } from '../lib/remotes';
import { ContainerStatus, describeGuard, emptyStatus, forwardedEnv } from '../lib/container/env';
import { githubTokenSource } from '../lib/container/tokens';
import { EDITOR_CREDENTIALS_WARNING, attachedContainerUri, imageConfigPaths, writeImageConfig } from '../lib/container/editor';
import { Forwarder, TUNNEL_PROBE, forwardPort, parseForwardSpec, parseTunnelProbe } from '../lib/container/forward';
import { ForwardRecord, HELPER_NO_SOCAT, autoForwardIgnore, detachedLogFile, forwarderFor, readForwards, recordIsFor, runAutoForward, spawnDetached, updateForwards } from '../lib/container/autoforward';
import { BridgeRecord, bridgeFor, installMcpConfig, mcpServers, portHint, readBridges, runBridge, updateBridges } from '../lib/container/mcpbridge';
import { keptWarning, syncKeepFiles } from '../lib/container/keepsync';
import { describeServices, findServices, listShared, serviceNames, servicesOf } from '../lib/container/services';
import { ContainerError } from '../lib/container/errors';
import { describeError, formatError } from '../lib/errors';
import { readWorkspaceFile, validateWorkspacePath, writeWorkspaceFile } from '../lib/container/files';
import { grepContainer, mapLimit } from '../lib/search';
import type { SearchQuery } from '../lib/search';
import { ContainerNames, LABEL, containerNames, isMain, optionsLabel, repoIdFromUrl } from '../lib/container/names';
import {
  StartError,
  StartOptions,
  StartResult,
  checkSecrets,
  containerStatus,
  inspectForRemove,
  needsResume,
  removeContainer,
  startContainer,
  stopContainer,
} from '../lib/container/lifecycle';
import { CONTAINER_AGENT_COMMAND_DEFAULT } from '../lib/container/defaults';
import { CONTAINER_AGENT_STATE_FILE, agentArgv, checkShellSessionId, isClaudeCommand, tmuxClientArgv, withAgentHooks } from '../lib/agent-session';
import { CONTAINER_AGENT_PLAN_FILE, CONTAINER_PLAN_SCRIPT, PLAN_ENV, parseContainerPlans, reducePlan } from '../lib/agent-plan';
import { parseOrigin, stripUserinfo } from '../lib/container/seed';
import { HostPresetsResult, MIN_REFRESH_MS, refresherFor, runHostPresets, updateRefreshers } from '../lib/container/hostpresets';
import { Preset, orderTools, resolvePresets } from '../lib/container/presets';
import { BLUEPRINT_PATH, Blueprint, ResolvedBlueprint, SANDBOX_IMAGE_KEYWORD, ToolValue, parseBlueprint, resolveBlueprint } from '../lib/container/blueprint';
import { inferBlueprint } from '../lib/container/infer';
import { precheckDind } from '../lib/container/dind';
import { ensureSnapshot, planSnapshot, removeSnapshots, snapshotBlueprint, snapshotStatus } from '../lib/container/snapshot';
import { PrunePlan, applyPrune, findOrphans, mergePlans, planPrune, removalCount } from '../lib/container/prune';
import { KunjConfig } from '../types';
import type { LoadSecretsOptions } from '../lib/secrets/resolve';
import { vaultFiles, vaultStamp } from '../lib/secrets/vault';
import type { AgentPlanItemJson, AgentPlanJson, MachineJson } from '../lib/json-types';
import type { ContainerCacheJson, ContainerCacheSyncJson, ContainerJson, ContainerListJson, ContainerTokenCheckJson, ContainerTokenStatusJson, FileReadJson, FileWriteJson, SearchSourceJson, ShellKillJson } from '../lib/json-types';

interface ContainerOptions {
  json?: boolean;
  remote?: string;
  /** [start] The size of a new cloud machine */
  size?: string;
  /** [blueprint snapshot] The branch whose cloud machine builds the snapshot */
  machine?: string;
  create?: boolean;
  base?: string;
  image?: string;
  publish?: string;
  rebuild?: boolean;
  keepOnError?: boolean;
  hooks?: boolean;
  status?: boolean;
  all?: boolean;
  force?: boolean;
  keepVolumes?: boolean;
  /** --keep-awake: `stop` leaves the cloud machine running */
  keepAwake?: boolean;
  /** --no-wake: never wake (or create) a cloud machine for this command */
  wake?: boolean;
  context?: string;
  snapshot?: boolean;
  global?: boolean;
  yes?: boolean;
  blueprint?: string;
  bundle?: boolean;
  follow?: boolean;
  newWindow?: boolean;
  auto?: boolean;
  watch?: boolean;
  detach?: boolean;
  dryRun?: boolean;
  session?: string;
  kill?: boolean;
  plan?: boolean;
}

interface Context {
  config: KunjConfig;
  repo: { root: string; name: string; id: string; originUrl: string };
  backend: ContainerBackend;
  dockerContext?: string;
  /** The remote's name when the backend is a kunj serve (docs/specs/remote-containers.md) */
  remote?: string;
  /** The cloud machine this command's branch runs on, when the remote coordinates machines */
  machine?: BackendSelection['machine'];
  /** A listing on a remote that coordinates machines: its machines instead of one backend */
  coordinator?: BackendSelection['coordinator'];
  /** The coordinator's cache store, asked only when the repository has caches and the backend is a machine */
  cacheStore?: CacheStore;
}

const ACTIONS = ['start', 'shell', 'exec', 'agent', 'attach', 'open', 'forward', 'mcp', 'refresh', 'logs', 'list', 'stop', 'remove', 'prune', 'blueprint', 'file', 'token', 'cache', 'keep'];
const CACHE_ACTIONS = ['status', 'pull', 'push'];
const TOKEN_ACTIONS = ['status', 'setup', 'check'];
const FILE_ACTIONS = ['read', 'write'];
const BLUEPRINT_ACTIONS = ['init', 'snapshot', 'status', 'remove'];
const WORKSPACE = '/workspace';
const STATUS_TIMEOUT_MS = 2000;
const SHELL = 'exec $(command -v zsh || command -v bash || echo sh) -l';
const PORT_SPEC = /^\d+(:\d+)?$/;
// `postgres:5432`: a service's port (':' cannot be in a branch name, so this is never a branch)
const SERVICE_SPEC = /^([a-z0-9][a-z0-9-]*):(\d+)$/;
const isForwardSpec = (t: string | undefined): t is string => !!t && (PORT_SPEC.test(t) || SERVICE_SPEC.test(t));

// 'skipped' is --no-status on a running container
type ListStatus = Omit<ContainerStatus, 'status'> & { status: ContainerStatus['status'] | 'skipped' };

/** How `start` unlocks the vault (tests pass a fixed key and a runner that never reaches a keychain). */
export type SecretsUnlock = Partial<Pick<LoadSecretsOptions, 'mode' | 'env' | 'platform' | 'run' | 'prompt' | 'tty'>>;

type KunjConfigOf = Awaited<ReturnType<typeof loadResolvedConfig>>;

/** One backend's part of `kunj ct list`; `mains[i]` is the raw row of `containers[i]`. */
interface ListPart {
  /** Machines with no container row (a coordinator member only) */
  machines?: NonNullable<ContainerListJson['machines']>;
  containers: ContainerJson[];
  orphans: ContainerListJson['orphans'];
  mains: ContainerInfo[];
  helpers: Map<string, ContainerInfo>;
}

/**
 * A fleet listing's patience with one remote: `openMs` to open (an SSH tunnel, /v1/info), and
 * `memberMs` for the open and the listing together. The whole budget stays under
 * `kunj worktree list --containers`' own 10 s, or one slow remote would take every row with it.
 * An object so tests can shorten it.
 */
export const fleetTimeouts = { openMs: 5_000, memberMs: 9_500, /** One machine of a coordinator: less than a member's, so a silent machine is a row and the rest are listed */ machineMs: 8_000 };

/** How long this computer's Docker gets to say whether a branch has a container here, before a cloud machine is looked for */
const LOCAL_DOCKER_ASK_MS = 4_000;

function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  // The work goes on after a timeout; its late failure is nobody's to handle
  work.catch(() => undefined);
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ContainerError(message, 'remote-unreachable')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class ContainerCommand extends BaseCommand {
  private backend?: ContainerBackend;
  private readonly selections = new Map<string, BackendSelection>();
  private readonly secretsUnlock: SecretsUnlock;

  constructor(deps: { secretsUnlock?: SecretsUnlock } = {}) {
    super({
      name: 'container',
      aliases: ['ct'],
      description: 'Run a branch in a sandboxed container cloned from origin',
      arguments: '[action] [target] [extra...]',
      options: [
        { flags: '-c, --create', description: '[start] Create the branch in the container from origin/<base>' },
        { flags: '--base <ref>', description: '[start] Base for a new branch (default: preferences.defaultBaseBranch, else the repo default)' },
        { flags: '--image <img>', description: '[start] Use this image instead of the configured one' },
        { flags: '--publish <ports>', description: '[start] Publish container ports, e.g. 3000,5432' },
        { flags: '--rebuild', description: '[start] Rebuild the image and recreate the container (volumes are kept); [blueprint snapshot] snapshot again even when up to date' },
        { flags: '--no-snapshot', description: "[start] Neither build nor use the blueprint's snapshot (tools and setup run in the container)" },
        { flags: '--keep-on-error', description: '[start] Keep what a failed start created, for debugging' },
        { flags: '--no-hooks', description: "[start|remove|prune] Skip kunj hooks (see 'kunj hooks --help')" },
        { flags: '--no-status', description: '[list] Skip the per-container status exec (faster listing)' },
        { flags: '-a, --all', description: "[list] Show every repository's containers; [prune] prune every repository in ~/.kunj/repos.json" },
        { flags: '-f, --force', description: '[remove|prune|keep apply] Remove even when the container holds unpushed work (prune: and volumes without a container; keep apply: replace keep files changed in the container)' },
        { flags: '--dry-run', description: '[prune] Only list what would be removed (the default without --yes when stdout is not a terminal, or with --json)' },
        { flags: '--keep-awake', description: '[stop] On a cloud machine: stop the container but leave its machine running' },
        { flags: '--no-wake', description: 'On a cloud machine: fail rather than wake a sleeping machine' },
        { flags: '--keep-volumes', description: "[remove] Keep the workspace and home volumes (and the services' volumes); [start --rebuild] keep the volumes of services no longer declared" },
        { flags: '--follow', description: '[logs] Keep streaming new output' },
        { flags: '-n, --new-window', description: '[open] Open in a new editor window' },
        { flags: '--auto', description: '[forward] Forward every port the container starts listening on (>= 1024, not in container.forward.ignore)' },
        { flags: '--detach', description: '[forward --auto] Run the forwarder in the background; it exits when the container stops' },
        { flags: '--watch', description: "[refresh] Keep running the presets' host halves before what they made expires, until the container stops" },
        { flags: '--global', description: '[blueprint init] Write the host copy (~/.kunj/<repo>/blueprint.json) instead of .kunj/blueprint.json' },
        { flags: '-y, --yes', description: '[blueprint init] Accept the inferred blueprint and overwrite an existing file; [prune] remove without asking, also from a script or with --json' },
        { flags: '--no-bundle', description: '[blueprint snapshot] Clone from origin in the container instead of a bundle the host fetched (origin must be public)' },
        { flags: '--blueprint <path>', description: '[blueprint snapshot|status] Use this blueprint file instead of the resolved one' },
        { flags: '--session <id>', description: "[shell] Keep the shell in the container's tmux session sh-<id>; [agent|attach] one of several agents, tmux session agent-<id> (letters, digits, _ and -; up to 32)" },
        { flags: '--kill', description: '[shell|agent] End the --session tmux session, or without --session every shell (sh-*) or agent (agent, agent-*) session; exit 0 whether or not one existed or the container runs' },
        { flags: '--plan', description: '[agent] Print where the agent is in its plan (its task list as steps, subagents, branch changes) instead of running it; --session for one of several' },
        { flags: '--context <name>', description: 'Docker context (default: container.dockerContext)' },
        { flags: '--size <size>', description: '[start] On cloud machines: the size of a new machine (small, medium, large or a provider shape; default machine.size)' },
        { flags: '--machine <branch>', description: '[blueprint snapshot] On cloud machines: build on this branch\'s machine (default: the current branch\'s)' },
        { flags: '--remote <name>', description: 'Run on this kunj serve remote (kunj remote add; default: container.remote); "local" forces this machine\'s Docker, "machines" uses this machine\'s cloud machine coordinator (machine.provider)' },
      ],
      helpText: [
        'Actions:',
        '  start [branch]                       create or resume the branch\'s container',
        '  shell [branch] [--session <id>]      login shell in /workspace (kept in tmux session sh-<id>; --kill ends it)',
        '  exec [branch] -- <cmd...>            run a command in the container',
        '  agent [branch] [-- <args>]           start or reattach the agent\'s tmux session (--session <id>: agent-<id>; --kill ends it)',
        '  attach [branch]                      reattach to the agent\'s tmux session (--session <id>: agent-<id>)',
        '  open [branch] [--new-window]         attach the editor (worktree.editorCommand), starting it if stopped',
        '  forward [branch] <port>|<host>:<port>...  forward localhost ports into the container',
        '  forward [branch] <service>:<port>    forward a sidecar service\'s port (e.g. postgres:5432)',
        '  forward [branch] --auto [--detach]   forward each port the container listens on, as it appears',
        '  mcp [branch]                         bridge the host MCP servers of container.mcp (foreground)',
        "  refresh [branch] [--watch]           run the blueprint presets' host halves (credentials such as aws) again",
        '  keep apply [branch] [--force]        copy the keep files in again; --force also replaces copies changed in the container',
        '  logs [branch] [service] [--follow]   output of the container, or of one of its services',
        '  list                                 containers of this repository (the default)',
        '  stop [branch]                        stop, keeping the workspace',
        '  remove [branch]                      remove, refusing while work is unpushed',
        '  prune [--all] [--dry-run]            remove containers of branches gone from origin, orphans and old images',
        '  file read [branch] <path>            print a file of /workspace',
        '  file write [branch] <path>           write stdin to a file of /workspace (content on stdin)',
        '  token status                         where a new container\'s GitHub token comes from (never prints it)',
        '  cache [status|pull|push] [branch]    the repository\'s caches; pull/push copy them between a cloud machine and its coordinator\'s store',
        '  token setup                          run claude setup-token, check the token and store it for containers',
        '  token check                          whether the Claude Code token for containers works (one claude -p)',
        '',
        'Blueprint (how a new container is set up: tools, setup and maintain commands):',
        '  blueprint init [--global] [--yes]    infer one from this checkout and write .kunj/blueprint.json',
        '  blueprint snapshot [--base <ref>]    optional: build the snapshot ahead of time (--rebuild forces it)',
        '  blueprint status                     which blueprint, its hash and snapshot, stale or not',
        '  blueprint remove                     delete this repository\'s snapshot images',
        '',
        'The blueprint is read from .kunj/blueprint.json in this working tree, else',
        'origin/<default branch>:.kunj/blueprint.json, else ~/.kunj/<repo>/blueprint.json. A new',
        'container starts from its snapshot; start builds the snapshot first when there is none or the',
        'blueprint changed (the first start runs setup once), and falls back to running setup in the',
        'container if that fails. --no-snapshot skips the snapshot.',
        '',
        'Services (Postgres, Redis, ...) are declared in the blueprint\'s "services", container.services',
        'or the devcontainer\'s compose file; each runs next to the branch container on its own network',
        'and is reached by its name (postgres:5432). They are stopped and removed with the container.',
        '',
        'agent also starts a background forward --auto for the container (container.forward.auto: false',
        'turns that off). Forwards only ever listen on 127.0.0.1. With container.mcp set (host config,',
        'e.g. {"chrome": {}}), agent also bridges a browser MCP server on this machine into the',
        "container's Claude Code: a fixed set of browser tools, no file paths, downloads refused, and",
        "navigation only to the container's forwarded ports (or container.mcp.chrome.allowOrigins).",
        '',
        'Tokens: a new container gets GH_TOKEN, GITHUB_TOKEN or GITLAB_TOKEN from the host env when',
        'container.env names it. With none set and origin on GitHub, kunj forwards `gh auth token` as',
        'GH_TOKEN (container.useGhToken: false turns that off). The agent can use that token.',
        '',
        '[branch] defaults to the current branch. `ct` is short for `container`.',
      ].join('\n'),
    });
    this.secretsUnlock = deps.secretsUnlock ?? {};
  }

  async execute(action?: any, target?: any, extra?: any, options: ContainerOptions = {}): Promise<void> {
    // Commander passes (action, target, extra[], options, command); when fewer positionals
    // are supplied the options object shifts left. The variadic is an array, not the options.
    const args: unknown[] = [action, target, extra];
    const optIndex = args.findIndex(a => a !== undefined && a !== null && typeof a === 'object' && !Array.isArray(a));
    if (optIndex !== -1) {
      options = args[optIndex] as ContainerOptions;
      args.splice(optIndex);
    }
    [action, target, extra] = args as [string?, string?, unknown?];
    const rest: string[] = Array.isArray(extra) ? extra.map(String) : extra !== undefined ? [String(extra)] : [];
    if (options.json) this.jsonMode = true;

    try {
      const verb = (action || 'list').toLowerCase();
      if (!ACTIONS.includes(verb)) {
        throw new ContainerError(`Unknown container action '${action}'. Expected one of: ${ACTIONS.join(', ')}`);
      }
      await this.dispatch(verb, target, rest, options);
    } catch (caught) {
      const error = await this.explainDockerError(caught);
      const message = describeError(error).message;
      if (this.jsonMode) {
        // Always an object here (documented for `kunj ct`): the code is the start/hook code, else the error's jsonCode, else 'error'
        const jsonCode = (error as { jsonCode?: unknown } | null)?.jsonCode;
        const code = error instanceof StartError ? error.code : error instanceof HookError ? 'hook' : typeof jsonCode === 'string' ? jsonCode : 'error';
        process.stdout.write(JSON.stringify({ error: { code, message } }) + '\n');
        await this.closeBackends();
        process.exit(1);
      }
      // Every failure here is an outcome to report, not a crash: one line, no stack trace
      console.error(chalk.red(formatError(error)));
      process.exitCode = 1;
    } finally {
      await this.closeBackends();
    }
  }

  /** Close any remote tunnels opened by this command. */
  async closeBackends(): Promise<void> {
    const open = [...this.selections.values()];
    this.selections.clear();
    await Promise.all(open.map(s => s.close().catch(() => undefined)));
  }

  /** Close one selection (a fleet member that opened after its time was up). */
  private async closeSelection(key: string): Promise<void> {
    const selection = this.selections.get(key);
    if (!selection) return;
    this.selections.delete(key);
    await selection.close().catch(() => undefined);
  }

  // "docker ps failed: …" says little when the daemon is down; `docker info` says that clearly.
  // Asked only after a failure, so a working listing costs no extra subprocess.
  private async explainDockerError(error: unknown): Promise<unknown> {
    if (!this.backend || !(error instanceof Error) || !/^docker /.test(error.message)) return error;
    try {
      await this.backend.info();
      return error;
    } catch (info) {
      return info instanceof Error ? info : error;
    }
  }

  /**
   * The branch a command is about and whether it may wake or create that branch's cloud machine,
   * for a remote that coordinates machines (select-backend.ts). Listings never wake one.
   */
  private machineIntent?: { branch?: string; wake: boolean; create: boolean };

  private intentOf(verb: string, target: string | undefined, rest: string[], options: ContainerOptions): ContainerCommand['machineIntent'] {
    switch (verb) {
      case 'start':
        return { branch: target, wake: true, create: true };
      case 'exec':
        return { branch: this.splitCommand(target, rest).branch, wake: true, create: false };
      case 'agent':
        // --plan only reads: a sleeping machine has nothing new to say and is left asleep
        return { branch: this.splitCommand(target, rest).branch, wake: !options.plan, create: false };
      case 'forward':
        return { branch: !options.auto && isForwardSpec(target) ? undefined : target, wake: true, create: false };
      case 'shell':
      case 'attach':
      case 'open':
      case 'mcp':
      case 'refresh':
      case 'logs':
      case 'remove':
        return { branch: target, wake: true, create: false };
      case 'keep':
        // keep apply [branch]
        return { branch: rest[0], wake: true, create: false };
      case 'cache':
        // cache status|pull|push [branch]; status never wakes a machine
        return { branch: rest[0], wake: target === 'pull' || target === 'push', create: false };
      case 'file':
        // file read|write [branch] <path>: with two more arguments the first is the branch
        return { branch: rest.length >= 2 ? rest[0] : undefined, wake: true, create: false };
      case 'stop':
        return { branch: target, wake: false, create: false };
      case 'blueprint':
        // A machine has its own Docker, so a snapshot is built on one machine: the current branch's, or --machine's
        return target === 'snapshot' ? { branch: options.machine, wake: true, create: true } : undefined;
      default:
        return undefined;
    }
  }

  private async dispatch(verb: string, target: string | undefined, rest: string[], options: ContainerOptions): Promise<void> {
    this.machineIntent = this.intentOf(verb, target, rest, options);
    switch (verb) {
      case 'list':
        return this.list(options);
      case 'start':
        return this.start(target, options);
      case 'shell':
        return this.shell(target, options);
      case 'exec': {
        const split = this.splitCommand(target, rest);
        return this.exec(split.branch, split.command, options);
      }
      case 'agent': {
        const split = this.splitCommand(target, rest);
        return this.agent(split.branch, split.command, options);
      }
      case 'attach':
        return this.attach(target, options);
      case 'open':
        return this.open(target, options);
      case 'forward': {
        if (options.auto) return this.autoForward(target, rest, options);
        // `forward 3000` names a port, not a branch
        const specs = isForwardSpec(target) ? [target, ...rest] : rest;
        return this.forward(isForwardSpec(target) ? undefined : target, specs, options);
      }
      case 'mcp':
        return this.mcp(target, options);
      case 'refresh':
        return this.refresh(target, options);
      case 'logs':
        return this.logs(target, rest[0], options);
      case 'stop':
        return this.stop(target, options);
      case 'remove':
        return this.remove(target, options);
      case 'prune':
        return this.prune(options);
      case 'blueprint':
        return this.blueprint(target, options);
      case 'file':
        return this.file(target, rest, options);
      case 'token':
        return this.token(target, options);
      case 'cache':
        return this.cache(target, rest[0], options);
      case 'keep':
        return this.keepApply(target, rest[0], options);
    }
  }

  // Commander drops the `--`, so `exec -- ls -la` arrives as target 'ls'. Everything after
  // `--` on the command line is the command; a positional before it is the branch.
  private splitCommand(target: string | undefined, rest: string[]): { branch?: string; command: string[] } {
    const positionals = target === undefined ? rest : [target, ...rest];
    const dash = process.argv.indexOf('--');
    if (dash === -1) return { branch: target, command: rest };
    const count = process.argv.length - dash - 1;
    const split = Math.max(0, positionals.length - count);
    return { branch: split > 0 ? positionals[0] : undefined, command: positionals.slice(split) };
  }

  // ---------------------------------------------------------------------
  // shared
  // ---------------------------------------------------------------------

  private async context(options: ContainerOptions, loaded?: KunjConfigOf, extra: { listing?: boolean; tunnelTimeoutMs?: number } = {}): Promise<Context> {
    const config = loaded ?? (await loadResolvedConfig(process.cwd()));
    const root = getRepoCommonRoot();
    if (!root) throw new ContainerError(NOT_IN_REPO);
    // Credentials in the remote URL stay on the host (seed.ts strips them too)
    const originUrl = stripUserinfo(getOriginUrl() || '');
    const repo = { root, name: getRepoName() || path.basename(root), id: repoIdFromUrl(originUrl || root), originUrl };
    // No remote named or configured, and the branch has no container on this computer: when it has a
    // cloud machine, that is where it runs, and the command goes there without being told
    if (!remoteNameOf(options, config) && options.remote === undefined && !options.context && !extra.listing && this.machineIntent) {
      const found = await this.findBranchMachine(config, repo, this.machineIntent.branch).catch(() => undefined);
      if (found) {
        options.remote = LOCAL_MACHINES;
        this.progress(chalk.gray(`${found} runs on a cloud machine (--remote machines)`));
      }
    }
    const remote = remoteNameOf(options, config);
    // For a remote that coordinates cloud machines: this command's branch (the current one by default)
    const intent = remote ? this.machineIntent : undefined;
    const machine = intent
      ? { repo: repo.id, repoName: repo.name, branch: intent.branch || (await getCurrentBranch().catch(() => '')), wake: intent.wake && options.wake !== false, create: intent.create && options.wake !== false, size: options.size }
      : undefined;
    const key = remote ? `remote:${remote}${machine?.branch ? `:${machine.branch}` : ''}` : `docker:${options.context || config.container?.dockerContext || ''}`;
    let selection = this.selections.get(key);
    if (!selection) {
      selection = await selectBackend({ remote: options.remote, context: options.context, config, machine: machine?.branch ? machine : undefined, listing: extra.listing, tunnelTimeoutMs: extra.tunnelTimeoutMs,
        ...(machine?.branch && machine.create
          ? {
              machineHooks: {
                pre: (name: string, provider: string) => this.machineHook('pre-machine-create', machine.branch, name, provider, config, options),
                post: (name: string, provider: string) => this.machineHook('post-machine-create', machine.branch, name, provider, config, options),
              },
            }
          : {}),
      });
      this.selections.set(key, selection);
    }
    this.backend = selection.backend;
    // One more request to the coordinator, so only for a repository that has caches
    let cacheStore: CacheStore | undefined;
    if (selection.machine && Array.isArray(config.container?.caches) && config.container.caches.length) {
      cacheStore = await selection.machine.cacheSync().catch(err => {
        this.warn(`could not ask the coordinator for its cache store: ${(err as Error).message}`);
        return undefined;
      });
    }
    return { config, repo, backend: this.backend, dockerContext: selection.dockerContext, remote: selection.remote, machine: selection.machine, ...(selection.coordinator ? { coordinator: selection.coordinator } : {}), ...(cacheStore ? { cacheStore } : {}) };
  }

  /**
   * image-stale: a machine this command made booted a golden image baked for another blueprint, so
   * the start had to build the snapshot the image should have carried. Warned once, at the creation.
   */
  private async imageStale(ctx: Context, result: StartResult): Promise<boolean> {
    if (!ctx.machine?.created || !result.blueprint?.hash) return false;
    try {
      const newest = (await ctx.machine.images())[0];
      if (!newest?.blueprint || newest.blueprint === result.blueprint.hash) return false;
      this.warn(`image-stale: the machine image ${newest.name} was baked for an older blueprint, so this start built the snapshot itself. kunj machine image build bakes a current one.`);
      return true;
    } catch {
      return false; // a listing that failed is no reason to worry anyone
    }
  }

  /**
   * The branch (named, else the current one) when it has no container on this computer's Docker but
   * does have a cloud machine with this computer's coordinator. Asked only when machine.provider is
   * set; the machine is not woken by the question, but the local coordinator is started when none
   * runs (a sleeping machine can only be found, and later woken, through it). A branch that has a
   * machine goes there for `start` too: `--remote local` is how to get a local container instead.
   */
  private async findBranchMachine(config: KunjConfig, repo: Context['repo'], named: string | undefined): Promise<string | undefined> {
    if (typeof config.machine?.provider !== 'string' || !config.machine.provider) return undefined;
    const branch = named || (await getCurrentBranch().catch(() => ''));
    if (!branch) return undefined;
    const local = new LocalDockerBackend({ context: config.container?.dockerContext || undefined });
    // A listing, because it fails when Docker cannot be asked, and with a time limit, because a stuck
    // Docker never answers. A Docker that cannot say is no use for this command either: when the
    // branch has a machine, the command goes there, and says why
    let dockerSilent = false;
    try {
      const here = await within(local.list({ [LABEL.repo]: repo.id, [LABEL.branch]: branch }), LOCAL_DOCKER_ASK_MS, 'Docker did not answer');
      if (here.some(c => c.name === containerNames(repo.name, repo.id, branch).container)) return undefined;
    } catch {
      dockerSilent = true;
      local.killChildren?.();
    }
    const lookup = this.machineLookup ?? (async (r: Context['repo'], b: string) => {
      const { ensureLocalCoordinator } = await import('../lib/machines/local-coordinator');
      const access = await ensureLocalCoordinator(config);
      try {
        await access.client.locate({ repo: r.id, repoName: r.name, branch: b, wake: false, create: false });
        return true;
      } finally {
        await access.close();
      }
    });
    if (!(await lookup(repo, branch))) return undefined;
    if (dockerSilent) this.warn(`Docker on this computer did not answer, so ${branch} is run on its cloud machine.`);
    return branch;
  }

  /** Test seam: whether a branch has a cloud machine */
  machineLookup?: (repo: Context['repo'], branch: string) => Promise<boolean>;

  /** A machine hook, on this computer; a failing post-* hook is a warning, a failing pre-* one throws. */
  private async machineHook(name: 'pre-machine-create' | 'post-machine-create' | 'pre-machine-delete' | 'post-machine-delete', branch: string, machine: string, provider: string, config: KunjConfig, options: ContainerOptions): Promise<void> {
    await runActionHook(name, { branch, machine, provider }, { hooks: config.hooks, jsonMode: this.jsonMode, skip: options.hooks === false });
  }

  /** The options that make a background kunj use this command's backend */
  private backendArgs(ctx: Context): string[] {
    if (ctx.remote) return ['--remote', ctx.remote];
    return ctx.dockerContext ? ['--context', ctx.dockerContext] : [];
  }

  private names(ctx: Context, branch: string): ContainerNames {
    return containerNames(ctx.repo.name, ctx.repo.id, branch);
  }

  private async findMain(ctx: Context, branch: string): Promise<ContainerInfo | undefined> {
    const names = this.names(ctx, branch);
    const found = await ctx.backend.list({ [LABEL.repo]: ctx.repo.id, [LABEL.branch]: branch });
    return found.find(c => c.name === names.container);
  }

  private async requireMain(ctx: Context, branch: string): Promise<ContainerInfo> {
    const main = await this.findMain(ctx, branch);
    if (!main) {
      // Looked on this computer only: a branch on a cloud machine needs to be asked for there
      const elsewhere = !ctx.remote && typeof ctx.config.machine?.provider === 'string' && ctx.config.machine.provider ? ` If ${branch} runs on a cloud machine, add --remote machines (kunj ct list shows where each branch runs).` : '';
      throw new ContainerError(`No container for ${branch}${ctx.remote ? '' : ' on this computer'}. Start one with kunj ct start ${branch}.${elsewhere}`);
    }
    return main;
  }

  private async requireRunning(ctx: Context, branch: string): Promise<ContainerInfo> {
    const main = await this.requireMain(ctx, branch);
    if (main.state !== 'running') {
      throw new ContainerError(`The container for ${branch} is not running. Start it with kunj ct start ${branch}.`);
    }
    return main;
  }

  // Ports of the branch container are tunnelled through its network helper (same network
  // namespace, kunj's own code), never by exec-ing into the branch container: without it, nothing is forwarded
  private async requireHelper(ctx: Context, branch: string): Promise<ContainerInfo> {
    const names = this.names(ctx, branch);
    const found = await ctx.backend.list({ [LABEL.repo]: ctx.repo.id, [LABEL.branch]: branch });
    const helper = found.find(c => c.name === names.helper);
    if (helper?.state !== 'running') {
      throw new ContainerError(`The network helper of ${branch} is not running, so no port can be forwarded. Start it with kunj ct start ${branch}.`);
    }
    return helper;
  }

  private recordedOptions(info: ContainerInfo): { firewall?: string; user?: string; imageKind?: string; blueprintHash?: string; dind?: string } {
    return optionsLabel(info.labels);
  }

  // '' (an image without remoteUser, or --image) means the image's own USER: no `-u`, which
  // docker exec resolves to the same user the container was started as
  private userOf(info: ContainerInfo): string {
    return this.recordedOptions(info).user ?? '';
  }

  // target, else the current branch, else a picker (TTY only)
  private async resolveBranch(ctx: Context, target: string | undefined): Promise<string> {
    if (target) return target;
    const current = await getCurrentBranch();
    if (current) return current;
    if (this.jsonMode || !process.stdin.isTTY) {
      throw new ContainerError('No branch given, and this checkout is not on a branch. Name the branch, e.g. kunj ct shell <branch>.');
    }
    const containers = (await ctx.backend.list({ [LABEL.repo]: ctx.repo.id })).filter(c => this.isMain(c));
    let choices = containers.map(c => c.labels[LABEL.branch]).filter(Boolean);
    if (choices.length === 0) choices = await remoteBranches();
    if (choices.length === 0) throw new ContainerError('No branch given, and there is no branch container or origin branch to pick from. Name the branch, or create one with kunj ct start -c <branch>.');
    const inquirer = (await import('inquirer')).default;
    const { branch } = await inquirer.prompt([{ type: 'list', name: 'branch', message: 'Branch:', choices }]);
    return branch;
  }

  private isMain(c: ContainerInfo): boolean {
    return isMain(c);
  }

  // In --json mode progress and warnings go to stderr so stdout stays one JSON document
  private progress(message: string): void {
    if (this.jsonMode) process.stderr.write(message + '\n');
    else console.log(message);
  }

  private warn = (message: string): void => {
    this.progress(chalk.yellow(`⚠ ${message}`));
  };

  // ---------------------------------------------------------------------
  // start
  // ---------------------------------------------------------------------

  private async start(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const result = await this.startOrResume(ctx, branch, options);
    const imageStale = await this.imageStale(ctx, result);
    // Never fails the start: without a running container there is nothing to deliver to
    const running = await this.requireRunning(ctx, branch).catch(() => undefined);
    const host = running ? await this.hostPresets(ctx, branch, running, options) : undefined;

    if (this.jsonMode) {
      this.outputJSON({ ...result, branch, ...(imageStale ? { imageStale: true } : {}) });
      return;
    }

    console.log(chalk.green(`✓ Container ${result.names.container} ${result.created ? 'created' : 'resumed'}`));
    console.log(`  image     ${result.image}`);
    console.log(`  branch    ${branch}`);
    if (result.user) console.log(`  user      ${result.user}`);
    console.log(`  firewall  ${result.firewall}`);
    const bp = blueprintSummary(result.blueprint);
    if (bp) console.log(`  blueprint ${bp}`);
    for (const file of result.keptFiles) console.log(`  kept      ${file}`);
    for (const file of result.copiedFiles) console.log(`  copied    ${file}`);
    for (const file of host?.delivered ?? []) console.log(`  host      ${file}`);
    for (const port of result.publish) console.log(`  port      localhost:${port.host} → :${port.container}`);
    if (result.services?.length) console.log(`  services  ${result.services.join(', ')} (reach them by name from the container)`);
    if (result.dind) console.log(`  docker    ${result.dind} (dockerd inside the container)`);
    console.log('');
    // The next command must reach the same place: without the remote it would look on this computer
    const where = options.remote && options.remote !== 'local' ? ` --remote ${options.remote}` : '';
    console.log(`Next: kunj ct agent ${branch}${where}`);
    console.log(`      kunj ct shell ${branch}${where}`);
  }

  /** Creates or resumes the branch's container, with the create hooks and the snapshot; `start` and `open` share it. */
  private async startOrResume(ctx: Context, branch: string, options: ContainerOptions, extra: { keepStaleHelper?: boolean } = {}): Promise<StartResult> {
    const names = this.names(ctx, branch);
    const { config } = ctx;
    const publish = parsePublish(options.publish);

    let base: string | undefined;
    if (options.create) {
      base = options.base || config.preferences?.defaultBaseBranch || (await detectDefaultBranch(ctx.repo.root)) || undefined;
      base = base?.replace(/^origin\//, '');
    }

    const hookOptions = { hooks: config.hooks, jsonMode: this.jsonMode, skip: options.hooks === false };
    // The create hooks are for creating: resuming an existing container runs neither. --rebuild
    // recreates the container, so it counts. A failing pre hook throws and nothing is created.
    const willCreate = !!options.rebuild || (await ctx.backend.inspectLabels(names.container)) === null;
    // Docker-in-Docker that cannot or must not run here is refused before the hook, the snapshot and the push
    if (willCreate) await precheckDind(ctx.backend, config.container, { imageOverride: options.image });
    // A locked or corrupt vault, a multi-line env value or a bad file path fails the start before the
  // hook, the snapshot and anything created
    const secrets = await this.containerSecrets(branch);
    if (willCreate) await runActionHook('pre-container-create', { branch, container: names.container, image: '' }, hookOptions);

    // Asked here (the snapshot) and by startContainer (the hash, a devcontainer build): one git call
    let defaultBranchAsked: Promise<string | undefined> | undefined;
    const defaultBranch = () =>
      (defaultBranchAsked ??= detectDefaultBranch(ctx.repo.root).then(b => b?.replace(/^origin\//, '') || undefined));
    const worktreeRoot = await getGitRoot().catch(() => undefined);

    // A new container from a blueprint starts from its snapshot, built here when there is none for the
    // current hash. Resuming never builds; --image never uses a snapshot.
    let blueprint: ResolvedBlueprint | null | undefined;
    let snapshotHandled = false;
    if (willCreate && options.snapshot !== false && !options.image) {
      try {
        blueprint = await resolveBlueprint({ cwd: process.cwd(), repoRoot: worktreeRoot, repoKunjDir: getKunjDir(), defaultBranch: await defaultBranch() });
      } catch {
        blueprint = undefined; // startContainer resolves it again and reports the error as a failed start
      }
      if (blueprint) snapshotHandled = await this.ensureStartSnapshot(ctx, blueprint, await defaultBranch());
    }

    this.progress(chalk.blue(`Starting the container for '${branch}'...`));
    const result: StartResult = await startContainer(ctx.backend, {
      branch,
      create: !!options.create,
      base,
      imageOverride: options.image,
      publish,
      rebuild: !!options.rebuild,
      config,
      repo: ctx.repo,
      kunjVersion: getVersion(),
      hostEnv: process.env,
      cwd: process.cwd(),
      jsonMode: this.jsonMode,
      skipHooks: options.hooks === false,
      keepOnError: !!options.keepOnError,
      keepVolumes: !!options.keepVolumes,
      ...(extra.keepStaleHelper ? { keepStaleHelper: true } : {}),
      confirmPush: () => this.confirmPush(branch),
      warn: this.warn,
      defaultBranch,
      noSnapshot: options.snapshot === false,
      snapshotHandled,
      worktreeRoot,
      ...(blueprint !== undefined ? { blueprint } : {}),
      secrets,
      ...(ctx.cacheStore ? { cacheStore: ctx.cacheStore } : {}),
    });

    if (result.created) {
      await runActionHook('post-container-create', { branch, container: names.container, image: result.image }, hookOptions);
    }
    return result;
  }

  /**
   * The branch's container-targeted secrets: env values, rendered files and the stamp of the vault files
   * they came from. Nothing is unlocked when no vault file exists.
   */
  private async containerSecrets(branch: string): Promise<NonNullable<StartOptions['secrets']>> {
    const files = vaultFiles(getKunjDir(), getGlobalKunjDir());
    const stamp = vaultStamp([files.global, files.repo]);
    // Lazy: only start needs the key providers
    const { envOf, loadSecrets } = await import('../lib/secrets/resolve');
    const { renderFiles } = await import('../lib/secrets/deliver');
    const entries = await loadSecrets({ branch, target: 'container', ...this.secretsUnlock });
    const secrets = { env: envOf(entries), files: renderFiles(entries), stamp };
    checkSecrets(secrets);
    return secrets;
  }

  /** Builds a missing or stale snapshot before a start; true when the start's hints are covered. */
  private async ensureStartSnapshot(ctx: Context, blueprint: ResolvedBlueprint, defaultBranch: string | undefined): Promise<boolean> {
    if (!defaultBranch) {
      this.warn('cannot detect the default branch; the blueprint snapshot is not built');
      return false;
    }
    const ensured = await ensureSnapshot(ctx.backend, {
      ...this.snapshotInput(ctx, defaultBranch, blueprint, this.warn),
      log: m => this.progress(chalk.gray(m)),
      stale: 'rebuild',
    });
    if (ensured.failed) {
      this.warn(
        ensured.stale
          ? `Blueprint snapshot could not be rebuilt (${ensured.failed}); starting from the stale snapshot`
          : `Blueprint snapshot could not be built (${ensured.failed}); running tools and setup in the container instead`
      );
    }
    return true;
  }

  // Asked by startContainer when the branch is not on origin; it pushes on yes
  private async confirmPush(branch: string): Promise<boolean> {
    if (this.jsonMode || !process.stdin.isTTY) return false;
    const inquirer = (await import('inquirer')).default;
    const { push } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'push',
        message: `The container clones from origin, which does not have all of '${branch}'. Push it now?`,
        default: true,
      },
    ]);
    return push;
  }

  // ---------------------------------------------------------------------
  // shell / exec / agent / attach
  // ---------------------------------------------------------------------

  // --session <id>: the shell lives in the container's tmux session sh-<id> (one tmux server per
  // container, so no repo or branch in the name), reattached by `-A`, so it outlives the terminal
  private async shell(target: string | undefined, options: ContainerOptions): Promise<void> {
    const id = options.session !== undefined ? checkShellSessionId(options.session) : undefined;
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    if (options.kill) return this.killSessions(ctx, branch, id !== undefined ? `sh-${id}` : null, 'sh-*');
    const main = await this.requireRunning(ctx, branch);
    const user = this.userOf(main) || undefined;
    let argv = ['sh', '-lc', SHELL];
    if (id !== undefined && ctx.config.agent?.tmux !== false) {
      const probe = await ctx.backend.exec(main.id, ['sh', '-c', 'command -v tmux'], { user });
      if (probe.exitCode === 0) argv = agentArgv(`sh-${id}`, WORKSPACE, argv, {}, { status: ctx.config.agent?.tmuxStatus === true, container: true });
    }
    const r = await ctx.backend.exec(main.id, argv, this.interactive(main, id !== undefined || !!process.stdin.isTTY));
    process.exitCode = r.exitCode;
  }

  // End one tmux session (`name`), or with null every session matching the `case` pattern `all`.
  // Quiet whatever the outcome: no container, a stopped one, no tmux or no such session all mean
  // there is nothing left to end.
  private async killSessions(ctx: Context, branch: string, name: string | null, all: string): Promise<void> {
    const main = await this.findMain(ctx, branch);
    let killed = false;
    if (main?.state === 'running') {
      const user = this.userOf(main) || undefined;
      try {
        if (name) {
          killed = (await ctx.backend.exec(main.id, ['tmux', 'kill-session', '-t', `=${name}`], { user })).exitCode === 0;
        } else {
          killed = (await ctx.backend.exec(main.id, ['sh', '-c', killAllScript(all)], { user })).stdout.trim() !== '';
        }
      } catch {
        killed = false;
      }
    }
    if (this.jsonMode) this.outputJSON({ killed } satisfies ShellKillJson);
  }

  private async exec(target: string | undefined, command: string[], options: ContainerOptions): Promise<void> {
    if (command.length === 0) throw new ContainerError('Usage: kunj ct exec [branch] -- <command...>');
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    const r = await ctx.backend.exec(main.id, command, this.interactive(main, !!process.stdin.isTTY));
    process.exitCode = r.exitCode;
  }

  // --session <id>: one more agent, in tmux session agent-<id> with its own state file
  private async agent(target: string | undefined, args: string[], options: ContainerOptions): Promise<void> {
    const id = options.session !== undefined ? checkShellSessionId(options.session) : undefined;
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    if (options.kill) return this.killSessions(ctx, branch, id !== undefined ? `agent-${id}` : null, 'agent|agent-*');
    if (options.plan) return this.agentPlan(ctx, branch, id);
    const session = id !== undefined ? `agent-${id}` : 'agent';
    const stateFile = id !== undefined ? `${CONTAINER_AGENT_STATE_FILE}-${id}` : CONTAINER_AGENT_STATE_FILE;
    const main = await this.requireRunning(ctx, branch);
    if (ctx.config.container?.forward?.auto !== false && ctx.backend.features.localPorts && !forwarderFor(main)) {
      // The same checks as the foreground command: a detached forwarder's failure would go unseen
      const problem = await this.forwarderProblem(ctx, branch);
      if (problem) {
        this.warn(`Not forwarding ports: ${problem}`);
      } else {
        try {
          this.startForwarder(ctx, branch, main);
        } catch (err) {
          this.warn(`Could not start the port forwarder: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    await this.ensureBridge(ctx, branch, main);
    await this.hostPresets(ctx, branch, main, options);
    const user = this.userOf(main) || undefined;
    // The Claude Code hooks write the agent's state into the container's state file (read by STATUS_SCRIPT)
    const agentLine = agentCommandLine(ctx.config.container?.agentCommand, args);
    // The plan record (agent-plan.ts), read back by `kunj ct agent --plan`
    const withPlan = ctx.config.agent?.hooks !== false && ctx.config.agent?.plan !== false && isClaudeCommand(agentLine);
    const planVars = withPlan ? `KUNJ_AGENT_PLAN=${CONTAINER_AGENT_PLAN_FILE}${id !== undefined ? `-${id}` : ''} ${Object.entries(PLAN_ENV).map(([k, v]) => `${k}=${v}`).join(' ')} ` : '';
    const command = `KUNJ_AGENT_STATE=${stateFile} ${planVars}` + withAgentHooks(agentLine, stateFile, ctx.config.agent?.hooks !== false, withPlan);
    // agent.tmux false: run the agent directly, as when the image has no tmux (no warning), unless an
    // agent session from before the setting changed still runs: reattach rather than start a second agent
    const wantTmux = ctx.config.agent?.tmux !== false || await this.agentSessionRunning(ctx, main.id, user, session);
    const probe = wantTmux ? await ctx.backend.exec(main.id, ['sh', '-c', 'command -v tmux'], { user }) : { exitCode: 1 };
    if (wantTmux && probe.exitCode !== 0) {
      this.warn('tmux is not installed in the container; running the agent directly (it stops when you leave)');
    }
    // tmux runs a single command argument through the shell, so the setting keeps its quoting
    // -u: UTF-8 even when the image has no locale, so box-drawing glyphs render; -T hyperlinks where tmux has it (tmuxClientArgv)
    // window-size latest: an IDE terminal and a CLI one attached together follow the one used last, not the smaller
    // status off unless agent.tmuxStatus (see agentArgv)
    const argv = probe.exitCode === 0
      ? tmuxClientArgv(['new-session', '-A', '-s', session, command, ';', 'set-option', '-t', session, 'window-size', 'latest', ';', 'set-option', '-t', session, 'status', ctx.config.agent?.tmuxStatus === true ? 'on' : 'off'])
      : ['sh', '-lc', command];
    const r = await ctx.backend.exec(main.id, argv, this.interactive(main, true));
    process.exitCode = r.exitCode;
  }

  // The plan records in the container, one exec; none for a container that is not running
  private async containerPlans(ctx: Context, branch: string, id: string | undefined): Promise<AgentPlanItemJson[]> {
    const main = await this.findMain(ctx, branch);
    if (main?.state !== 'running') return [];
    const r = await ctx.backend.exec(main.id, ['sh', '-c', CONTAINER_PLAN_SCRIPT], { user: this.userOf(main) || undefined });
    return parseContainerPlans(r.stdout).filter(p => id === undefined || p.id === id).map(p => {
      const { branch: _branch, transcript: _transcript, ...plan } = reducePlan(p.text, ['/workspace']);
      return { session: p.session, id: p.id, branch, worktree: '/workspace', container: main.name, running: p.running, state: p.running ? p.state : null, ...plan };
    });
  }

  /** The plans of a branch container's agents, for `kunj agent overview --containers` (one instance per call). */
  async agentPlansJson(branch: string, options: { remote?: string; context?: string } = {}): Promise<AgentPlanItemJson[]> {
    this.jsonMode = true;
    // a coordinator remote needs the branch to find its machine; reading a plan never wakes one
    this.machineIntent = { branch, wake: false, create: false };
    try {
      return await this.containerPlans(await this.context({ ...options, json: true } as ContainerOptions), branch, undefined);
    } finally {
      await this.closeBackends();
    }
  }

  // `kunj ct agent --plan`
  private async agentPlan(ctx: Context, branch: string, id: string | undefined): Promise<void> {
    const plans = await this.containerPlans(ctx, branch, id);
    if (this.jsonMode) {
      this.outputJSON({ plans } satisfies AgentPlanJson);
      return;
    }
    if (plans.length === 0) console.log(chalk.dim(`No agent of ${branch} has a plan recorded`));
    for (const p of plans) {
      console.log(`${chalk.bold(p.title ?? branch)}  ${chalk.dim(p.session)}  ${p.running ? (p.state === 'waiting' ? chalk.yellow('waiting for input') : chalk.green('running')) : chalk.dim('not running')}`);
      if (p.steps.length === 0) console.log(chalk.dim('  no task list yet'));
      p.steps.forEach((st, i) => console.log(`  ${st.status === 'completed' ? chalk.green('✓') : i === p.current ? chalk.yellow('▶') : chalk.dim('○')} ${st.subject}`));
    }
  }

  // session is `agent` or `agent-<checked id>`, so it needs no quoting
  private async agentSessionRunning(ctx: { backend: ContainerBackend }, id: string, user: string | undefined, session = 'agent'): Promise<boolean> {
    return (await ctx.backend.exec(id, ['sh', '-c', `tmux has-session -t ${session} 2>/dev/null`], { user })).exitCode === 0;
  }

  private async attach(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const session = options.session !== undefined ? `agent-${checkShellSessionId(options.session)}` : 'agent';
    const main = await this.requireRunning(ctx, branch);
    if (ctx.config.agent?.tmux === false && !(await this.agentSessionRunning(ctx, main.id, this.userOf(main) || undefined, session))) {
      throw new ContainerError(`No agent session to attach to: agent.tmux is off, so kunj ct agent runs the agent in the terminal that started it. To use tmux, run kunj config --set agent.tmux=true --global.`);
    }
    const r = await ctx.backend.exec(main.id, tmuxClientArgv(['attach', '-t', session]), this.interactive(main, true));
    if (r.exitCode !== 0) throw new ContainerError(`No agent session ${session} in the container for ${branch}. Start one with kunj ct agent ${branch}${options.session !== undefined ? ` --session ${options.session}` : ''}.`);
  }

  // ---------------------------------------------------------------------
  // open
  // ---------------------------------------------------------------------

  private async open(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const names = this.names(ctx, branch);
    const found = await ctx.backend.list({ [LABEL.repo]: ctx.repo.id, [LABEL.branch]: branch });
    const main = found.find(c => c.name === names.container);
    if (!main) throw new ContainerError(`No container for ${branch}. Start one with kunj ct start ${branch}.`);
    if (ctx.remote && !ctx.backend.features.editorAttach) {
      throw new ContainerError(
        `kunj ct open cannot attach an editor to a container on remote ${ctx.remote}. Open the box through Remote-SSH and run kunj ct open there, or use kunj ct shell ${branch} --remote ${ctx.remote}.`,
        'remote-no-editor',
      );
    }
    // Only resumed: start's --rebuild, --create, --image and --publish never apply to open. Also when
    // just the helper or a service is down, so the editor finds it all up; a running helper is never
    // replaced here (an out-of-date one is only replaced by kunj ct start)
    if (needsResume(found, names)) {
      await this.startOrResume(ctx, branch, { hooks: options.hooks, context: options.context, json: options.json }, { keepStaleHelper: true });
    }

    const editor = (ctx.config.worktree?.editorCommand ?? 'code').trim();
    if (!editor) throw new ContainerError('worktree.editorCommand is empty, so there is no editor to open. Set it with kunj config --set worktree.editorCommand=code --global.');
    const user = this.userOf(main);
    if (ctx.config.container?.network?.allow?.length) {
      this.warn(
        'Firewall allowlist mode: the editor installs its server and extensions from the VS Code update and ' +
          'marketplace domains; add them to container.network.allow if the editor cannot connect'
      );
    }

    // Lazy: worktree.ts is not needed by the other actions
    const { isVSCodeLike, openWorktree } = await import('../lib/worktree');
    if (!isVSCodeLike(editor)) {
      const execLine = [
        'docker',
        ...(ctx.dockerContext ? ['--context', ctx.dockerContext] : []),
        'exec', '-it',
        ...(user ? ['-u', user] : []),
        '-w', WORKSPACE, main.name, 'sh', '-lc', shellQuote(SHELL),
      ].join(' ');
      if (this.jsonMode) {
        this.outputJSON({ success: true, branch, name: main.name, editor, uri: null, exec: execLine });
        return;
      }
      console.log(`${editor} cannot attach to a container; open a shell in it with:`);
      console.log(`  ${execLine}`);
      return;
    }

    if (ctx.dockerContext) {
      this.warn(`The editor finds the container through its own Docker context, not --context ${ctx.dockerContext}`);
    }
    this.writeEditorImageConfig(editor, main.image, user);
    const uri = attachedContainerUri(main.name, WORKSPACE);
    const opened = await openWorktree(editor, ['--folder-uri', uri], { newWindow: !!options.newWindow });
    if (!opened) throw new ContainerError(`Could not run ${editor}. Check that it is installed and on your PATH, or set worktree.editorCommand.`);

    if (this.jsonMode) {
      this.outputJSON({ success: true, branch, name: main.name, editor, uri, warning: EDITOR_CREDENTIALS_WARNING });
      return;
    }
    this.warn(EDITOR_CREDENTIALS_WARNING);
    console.log(chalk.green(`✓ Opened ${main.name} in ${editor}`));
  }

  // The Dev Containers extension takes the user and folder of an attached container from its image's
  // config. Written for each editor that is installed (its User dir exists), and always for this one.
  private writeEditorImageConfig(editor: string, image: string, user: string): void {
    const dirs = imageConfigPaths(os.homedir(), process.platform);
    const mine = path.basename(editor.split(/\s+/)[0]) === 'cursor' ? 1 : 0;
    dirs.forEach((dir, i) => {
      const userDir = path.dirname(path.dirname(path.dirname(dir)));
      if (i !== mine && !fs.existsSync(userDir)) return;
      try {
        writeImageConfig(dir, image, { ...(user ? { remoteUser: user } : {}), workspaceFolder: WORKSPACE });
      } catch (err) {
        this.warn(`Could not write the editor's container config in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private interactive(main: ContainerInfo, tty: boolean) {
    return {
      tty,
      stdin: 'inherit' as const,
      stdout: 'inherit' as const,
      stderr: 'inherit' as const,
      user: this.userOf(main) || undefined,
      workdir: WORKSPACE,
      // The host's terminal type and a UTF-8 locale, so TUIs render the same inside (none of these are secrets)
      env: {
        TERM: process.env.TERM || 'xterm-256color',
        ...(process.env.COLORTERM ? { COLORTERM: process.env.COLORTERM } : {}),
        LANG: 'C.UTF-8',
      },
    };
  }

  // ---------------------------------------------------------------------
  // forward
  // ---------------------------------------------------------------------

  private async forward(target: string | undefined, specTexts: string[], options: ContainerOptions): Promise<void> {
    if (specTexts.length === 0) throw new ContainerError('Usage: kunj ct forward [branch] <port>|<hostPort>:<port>|<service>:<port>...');
    const specs = specTexts.map(text => {
      const svc = PORT_SPEC.test(text) ? null : SERVICE_SPEC.exec(text);
      return svc ? { service: svc[1], ...parseForwardSpec(svc[2]) } : { service: undefined, ...parseForwardSpec(text) };
    });
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    const helper = specs.some(s => !s.service) ? await this.requireHelper(ctx, branch) : undefined;
    if (helper && (await ctx.backend.exec(helper.id, ['sh', '-c', 'command -v socat'])).exitCode !== 0) {
      throw new ContainerError(HELPER_NO_SOCAT);
    }

    // A service is tunnelled into through its own container, with whichever of socat, bash or nc it has
    const services = specs.some(s => s.service) ? await findServices(ctx.backend, this.names(ctx, branch), { repoId: ctx.repo.id, branch }) : [];
    const tunnels = new Map<string, { id: string; tool: 'socat' | 'bash' | 'nc' }>();
    for (const name of new Set(specs.map(s => s.service).filter((s): s is string => !!s))) {
      const svc = services.find(c => c.name === serviceNames(this.names(ctx, branch), name).container);
      if (!svc) throw new ContainerError(`${branch} has no service ${name}; services: ${describeServices(services).map(s => s.name).join(', ') || 'none'}.`);
      if (svc.state !== 'running') throw new ContainerError(`Service ${name} is not running. Start it with kunj ct start ${branch}.`);
      const tool = parseTunnelProbe((await ctx.backend.exec(svc.id, ['sh', '-c', TUNNEL_PROBE])).stdout);
      if (!tool) {
        throw new ContainerError(
          `The ${name} image has none of socat, bash or nc, so its port cannot be tunnelled. ` +
            `Reach it from the branch container instead (kunj ct exec ${branch} -- ...), or run a forwarder there.`
        );
      }
      tunnels.set(name, { id: svc.id, tool });
    }

    const forwarders: Array<{ container: number; service?: string; forwarder: Forwarder }> = [];
    try {
      for (const spec of specs) {
        const tunnel = spec.service ? tunnels.get(spec.service)! : undefined;
        const forwarder = tunnel
          ? await forwardPort(ctx.backend, tunnel.id, spec, { hasSocat: false, tool: tunnel.tool })
          : await forwardPort(ctx.backend, helper!.id, spec, { hasSocat: true });
        forwarders.push({ container: spec.container, ...(spec.service ? { service: spec.service } : {}), forwarder });
      }
    } catch (error) {
      await Promise.all(forwarders.map(f => f.forwarder.close()));
      throw error;
    }

    const list = forwarders.map(f => ({ container: f.container, host: f.forwarder.hostPort, ...(f.service ? { service: f.service } : {}) }));
    // Registered under this process, as --auto's are, so `list` and the IDE see them
    const pid = process.pid;
    const record = () =>
      updateForwards(rs => [
        ...rs.filter(r => r.pid !== pid),
        ...list.map(f => ({ ...forwarderRecord(pid, main, f.container, f.host), ...(f.service ? { service: f.service } : {}) })),
      ]);
    try {
      record();
    } catch (err) {
      this.warn(`Could not record the forwards: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.jsonMode) {
      this.outputJSON({ forwards: list });
    } else {
      for (const f of list) console.log(`localhost:${f.host} → ${f.service ?? ''}:${f.container}`);
      console.log(chalk.gray('Forwarding; press Ctrl-C to stop'));
    }

    await new Promise<void>(resolve => {
      const stop = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        try {
          updateForwards(rs => rs.filter(r => r.pid !== pid));
        } catch {
          // a dead pid's entries are pruned on the next read anyway
        }
        Promise.all(forwarders.map(f => f.forwarder.close())).then(() => resolve(), () => resolve());
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    process.exit(0);
  }

  // Why a forwarder could not work, if it could not: the network helper must run and have socat
  private async forwarderProblem(ctx: Context, branch: string): Promise<string | undefined> {
    try {
      const helper = await this.requireHelper(ctx, branch);
      if ((await ctx.backend.exec(helper.id, ['sh', '-c', 'command -v socat'])).exitCode !== 0) return HELPER_NO_SOCAT;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return undefined;
  }

  // `forward --auto --detach` in a background kunj, registered at once (port 0 marks the forwarder)
  // so a second agent sees it before the child has written anything itself
  private startForwarder(ctx: Context, branch: string, main: ContainerInfo): number {
    const pid = spawnDetached(['ct', 'forward', branch, '--auto', ...this.backendArgs(ctx)], detachedLogFile(main.name, 'forward'));
    updateForwards(rs => [...rs.filter(r => r.pid !== pid), forwarderRecord(pid, main, 0, 0)]);
    return pid;
  }

  private async autoForward(target: string | undefined, rest: string[], options: ContainerOptions): Promise<void> {
    if (rest.length > 0 || isForwardSpec(target)) {
      throw new ContainerError('forward --auto takes no ports; it forwards whatever listens in the container. Drop the ports, or leave out --auto.');
    }
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    const helper = await this.requireHelper(ctx, branch);

    if (options.detach) {
      // One auto-forwarder per container: a second would forward every port again on other host ports
      const existing = forwarderFor(main);
      const pid = existing ?? this.startForwarder(ctx, branch, main);
      if (this.jsonMode) {
        this.outputJSON({ success: true, branch, pid, ...(existing !== undefined ? { alreadyRunning: true } : {}) });
      } else if (existing !== undefined) {
        console.log(chalk.green(`✓ The ports of ${branch} are already forwarded in the background (pid ${pid})`));
      } else {
        console.log(chalk.green(`✓ Forwarding ports of ${branch} in the background (pid ${pid})`));
      }
      return;
    }

    const pid = process.pid;
    const others = (rs: ForwardRecord[]) => rs.filter(r => r.pid !== pid);
    const live = new Map<number, number>(); // container port -> host port
    // Ports published with `start -p` are reachable already. The helper's listeners for services on
    // localhost (G2) are not the app's: forwarding them would put the branch's database on this
    // computer's port, over whatever runs there.
    // Read from the helper that runs the listeners, so the list is exactly what listens
    // (printenv exits 1 when the helper has no services). When the helper cannot be asked, the ports
    // the services record in their labels: never an empty list that would forward them all
    const local = await ctx.backend.exec(helper.id, ['printenv', 'KUNJ_LOCAL_PORTS']).catch(() => null);
    const servicePorts = local
      ? local.stdout.split(/\s+/).map(p => Number(p.split('=')[0])).filter(p => Number.isInteger(p) && p > 0)
      : describeServices([
        ...(await findServices(ctx.backend, this.names(ctx, branch), { repoId: ctx.repo.id, branch })),
        ...(await listShared(ctx.backend, ctx.repo.id)),
      ]).flatMap(s => (s.port === null ? [] : [s.port]));
    const ignore = [...new Set([...autoForwardIgnore(ctx.config.container?.forward?.ignore, main.ports), ...servicePorts])];
    updateForwards(rs => [...others(rs), forwarderRecord(pid, main, 0, 0)]);
    if (!this.jsonMode) console.log(chalk.gray(`Forwarding the ports ${branch} listens on; press Ctrl-C to stop`));

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      await runAutoForward(ctx.backend, { main: main.id, helper: helper.id }, {
        ignore,
        signal: controller.signal,
        onError: this.warn,
        onChange: change => {
          if (change.event === 'add') live.set(change.port, change.hostPort);
          else live.delete(change.port);
          try {
            // All of this forwarder's entries from memory, so each write also repairs an update
            // another forwarder's concurrent write may have lost
            updateForwards(rs => [
              ...others(rs),
              forwarderRecord(pid, main, 0, 0),
              ...[...live].map(([port, hostPort]) => forwarderRecord(pid, main, port, hostPort)),
            ]);
          } catch (err) {
            // the forward itself works; only `list` will not show it
            this.warn(`Could not record the forward: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (this.jsonMode) {
            process.stdout.write(JSON.stringify(change) + '\n');
          } else if (change.event === 'add') {
            console.log(chalk.green(`+ localhost:${change.hostPort} → ${change.port}`));
          } else {
            console.log(chalk.gray(`- localhost:${change.hostPort} → ${change.port} (closed)`));
          }
        },
      });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      updateForwards(others);
    }
    process.exit(0);
  }

  // ---------------------------------------------------------------------
  // refresh: preset host halves (docs/specs/preset-host-half.md)
  // ---------------------------------------------------------------------

  /**
   * Runs the host halves of the blueprint's presets and delivers their files; then, unless this is the
   * refresher itself, makes sure a detached `ct refresh --watch` runs when one asked to run again.
   * Never fails the command: a missing credential is a warning.
   */
  private async hostPresets(ctx: Context, branch: string, main: ContainerInfo, options: ContainerOptions, self = false): Promise<HostPresetsResult | undefined> {
    let presets: Preset[];
    let tools: Blueprint['tools'];
    try {
      const bp = await this.resolveBlueprint(options, (await detectDefaultBranch(ctx.repo.root))?.replace(/^origin\//, '') || undefined);
      if (!bp) return undefined;
      tools = bp.blueprint.tools;
      const repoRoot = await getGitRoot().catch(() => undefined);
      presets = (await resolvePresets(orderTools(tools), { repoRoot, globalKunjDir: getGlobalKunjDir(), warn: this.warn })).filter(p => p.hostPath);
    } catch (err) {
      this.warn(`Could not run the presets' host halves: ${err instanceof Error ? err.message : String(err)}`);
      // The refresher tries again later rather than ending: one failed blueprint read must not leave
      // credentials to expire
      return self ? { delivered: [], failed: ['blueprint'], refreshInMs: 5 * MIN_REFRESH_MS } : undefined;
    }
    if (!presets.length) return undefined;
    const result = await runHostPresets(ctx.backend, main.id, this.userOf(main), presets, tools, this.warn);
    if (!self && result.refreshInMs !== undefined && !refresherFor(main.name)) {
      try {
        const pid = spawnDetached(['ct', 'refresh', branch, '--watch', ...this.backendArgs(ctx)], detachedLogFile(main.name, 'refresh'));
        updateRefreshers(rs => [...rs.filter(r => r.pid !== pid), { pid, container: main.name }]);
      } catch (err) {
        this.warn(`Could not start the background refresher: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }

  private async keepApply(sub: string | undefined, target: string | undefined, options: ContainerOptions): Promise<void> {
    if (sub !== 'apply') throw new ContainerError('Usage: kunj ct keep apply [branch] [--force]');
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    const r = await syncKeepFiles(ctx.backend, main.id, this.userOf(main), { force: !!options.force });
    if (this.jsonMode) {
      this.outputJSON({ branch, ...r });
      return;
    }
    if (!r.applied.length && !r.same.length && !r.kept.length) console.log('No keep files (kunj worktree keep add stores one).');
    for (const f of r.applied) console.log(`  applied   ${f}`);
    for (const f of r.same) console.log(chalk.gray(`  same      ${f}`));
    if (r.kept.length) this.warn(keptWarning(r.kept, branch));
    if (r.failed.length) {
      this.warn(`could not write ${r.failed.join(', ')} into /workspace`);
      process.exitCode = 1;
    }
  }

  private async refresh(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    if (!options.watch) {
      const result = await this.hostPresets(ctx, branch, main, options);
      if (this.jsonMode) {
        this.outputJSON({ branch, delivered: result?.delivered ?? [], failed: result?.failed ?? [] });
        return;
      }
      if (!result) console.log('No preset of the blueprint has a host half.');
      for (const file of result?.delivered ?? []) console.log(`  host      ${file}`);
      if (result?.failed.length) process.exitCode = 1;
      return;
    }
    // --watch: one refresher per container, bound to this run of it
    const other = refresherFor(main.name, undefined, process.pid);
    if (other) throw new ContainerError(`A refresher for ${branch} is already running (pid ${other}).`);
    updateRefreshers(rs => [...rs.filter(r => r.pid !== process.pid), { pid: process.pid, container: main.name }]);
    const run = await ctx.backend.containerRun(main.id);
    if (!run) return;
    for (;;) {
      const result = await this.hostPresets(ctx, branch, main, options, true);
      if (result?.refreshInMs === undefined) return;
      const wakeAt = Date.now() + result.refreshInMs;
      // Checked every minute, so a stopped or restarted container ends the refresher soon
      while (Date.now() < wakeAt) {
        await new Promise(r => setTimeout(r, Math.min(MIN_REFRESH_MS, Math.max(0, wakeAt - Date.now()))));
        const now = await ctx.backend.containerRun(main.id).catch(() => null);
        if (!now || now.state !== 'running' || now.startedAt !== run.startedAt) return;
      }
    }
  }

  // ---------------------------------------------------------------------
  // mcp
  // ---------------------------------------------------------------------

  // The container's Claude Code config first (so the agent sees the entry), then a detached
  // `ct mcp` unless one already runs, registered at once like the forwarder. Nothing without container.mcp.
  private async ensureBridge(ctx: Context, branch: string, main: ContainerInfo): Promise<void> {
    const servers = mcpServers(ctx.config.container?.mcp, this.warn);
    if (servers.length === 0) return;
    try {
      await installMcpConfig(ctx.backend, main.id, this.userOf(main), servers.map(s => s.name));
    } catch (err) {
      this.warn(`Could not add the MCP servers to the container's Claude Code config: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bridgeFor(main.name)) return;
    try {
      const pid = spawnDetached(['ct', 'mcp', branch, ...this.backendArgs(ctx)], detachedLogFile(main.name, 'mcp'));
      updateBridges(rs => [...rs.filter(r => r.pid !== pid), ...servers.map(s => ({ pid, container: main.name, name: s.name }))]);
    } catch (err) {
      this.warn(`Could not start the MCP bridge: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async mcp(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireRunning(ctx, branch);
    const servers = mcpServers(ctx.config.container?.mcp, this.warn);
    if (servers.length === 0) {
      throw new ContainerError('container.mcp has no server to bridge. Set it in the global config (~/.kunj/config.json), e.g. "container": {"mcp": {"chrome": {}}}.');
    }
    const pid = process.pid;
    const other = bridgeFor(main.name, undefined, pid);
    if (other) throw new ContainerError(`An MCP bridge for ${branch} is already running (pid ${other}).`);

    const user = this.userOf(main);
    try {
      await installMcpConfig(ctx.backend, main.id, user, servers.map(s => s.name));
    } catch (err) {
      this.warn(`Could not add the MCP servers to the container's Claude Code config: ${err instanceof Error ? err.message : String(err)}`);
    }
    const others = (rs: BridgeRecord[]) => rs.filter(r => r.pid !== pid);
    updateBridges(rs => [...others(rs), ...servers.map(s => ({ pid, container: main.name, name: s.name }))]);
    this.progress(chalk.gray(`Bridging ${servers.map(s => s.name).join(', ')} into ${branch} (one session at a time); press Ctrl-C to stop`));

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // A closed terminal too: the bridge stops and its temp profile is removed
    process.on('SIGHUP', stop);
    // The container's forwarded and published ports, read at every check: what the browser may open
    // by default, and what the agent is told when it connects
    const ports = () => [
      ...readForwards().filter(r => r.port > 0 && recordIsFor(r, main)).map(r => ({ port: r.port, hostPort: r.hostPort })),
      ...main.ports.map(p => ({ port: p.container, hostPort: p.host })),
    ];
    try {
      await Promise.all(
        servers.map(s =>
          runBridge(ctx.backend, main.id, s.name, s.cfg, {
            user,
            signal: controller.signal,
            forwardedPorts: () => ports().map(p => p.hostPort),
            instructions: () => portHint(ports()),
            log: m => this.progress(chalk.gray(m)),
          }).catch(err => {
            this.warn(`MCP ${s.name}: ${err instanceof Error ? err.message : String(err)}`);
            process.exitCode = 1;
          })
        )
      );
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      process.off('SIGHUP', stop);
      updateBridges(others);
    }
    process.exit(process.exitCode ?? 0);
  }

  // ---------------------------------------------------------------------
  // logs
  // ---------------------------------------------------------------------

  private async logs(target: string | undefined, service: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireMain(ctx, branch);
    let id = main.id;
    if (service) {
      const services = await findServices(ctx.backend, this.names(ctx, branch), { repoId: ctx.repo.id, branch });
      const svc = services.find(c => c.name === serviceNames(this.names(ctx, branch), service).container);
      if (!svc) throw new ContainerError(`${branch} has no service ${service}; services: ${describeServices(services).map(s => s.name).join(', ') || 'none'}.`);
      id = svc.id;
    }
    if (this.jsonMode) {
      // One NDJSON object per line; service is null for the branch container itself
      await ctx.backend.logs(id, {
        follow: !!options.follow,
        onLine: (stream, line) => process.stdout.write(JSON.stringify({ service: service ?? null, stream, line }) + '\n'),
      });
      return;
    }
    await ctx.backend.logs(id, { follow: !!options.follow });
  }

  // ---------------------------------------------------------------------
  // list
  // ---------------------------------------------------------------------

  private async list(options: ContainerOptions): Promise<void> {
    const commonDir = getRepoCommonDir();
    if (commonDir) recordRepo(commonDir);
    const { json, mains, helpers } = await this.collectList(options);
    const { containers, orphans } = json;

    if (this.jsonMode) {
      this.outputJSON(json);
      return;
    }

    console.log(chalk.blue(options.all ? 'Containers (all repositories):' : `Containers for ${json.repo}:`));
    console.log(chalk.gray('─'.repeat(70)));
    if (containers.length === 0 && !json.machines?.length) {
      console.log(chalk.gray('  none'));
    }
    containers.forEach((c, i) => {
      const running = c.state === 'running';
      let line = `${running ? chalk.green('●') : chalk.gray('○')} ${chalk.white(c.branch)}  ${running ? chalk.green(c.state) : chalk.gray(c.state)}  ${chalk.gray(c.image)}`;
      if (c.blueprint) line += c.blueprint.stale ? chalk.yellow('  [blueprint stale]') : chalk.cyan('  [blueprint]');
      if (c.dind !== 'off') line += chalk.magenta(`  [dind ${c.dind}]`);
      if (c.machine) line += chalk.blue(`  [machine ${c.machine.size}]`);
      else if (c.remote) line += chalk.blue(`  [on ${c.remote}]`);
      if (c.agent.running) line += chalk.cyan('  [agent]');
      if (c.workspace.ahead) line += chalk.cyan(`  +${c.workspace.ahead} ahead`);
      if (c.workspace.dirty) line += chalk.yellow('  dirty');
      if (c.status === 'timeout' || c.status === 'error') line += chalk.red(`  status ${c.status}`);
      if (c.bridges.length) line += chalk.cyan(`  [mcp ${c.bridges.map(b => b.name).join(' ')}]`);
      if (c.ports.length) line += '  ' + c.ports.map(p => `${p.host}→${p.container}`).join(' ');
      if (c.services.length) {
        line += '  ' + c.services.map(svc => (svc.state === 'running' ? chalk.cyan(svc.name) : chalk.yellow(`${svc.name} ${svc.state}`))).join(' ');
      }
      const helper = helpers.get(`${mains[i].name}-net-helper`);
      if (running && helper?.state !== 'running') line += chalk.red('  [firewall helper down]');
      console.log(line);
    });
    for (const m of json.machines ?? []) {
      const asleep = m.state === 'suspended' || m.state === 'stopped';
      console.log(`${chalk.gray('○')} ${chalk.white(m.branch)}  ${chalk.gray(`machine ${m.state}`)}  ${chalk.gray(m.size)}${asleep ? chalk.gray(`  (kunj ct start ${m.branch} wakes it)`) : ''}`);
    }
    if (orphans.length) {
      console.log(chalk.yellow(`orphans: ${orphans.length} (${orphans.map(o => o.name).join(', ')}); run kunj ct prune`));
    }
    for (const b of json.backends ?? []) {
      if (b.available) continue;
      console.log(chalk.yellow(b.remote ? `remote ${b.remote} did not answer, its containers are not listed: ${b.message}` : `Docker on this machine did not answer, its containers are not listed: ${b.message}`));
    }
    console.log('');
    console.log(chalk.gray("Tip: Use 'kunj ct start <branch>' to start a container"));
  }

  /** `kunj ct list --json` of this repository, for `kunj worktree list --containers` */
  async listJson(options: { status?: boolean; context?: string; remote?: string } = {}): Promise<ContainerListJson> {
    // Its caller prints one JSON document: any progress or warning goes to stderr
    this.jsonMode = true;
    try {
      return (await this.collectList(options)).json;
    } finally {
      await this.closeBackends();
    }
  }

  /**
   * For `kunj search --in containers`: `git grep` in /workspace of this repository's running branch
   * containers (of `branches` when given), as the sandbox user. A stopped container is not started.
   * Once `signal` aborts no new exec starts and the running ones end.
   */
  async searchJson(q: SearchQuery, branches: string[] = [], signal?: AbortSignal): Promise<{ sources: SearchSourceJson[]; searched: number; stopped: string[] }> {
    this.jsonMode = true;
    try {
      const ctx = await this.context({});
      const mains = (await ctx.backend.list({ [LABEL.repo]: ctx.repo.id }))
        .filter(c => this.isMain(c))
        // A snapshot being built (`<branch>:snapshot`) is not a branch's container
        .filter(c => !c.labels[LABEL.branch]?.endsWith(':snapshot'))
        .filter(c => branches.length === 0 || branches.includes(c.labels[LABEL.branch]));
      const running = mains.filter(c => c.state === 'running');
      const sources = await mapLimit(running, 4, async (c): Promise<SearchSourceJson> => {
        const base = { kind: 'container' as const, branch: c.labels[LABEL.branch] ?? null, container: c.name };
        if (signal?.aborted) return { ...base, matches: [], truncated: false, error: 'not searched (timed out)' };
        try {
          return { ...base, ...(await grepContainer(ctx.backend, c.id, this.userOf(c) || undefined, q, signal)) };
        } catch (error) {
          return { ...base, matches: [], truncated: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
      return {
        sources,
        searched: running.length,
        stopped: mains.filter(c => c.state !== 'running').map(c => c.labels[LABEL.branch]).sort(),
      };
    } finally {
      await this.closeBackends();
    }
  }

  /**
   * Run `script` (SESSIONS_SCRIPT) as the sandbox user in every running branch container of every
   * repository; stdout null when the exec failed. For `kunj sessions --containers`.
   */
  async sessionsExec(script: string, signal?: AbortSignal): Promise<Array<{ container: string; repoId: string | null; branch: string | null; stdout: string | null }>> {
    this.jsonMode = true;
    try {
      const ctx = await this.context({});
      const running = (await ctx.backend.list({}))
        .filter(c => c.labels[LABEL.repo] && this.isMain(c) && c.state === 'running')
        .filter(c => !c.labels[LABEL.branch]?.endsWith(':snapshot'));
      return await mapLimit(running, 4, async c => {
        const base = { container: c.name, repoId: c.labels[LABEL.repo] ?? null, branch: c.labels[LABEL.branch] ?? null };
        if (signal?.aborted) return { ...base, stdout: null };
        try {
          const r = await ctx.backend.exec(c.id, ['sh', '-c', script], { user: this.userOf(c) || undefined, timeoutMs: 5000 });
          return { ...base, stdout: r.exitCode === 0 ? r.stdout : null };
        } catch {
          return { ...base, stdout: null };
        }
      });
    } finally {
      await this.closeBackends();
    }
  }

  /** End tmux session `session` (already checked against CONTAINER_SESSION) in the running branch container `name`. */
  async killContainerSession(name: string, session: string, ifDetached = false, detachedScript = ''): Promise<void> {
    this.jsonMode = true;
    try {
      const ctx = await this.context({});
      const c = (await ctx.backend.list({})).find(x => x.name === name && x.labels[LABEL.repo] && this.isMain(x));
      if (!c) throw new ContainerError(`No branch container named ${name}`);
      if (c.state !== 'running') throw new ContainerError(`${name} is not running`);
      const cmd = ifDetached ? ['sh', '-c', detachedScript, 'sh', session] : ['tmux', 'kill-session', '-t', `=${session}`];
      const r = await ctx.backend.exec(c.id, cmd, { user: this.userOf(c) || undefined, timeoutMs: 5000 });
      if (r.exitCode === 3) throw new ContainerError('a terminal is attached; left running');
      if (r.exitCode !== 0) throw new ContainerError(`No session ${session} in ${name}`);
    } finally {
      await this.closeBackends();
    }
  }

  /** Kill docker calls still running (a wedged daemon) and close remote tunnels, so the process can exit */
  abortDockerCalls(): void {
    if (this.backend instanceof LocalDockerBackend) this.backend.killChildren();
    // A fleet listing opens several backends: the wedged daemon may not be the last one opened
    for (const s of this.selections.values()) if (s.backend instanceof LocalDockerBackend) s.backend.killChildren();
    void this.closeBackends();
  }

  /**
   * The listing. With --remote or --context: that one backend. Without: the fleet, this Mac's Docker
   * and every remote in ~/.kunj/remotes.json asked in parallel (docs/specs/multi-remote-containers.md).
   * A member that does not answer is in `backends` with `available: false`; when none answers the
   * default backend's error is thrown, as a listing of one backend always did.
   */
  private async collectList(options: ContainerOptions): Promise<{ json: ContainerListJson; mains: ContainerInfo[]; helpers: Map<string, ContainerInfo> }> {
    const config = await loadResolvedConfig(process.cwd());
    const describe = (ctx: Context) => ({
      kind: ctx.remote ? ('remote' as const) : ('docker' as const),
      context: ctx.dockerContext || 'default',
      ...(ctx.remote ? { remote: ctx.remote } : {}),
      features: ctx.backend.features,
    });
    if (options.remote !== undefined || options.context) {
      const ctx = await this.context(options, config, { listing: true });
      const part = await this.collectMember(ctx, options);
      const backend = describe(ctx);
      return {
        json: { repo: ctx.repo.name, backend, backends: [{ ...backend, available: true }], containers: part.containers, ...(part.machines ? { machines: part.machines } : {}), orphans: part.orphans },
        mains: part.mains,
        helpers: part.helpers,
      };
    }

    const defaultRemote = remoteNameOf({}, config);
    // A remotes.json that cannot be read must not take this machine's listing with it
    let remoteNames: string[] = [];
    try {
      remoteNames = Object.keys(readRemotes()).sort();
    } catch (error) {
      console.error(chalk.yellow(`Remotes not listed: ${describeError(error).message}`));
    }
    // This Mac first, then the remotes by name: the order of `backends` and of the rows
    // ...and this machine's own coordinator, when it has a provider (started on demand, as for any machine command)
    const ownMachines = typeof config.machine?.provider === 'string' && config.machine.provider && !remoteNames.includes(LOCAL_MACHINES) ? [LOCAL_MACHINES] : [];
    const members: Array<string | undefined> = [undefined, ...ownMachines, ...remoteNames];
    const asked = await Promise.all(
      members.map(async (name): Promise<{ name: string | undefined; ctx?: Context; part?: ListPart; error?: unknown }> => {
        let ctx: Context | undefined;
        try {
          // A remote left out after openMs must not hold the command until its ssh gives up on its own
          const opening = this.context({ ...options, remote: name ?? 'local' }, config, { listing: true, ...(name ? { tunnelTimeoutMs: fleetTimeouts.openMs + 500 } : {}) });
          // This Mac's Docker is given the time it takes, as before
          if (!name) {
            ctx = await opening;
            return { name, ctx, part: await this.collectMember(ctx, options) };
          }
          // A remote that does not open or answer in time is left out rather than holding the listing
          const started = Date.now();
          const late = `remote ${name} did not answer within`;
          try {
            ctx = await within(opening, fleetTimeouts.openMs, `${late} ${fleetTimeouts.openMs / 1000}s`);
          } catch (error) {
            // It may still open (an SSH tunnel coming up): close that one when it does
            void opening.then(() => this.closeSelection(`remote:${name}`)).catch(() => undefined);
            throw error;
          }
          const left = Math.max(1, fleetTimeouts.memberMs - (Date.now() - started));
          return { name, ctx, part: await within(this.collectMember(ctx, options), left, `${late} ${fleetTimeouts.memberMs / 1000}s`) };
        } catch (error) {
          return { name, ctx, error };
        }
      }),
    );
    const byDefault = asked.find(m => m.name === defaultRemote) ?? asked[0];
    // Parallel opens each set this.backend: a failure is explained with the default's, and with none
    // when the default never opened (its own error already says why)
    this.backend = byDefault.ctx?.backend;
    const answered = asked.filter((m): m is { name: string | undefined; ctx: Context; part: ListPart } => m.part !== undefined);
    if (answered.length === 0) throw byDefault.error;

    // A remote may be a kunj serve on this same Docker (or two names for one box): its containers
    // are the ones already listed, so each container id is listed once, under the first member
    const seen = new Set<string>();
    const containers: ContainerJson[] = [];
    const mains: ContainerInfo[] = [];
    const helpers = new Map<string, ContainerInfo>();
    const orphans: ContainerListJson['orphans'] = [];
    const orphanKeys = new Set<string>();
    const machines: NonNullable<ContainerListJson['machines']> = [];
    for (const m of answered) {
      for (const machine of m.part.machines ?? []) if (!machines.some(x => x.name === machine.name && x.remote === machine.remote)) machines.push(machine);
      m.part.containers.forEach((c, i) => {
        if (seen.has(c.id)) return;
        seen.add(c.id);
        containers.push(c);
        mains.push(m.part.mains[i]);
      });
      for (const [name, helper] of m.part.helpers) if (!helpers.has(name)) helpers.set(name, helper);
      for (const o of m.part.orphans) {
        const key = JSON.stringify(o);
        if (!orphanKeys.has(key)) {
          orphanKeys.add(key);
          orphans.push(o);
        }
      }
    }
    const backends: NonNullable<ContainerListJson['backends']> = asked.map(m =>
      m.part && m.ctx
        ? { ...describe(m.ctx), available: true }
        : {
            kind: m.name ? ('remote' as const) : ('docker' as const),
            context: (!m.name && (options.context || config.container?.dockerContext)) || 'default',
            ...(m.name ? { remote: m.name } : {}),
            available: false,
            message: describeError(m.error).message,
          },
    );
    const first = answered[0].ctx;
    const defaultCtx = answered.find(m => m.name === defaultRemote)?.ctx;
    const json: ContainerListJson = {
      repo: first.repo.name,
      // The default backend (where a start without --remote creates), described even when it did not answer
      backend: defaultCtx
        ? describe(defaultCtx)
        : { kind: defaultRemote ? 'remote' : 'docker', context: 'default', ...(defaultRemote ? { remote: defaultRemote } : {}) },
      backends,
      containers,
      ...(asked.some(m => m.part?.machines) ? { machines } : {}),
      orphans,
    };
    return { json, mains, helpers };
  }

  /** One backend's part of a listing: its containers (marked with its remote), orphans and raw rows. */
  /**
   * One member of a listing: a Docker backend's containers, or, for a coordinator, the containers on
   * each machine that is running (asked through its proxy) and the other machines as rows of their
   * own. Machines come from the cloud's listing: none is woken, and one that does not answer is a row.
   */
  private async collectMember(ctx: Context, options: ContainerOptions): Promise<ListPart> {
    const coordinator = ctx.coordinator;
    if (!coordinator) return this.collectFrom(ctx, options);
    const remote = ctx.remote ?? LOCAL_MACHINES;
    const all = await coordinator.list(options.all ? {} : { [LABEL.repo]: ctx.repo.id });
    // The image builder is a machine too, but never a branch's
    const listed = all.filter(m => m.branch !== IMAGE_BUILD_BRANCH);
    const part: ListPart = { containers: [], orphans: [], mains: [], helpers: new Map(), machines: [] };
    const row = (m: MachineJson) => part.machines!.push({ ...m, remote, provider: coordinator.provider });
    await Promise.all(
      listed.map(async m => {
        if (m.state !== 'running' || !m.paired) return row(m);
        try {
          // A serve that accepts and never answers must cost its own row only, not the whole listing
          const late = `machine ${m.name} did not answer within ${fleetTimeouts.machineMs / 1000}s`;
          const one = await within(
            coordinator.backendFor(m.name).then(backend => this.collectFrom({ ...ctx, backend, coordinator: undefined }, options)),
            fleetTimeouts.machineMs,
            late,
          );
          if (one.containers.length === 0) row(m);
          const machine = { provider: coordinator.provider, name: m.name, state: m.state, size: m.size, ...(m.owner ? { owner: m.owner } : {}) };
          one.containers.forEach((c, i) => {
            part.containers.push({ ...c, machine });
            part.mains.push(one.mains[i]);
          });
          for (const [name, helper] of one.helpers) part.helpers.set(name, helper);
          part.orphans.push(...one.orphans);
        } catch {
          row(m); // awake for the cloud, but its serve did not answer: still a machine, with no container row
        }
      }),
    );
    const byBranch = (a: { branch: string }, b: { branch: string }) => a.branch.localeCompare(b.branch);
    const order = part.containers.map((c, i) => ({ c, main: part.mains[i] })).sort((a, b) => byBranch(a.c, b.c));
    part.containers = order.map(o => o.c);
    part.mains = order.map(o => o.main);
    part.machines!.sort(byBranch);
    return part;
  }

  private async collectFrom(ctx: Context, options: ContainerOptions): Promise<ListPart> {
    const repoFilter: Record<string, string> = options.all ? {} : { [LABEL.repo]: ctx.repo.id };
    let all = await ctx.backend.list(repoFilter);
    if (options.all) all = all.filter(c => c.labels[LABEL.repo]);
    // Started now, awaited after the status execs: they do not depend on each other
    const leftovers = Promise.all([ctx.backend.listVolumes(repoFilter), ctx.backend.listNetworks(repoFilter)]);
    const mains = all.filter(c => this.isMain(c));
    const helpers = new Map(all.filter(c => !this.isMain(c)).map(c => [c.name, c]));

    const statuses = await Promise.all(
      mains.map(async (c): Promise<ListStatus> => {
        if (c.state !== 'running') return emptyStatus('stopped');
        if (options.status === false) return { ...emptyStatus('stopped'), status: 'skipped' };
        return containerStatus(ctx.backend, c.id, this.userOf(c), STATUS_TIMEOUT_MS);
      })
    );

    // Asked once, and only when a container was started from a snapshot
    const blueprintMains = mains.filter(c => this.recordedOptions(c).imageKind === 'blueprint');
    const currentHash = blueprintMains.some(c => c.labels[LABEL.repo] === ctx.repo.id) ? await this.currentHash(ctx) : null;

    const [volumes, networks] = await leftovers;
    const orphans = findOrphans(all, volumes, networks);
    const forwards = readForwards().filter(r => r.port > 0);
    const bridges = readBridges();
    // Ruling 2: compared with the files' stamp, never unlocked; only this repository's vault is known
    const vault = vaultFiles(getKunjDir(), getGlobalKunjDir());
    const stamp = vaultStamp([vault.global, vault.repo]);
    const containers: ContainerJson[] = mains.map((c, i) => {
      const s = statuses[i];
      const recorded = this.recordedOptions(c);
      const stale = currentHash === null || c.labels[LABEL.repo] !== ctx.repo.id ? null : recorded.blueprintHash !== currentHash;
      return {
        branch: c.labels[LABEL.branch] ?? '',
        name: c.name,
        id: c.id,
        state: c.state,
        image: c.image,
        imageInfo: { tag: c.image, ...(recorded.imageKind ? { kind: recorded.imageKind } : {}) },
        ...(recorded.imageKind === 'blueprint' ? { blueprint: { hash: recorded.blueprintHash ?? '', stale } } : {}),
        createdAt: c.createdAt,
        firewall: this.recordedOptions(c).firewall || 'default',
        dind: recorded.dind || 'off',
        ports: [
          ...c.ports.map(p => ({ container: p.container, host: p.host, kind: 'publish' as const })),
          ...forwards.filter(r => recordIsFor(r, c)).map(r => ({ container: r.port, host: r.hostPort, kind: 'forward' as const, pid: r.pid, ...(r.service ? { service: r.service } : {}) })),
        ],
        agent: { running: s.agentRunning, state: s.agentState, ...(s.agentSessions ? { sessions: s.agentSessions } : {}) },
        workspace: { head: s.head ? s.head.slice(0, 7) : null, ahead: s.ahead, dirty: s.dirty },
        status: s.status,
        services: describeServices(servicesOf(all, c.name, { repoId: c.labels[LABEL.repo] ?? '', branch: c.labels[LABEL.branch] ?? '' })),
        bridges: bridges.filter(b => b.container === c.name).map(b => ({ name: b.name, pid: b.pid })),
        ...(c.labels[LABEL.repo] === ctx.repo.id ? { secretsChanged: (c.labels[LABEL.secrets] ?? '') !== stamp } : {}),
        ...(ctx.remote ? { remote: ctx.remote } : {}),
      };
    });

    return { containers, orphans, mains, helpers };
  }

  // ---------------------------------------------------------------------
  // file
  // ---------------------------------------------------------------------

  // `file read <path>` (current branch) or `file read <branch> <path>`; same for write
  private async file(sub: string | undefined, args: string[], options: ContainerOptions): Promise<void> {
    if (sub !== 'read' && sub !== 'write') {
      throw new ContainerError(`Unknown file action '${sub ?? ''}'. Expected one of: ${FILE_ACTIONS.join(', ')}`);
    }
    if (args.length < 1 || args.length > 2) throw new ContainerError(`Usage: kunj ct file ${sub} [branch] <path>`);
    const relPath = validateWorkspacePath(args[args.length - 1]);
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, args.length === 2 ? args[0] : undefined);
    const main = await this.requireRunning(ctx, branch);
    const user = this.userOf(main) || undefined;
    if (sub === 'read') {
      const content = await readWorkspaceFile(ctx.backend, main.id, relPath, user);
      if (this.jsonMode) this.outputJSON({ path: relPath, content } satisfies FileReadJson);
      else process.stdout.write(content);
      return;
    }
    await writeWorkspaceFile(ctx.backend, main.id, relPath, process.stdin, user);
    if (this.jsonMode) this.outputJSON({ success: true, path: relPath } satisfies FileWriteJson);
    else console.log(chalk.green(`✓ wrote ${relPath}`));
  }

  // ---------------------------------------------------------------------
  // cache
  // ---------------------------------------------------------------------

  /**
   * `ct cache status|pull|push [branch]`: the repository's caches and, on a cloud machine whose
   * coordinator has a cache store (machine.cache), the copy between the branch's machine and the store.
   */
  private async cache(sub: string | undefined, target: string | undefined, options: ContainerOptions): Promise<void> {
    const action = (sub || 'status').toLowerCase();
    if (!CACHE_ACTIONS.includes(action)) throw new ContainerError(`Unknown cache action '${sub}'. Expected one of: ${CACHE_ACTIONS.join(', ')}`);
    const config = await loadResolvedConfig(process.cwd());
    const root = getRepoCommonRoot();
    if (!root) throw new ContainerError(NOT_IN_REPO);
    const originUrl = stripUserinfo(getOriginUrl() || '');
    const caches = parseCaches(config.container?.caches, { name: getRepoName() || path.basename(root), id: repoIdFromUrl(originUrl || root) });
    const list = caches.map(c => ({ name: c.name, path: c.path, volume: c.volume }));

    if (action === 'status') {
      // The store is the coordinator's to say; a machine that sleeps or does not exist is not woken for it
      let store: ContainerCacheJson['store'] = null;
      let note = '';
      if (remoteNameOf(options, config) && caches.length) {
        try {
          const ctx = await this.context(options, config);
          store = ctx.cacheStore ? { kind: 'bucket', location: ctx.cacheStore.display } : null;
          if (!ctx.machine) note = 'This remote is one Docker host: every branch there shares the volumes.';
        } catch (err) {
          note = `The store is not known: ${(err as Error).message}`;
        }
      }
      if (this.jsonMode) return this.outputJSON({ caches: list, store } satisfies ContainerCacheJson);
      if (!caches.length) {
        console.log('No caches. Add one with: kunj config --set-json \'container.caches=[{"name":"data","path":"/cache/data"}]\'');
        return;
      }
      for (const c of caches) console.log(`${c.name}  ${c.path}  ${chalk.gray(c.volume)}`);
      if (store) console.log(`Store: ${store.location} (kunj ct cache push copies this branch's caches there, pull copies them back)`);
      else console.log(chalk.gray(note || (remoteNameOf(options, config) ? 'No cache store on this coordinator (machine.cache).' : 'On this Docker host every branch shares these volumes.')));
      return;
    }

    if (!caches.length) throw new ContainerError('This repository has no caches (container.caches), so there is nothing to copy.', 'bad-config');
    const ctx = await this.context(options, config);
    const branch = await this.resolveBranch(ctx, target);
    if (!ctx.machine) throw new ContainerError('Caches are copied to a store only on cloud machines. On one Docker host every branch already shares the volumes.', 'bad-config');
    if (!ctx.cacheStore) {
      throw new ContainerError('This coordinator has no cache store. Set one where it runs: kunj config --set-json \'machine.cache={"bucket":"<name>"}\' --global, then restart it (kunj machine coordinator stop).', 'bad-config');
    }
    const direction = action as 'pull' | 'push';
    const results = await syncCaches(ctx.backend, ctx.cacheStore, caches, direction, {
      repoId: ctx.repo.id,
      kunjVersion: getVersion(),
      log: line => this.progress(chalk.gray(line)),
      force: !!options.force,
    });
    const failed = results.filter(r => r.action === 'failed');
    if (this.jsonMode) {
      this.outputJSON({ success: failed.length === 0, branch, direction, store: { kind: 'bucket', location: ctx.cacheStore.display }, caches: results } satisfies ContainerCacheSyncJson);
    } else {
      for (const r of results) {
        if (r.action === 'failed') console.log(chalk.red(`✗ ${r.name}: ${r.message}`));
        else if (r.action === 'empty') console.log(chalk.gray(`- ${r.name}: nothing in ${ctx.cacheStore.display} yet (kunj ct cache push puts it there)`));
        else console.log(chalk.green(`✓ ${r.name} ${r.action} ${direction === 'pull' ? 'from' : 'to'} ${ctx.cacheStore.display}`));
      }
    }
    if (failed.length) process.exitCode = 1;
  }

  // ---------------------------------------------------------------------
  // token
  // ---------------------------------------------------------------------

  private async token(sub: string | undefined, options: ContainerOptions): Promise<void> {
    const action = (sub || 'status').toLowerCase();
    if (action === 'setup') return this.tokenSetup();
    if (action === 'check') return this.tokenCheck();
    if (action !== 'status') {
      throw new ContainerError(`Unknown token action '${sub}'. Expected one of: ${TOKEN_ACTIONS.join(', ')}`);
    }
    const config = await loadResolvedConfig(process.cwd());
    const cfg = config.container;
    // Outside a repository (or without a remote origin) the answer is for github.com
    const originHost = parseOrigin(stripUserinfo(getOriginUrl() || '')).host || 'github.com';
    const root = getRepoCommonRoot() ?? '';
    const vars = { repoRoot: root, repoName: getRepoName() || path.basename(root), home: os.homedir() };
    const github = await githubTokenSource(forwardedEnv(cfg, process.env, vars), cfg, originHost);
    const json: ContainerTokenStatusJson = { github };
    if (this.jsonMode) {
      this.outputJSON(json);
      return;
    }
    const where =
      github.source === 'env'
        ? 'from the host environment (container.env)'
        : github.source === 'gh'
          ? `from \`gh auth token\` for ${originHost}`
          : github.enabled
            ? `none: set GH_TOKEN, or log in with \`gh auth login\`${originHost === 'github.com' ? '' : ` --hostname ${originHost}`}`
            : 'none: set GH_TOKEN (container.useGhToken is false, so gh is not asked)';
    console.log(`GitHub token: ${where}`);
    if (github.source === 'gh') console.log(chalk.gray('  The agent in the container can use it; container.useGhToken: false turns this off.'));
  }

  /**
   * `claude setup-token` on this terminal, the token taken from what it prints (or pasted at a hidden
   * prompt when it cannot be found), checked, and stored as a global container secret. A token that
   * does not work is not stored.
   */
  private async tokenSetup(): Promise<void> {
    if (this.jsonMode) throw new ContainerError('kunj ct token setup is interactive and has no --json output. Run it without --json.');
    if (!process.stdin.isTTY) throw new ContainerError('kunj ct token setup needs a terminal: claude setup-token signs in through the browser. Run it in an interactive terminal.');
    const { CLAUDE_TOKEN_NAME, captureSetupToken, checkClaudeToken, claudeTokenProblem, extractClaudeToken } = await import('../lib/secrets/claude-token');
    const { code, output } = await captureSetupToken();
    if (code === 127) throw new ContainerError('claude setup-token could not be run. Install Claude Code (npm install -g @anthropic-ai/claude-code) and make sure claude and script are on your PATH.');
    let token = extractClaudeToken(output);
    if (!token) {
      console.log(chalk.yellow(code === 0 ? 'The token was not found in what claude printed.' : `claude setup-token exited with ${code}.`));
      const { hiddenPrompt } = await import('../lib/secrets/keyprovider');
      token = (await hiddenPrompt('Paste the token (or press Enter to stop): ').catch(() => '')).trim();
      if (!token) throw new ContainerError('No token was entered, so nothing was stored. Run kunj ct token setup again.');
    }
    const problem = claudeTokenProblem(token);
    if (problem) throw new ContainerError(`${problem}, so nothing was stored. Run kunj ct token setup again.`);
    console.log(chalk.gray('Checking the token with Claude Code…'));
    const check = await checkClaudeToken(token);
    if (check.valid === false) throw new ContainerError(`The token did not work (${check.message}), so nothing was stored. Run kunj ct token setup again.`);
    const { SecretCommand } = await import('./secret');
    await new SecretCommand({ isTTY: () => false, stdin: async () => token as string }).execute('set', [CLAUDE_TOKEN_NAME], { global: true, targets: 'container' });
    if (check.valid === null) console.log(chalk.yellow(`  Not checked: ${check.message}`));
    else console.log(chalk.green('✓ The token works.'));
    console.log(chalk.gray(`  New containers get it as ${CLAUDE_TOKEN_NAME}; an existing one needs kunj ct start <branch> --rebuild.`));
  }

  /** One `claude -p` with the Claude Code token new containers of this branch would get. */
  private async tokenCheck(): Promise<void> {
    const { CLAUDE_TOKEN_NAME, checkClaudeToken } = await import('../lib/secrets/claude-token');
    const { loadSecrets } = await import('../lib/secrets/resolve');
    const branch = getRepoCommonRoot() ? (await getCurrentBranch().catch(() => '')) || undefined : undefined;
    const stored = (await loadSecrets({ branch, target: 'container' })).find(e => e.name === CLAUDE_TOKEN_NAME && e.delivery.env);
    let source: ContainerTokenCheckJson['claude']['source'] = null;
    let token: string | undefined;
    if (stored) {
      source = 'secret';
      token = stored.value;
    } else {
      const config = await loadResolvedConfig(process.cwd());
      const root = getRepoCommonRoot() ?? '';
      const fromEnv = forwardedEnv(config.container, process.env, { repoRoot: root, repoName: getRepoName() || path.basename(root), home: os.homedir() })[CLAUDE_TOKEN_NAME];
      if (fromEnv) {
        source = 'env';
        token = fromEnv;
      }
    }
    const claude: ContainerTokenCheckJson['claude'] =
      token === undefined
        ? { source, valid: null, message: 'No Claude Code token for containers: run kunj ct token setup' }
        : { source, ...(await checkClaudeToken(token)) };
    if (this.jsonMode) {
      this.outputJSON({ claude } satisfies ContainerTokenCheckJson);
      return;
    }
    const from = source === 'secret' ? 'stored secret' : source === 'env' ? 'host environment (container.env)' : 'none';
    const mark = claude.valid === true ? chalk.green('✓') : claude.valid === false ? chalk.red('✗') : chalk.yellow('?');
    console.log(`Claude Code token (${from}): ${mark} ${claude.message}`);
    if (claude.valid === false) {
      console.log(chalk.gray('  Run kunj ct token setup for a new one.'));
      process.exitCode = 1;
    }
  }

  // ---------------------------------------------------------------------
  // blueprint
  // ---------------------------------------------------------------------

  private async blueprint(sub: string | undefined, options: ContainerOptions): Promise<void> {
    switch ((sub || 'status').toLowerCase()) {
      case 'init':
        return this.blueprintInit(options);
      case 'snapshot':
        return this.blueprintSnapshot(options);
      case 'status':
        return this.blueprintStatus(options);
      case 'remove':
        return this.blueprintRemove(options);
    }
    throw new ContainerError(`Unknown blueprint action '${sub}'. Expected one of: ${BLUEPRINT_ACTIONS.join(', ')}`);
  }

  // Resolved as a start resolves it: --blueprint, the working tree, origin/<default branch>, the host copy
  private async resolveBlueprint(options: ContainerOptions, defaultBranch: string | undefined): Promise<ResolvedBlueprint | null> {
    const repoRoot = await getGitRoot().catch(() => undefined);
    return resolveBlueprint({ cwd: process.cwd(), repoRoot, repoKunjDir: getKunjDir(), defaultBranch, override: options.blueprint });
  }

  private snapshotInput(ctx: Context, branch: string, blueprint: ResolvedBlueprint, warn: (m: string) => void) {
    return {
      branch,
      blueprint,
      config: ctx.config,
      repo: ctx.repo,
      kunjVersion: getVersion(),
      cwd: process.cwd(),
      jsonMode: this.jsonMode,
      warn,
      ...(ctx.cacheStore ? { cacheStore: ctx.cacheStore } : {}),
    };
  }

  /** The hash a snapshot of this repository's blueprint would have now; null when it cannot be computed. */
  private async currentHash(ctx: Context): Promise<string | null> {
    try {
      const defaultBranch = (await detectDefaultBranch(ctx.repo.root)) || undefined;
      const resolved = await this.resolveBlueprint({}, defaultBranch);
      if (!resolved || !defaultBranch) return null;
      return (await planSnapshot(this.snapshotInput(ctx, defaultBranch, resolved, () => {}))).hash;
    } catch {
      return null;
    }
  }

  private async blueprintInit(options: ContainerOptions): Promise<void> {
    let root: string;
    try {
      root = await getGitRoot();
    } catch {
      throw new ContainerError(NOT_IN_REPO);
    }
    const file = options.global ? path.join(getKunjDir(), 'blueprint.json') : path.join(root, BLUEPRINT_PATH);
    const interactive = !options.yes && !this.jsonMode && !!process.stdin.isTTY;
    const exists = fs.existsSync(file);

    if (exists && !options.yes) {
      if (!interactive) throw new ContainerError(`${file} already exists. Pass --yes to overwrite it.`);
      const inquirer = (await import('inquirer')).default;
      const { overwrite } = await inquirer.prompt([
        { type: 'confirm', name: 'overwrite', message: `${file} already exists. Overwrite it?`, default: false },
      ]);
      if (!overwrite) {
        console.log(chalk.gray('Left unchanged'));
        return;
      }
    }

    // Notes and aliases are written by hand and never inferred, so an overwrite keeps them
    let notes: string | undefined;
    let aliases: Record<string, string> | undefined;
    // The presets install onto kunj's sandbox, so a new blueprint names it; an overwrite keeps the old image
    let image = SANDBOX_IMAGE_KEYWORD;
    let hadServices = false;
    if (exists) {
      try {
        const old = parseBlueprint(fs.readFileSync(file, 'utf8'), file);
        notes = old.notes;
        aliases = old.aliases;
        image = old.image ?? image;
        hadServices = !!old.services?.length;
      } catch {
        // an unreadable or invalid file has nothing worth keeping
      }
    }

    const inferred = inferBlueprint(root);
    for (const reason of inferred.reasons) this.progress(chalk.gray(`  ${reason}`));

    let tools = inferred.tools;
    let setup = inferred.setup;
    let maintain = inferred.maintain;
    if (interactive) {
      const inquirer = (await import('inquirer')).default;
      const check = (key: keyof Blueprint, parse: (text: string) => unknown) => (text: string) => {
        try {
          parseBlueprint(JSON.stringify({ [key]: parse(text) }), key);
          return true;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };
      const toolsFrom = (text: string) => parseToolsText(text, inferred.tools);
      const answers = await inquirer.prompt([
        { type: 'input', name: 'tools', message: 'Tools (name=value, ...):', default: formatTools(tools), validate: check('tools', toolsFrom) },
        { type: 'input', name: 'setup', message: 'Setup commands (comma-separated):', default: setup.join(', '), validate: check('setup', commandsText) },
        { type: 'input', name: 'maintain', message: 'Maintain commands (comma-separated):', default: maintain.join(', '), validate: check('maintain', commandsText) },
      ]);
      tools = toolsFrom(answers.tools);
      setup = commandsText(answers.setup);
      maintain = commandsText(answers.maintain);
    } else {
      this.progress(`  image     ${image}`);
      this.progress(`  tools     ${formatTools(tools) || chalk.gray('none')}`);
      this.progress(`  setup     ${setup.join(', ') || chalk.gray('none')}`);
      this.progress(`  maintain  ${maintain.join(', ') || chalk.gray('none')}`);
    }

    const doc: Record<string, unknown> = {
      image,
      ...(Object.keys(tools).length ? { tools } : {}),
      setup,
      maintain,
      ...(notes !== undefined ? { notes } : {}),
      ...(aliases ? { aliases } : {}),
    };
    const text = JSON.stringify(doc, null, 2) + '\n';
    try {
      parseBlueprint(text, file);
    } catch (err) {
      throw new ContainerError(err instanceof Error ? err.message : String(err));
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);

    if (this.jsonMode) {
      this.outputJSON({ path: file, blueprint: doc, reasons: inferred.reasons });
      return;
    }
    console.log(chalk.green(`✓ Wrote ${file}`));
    console.log('');
    console.log(
      options.global
        ? 'Next: kunj ct start <branch> builds the snapshot on first use'
        : `Next: commit ${BLUEPRINT_PATH}; kunj ct start <branch> builds the snapshot on first use`
    );
    if (hadServices || loadConfig().container?.services) {
      console.log(chalk.gray('Migrations against services belong in maintain, safe to run again: setup runs only for the snapshot, against its throwaway services'));
    }
  }

  private async blueprintSnapshot(options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const defaultBranch = (await detectDefaultBranch(ctx.repo.root)) || undefined;
    const branch = (options.base || defaultBranch)?.replace(/^origin\//, '');
    if (!branch) throw new ContainerError('Cannot detect the default branch of origin. Pass --base <branch>.');
    // The blueprint a start would use, so the snapshot's hash matches the starts that look for it
    const resolved = await this.resolveBlueprint(options, defaultBranch || branch);
    if (!resolved) {
      throw new ContainerError(NO_BLUEPRINT);
    }

    this.progress(chalk.blue(`Snapshotting the blueprint (${resolved.path}) from ${branch}...`));
    const result = await snapshotBlueprint(ctx.backend, {
      ...this.snapshotInput(ctx, branch, resolved, this.warn),
      rebuild: !!options.rebuild,
      log: m => this.progress(chalk.gray(m)),
      noBundle: options.bundle === false,
    });

    if (this.jsonMode) {
      this.outputJSON(result);
      return;
    }
    const from = (result.ref ? ` from ${result.ref.slice(0, 7)}` : '') + (result.viaBundle ? ' (from a host bundle)' : '');
    console.log(chalk.green(`✓ Snapshot ${result.tag} (${megabytes(result.sizeBytes)} MB)${from}`));
    for (const tool of result.tools) console.log(`  installed ${tool.name} ${tool.version}`);
    if (result.reused) console.log(chalk.gray('  reused: already up to date (--rebuild to snapshot again)'));
  }

  private async blueprintStatus(options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const defaultBranch = (await detectDefaultBranch(ctx.repo.root)) || undefined;
    const resolved = await this.resolveBlueprint(options, defaultBranch);
    if (!resolved) {
      if (this.jsonMode) {
        this.outputJSON({ source: null });
        return;
      }
      throw new ContainerError(NO_BLUEPRINT);
    }

    const branch = (options.base || defaultBranch)?.replace(/^origin\//, '');
    let hash: string | null = null;
    if (!branch) {
      this.warn('cannot detect the default branch; pass --base to compute the hash');
    } else {
      try {
        hash = (await planSnapshot(this.snapshotInput(ctx, branch, resolved, this.warn))).hash;
      } catch (err) {
        this.warn(`Could not compute the blueprint hash: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const { current, others } = await snapshotStatus(ctx.backend, ctx.repo.name, ctx.repo.id, hash ?? '');
    const stale = hash === null ? null : !current && others.length > 0;
    const snapshot = current
      ? { tag: current.tag, createdAt: current.labels[LABEL.blueprintCreatedAt] || current.createdAt, sizeBytes: current.size }
      : null;
    const notes = resolved.blueprint.notes ?? null;

    if (this.jsonMode) {
      this.outputJSON({ source: resolved.source, path: resolved.path, hash, snapshot, stale, others: others.map(i => i.tag), notes });
      return;
    }
    console.log(`Blueprint: ${resolved.path} ${chalk.gray(`(${resolved.source})`)}`);
    console.log(`  hash      ${hash ?? chalk.gray('unknown')}`);
    if (snapshot) {
      console.log(`  snapshot  ${snapshot.tag}  ${chalk.gray(`${snapshot.createdAt}  ${megabytes(snapshot.sizeBytes)} MB`)}`);
    } else if (stale) {
      console.log(`  snapshot  ${chalk.yellow(`stale (${others.map(i => i.tag).join(', ')})`)}; the next kunj ct start rebuilds it`);
    } else {
      console.log(`  snapshot  ${chalk.gray('none')}; the next kunj ct start builds it`);
    }
    if (notes) console.log(`  notes     ${notes}`);
    if (resolved.blueprint.ignoredKeys.length) {
      console.log(chalk.yellow(`  ignored   ${resolved.blueprint.ignoredKeys.join(', ')}`));
    }
  }

  private async blueprintRemove(options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const removed = await removeSnapshots(ctx.backend, ctx.repo.name, ctx.repo.id, this.warn);
    if (this.jsonMode) {
      this.outputJSON({ removed });
      return;
    }
    if (removed.length === 0) console.log(chalk.gray('No snapshots to remove'));
    for (const tag of removed) console.log(chalk.green(`✓ Removed ${tag}`));
  }

  // ---------------------------------------------------------------------
  // prune
  // ---------------------------------------------------------------------

  // Two passes: plan every repository, confirm once, then apply. Each repository is planned and
  // applied from its own directory, because the config, repo name and blueprint come from the cwd.
  // Only --yes (or a confirmation) is consent: --force skips the guard and nothing else.
  private async prune(options: ContainerOptions): Promise<void> {
    const dryRun = !!options.dryRun || (!options.yes && (this.jsonMode || !process.stdout.isTTY));
    const startDir = process.cwd();
    const roots: Array<string | null> = options.all ? listRepos().filter(r => r.exists).map(r => r.root) : [null];
    const runs: Array<{ root: string | null; ctx: Context; plan: PrunePlan }> = [];
    const enter = (root: string | null) => {
      if (!root) return;
      process.chdir(root);
      resetRepoCache();
    };

    try {
      for (const root of roots) {
        enter(root);
        let ctx: Context;
        try {
          ctx = await this.context(options);
        } catch (err) {
          if (!root) throw err;
          this.warn(`Skipping ${root}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        this.progress(chalk.gray(`Planning ${ctx.repo.name}...`));
        const plan = await planPrune(ctx.backend, {
          repoId: ctx.repo.id,
          repoName: ctx.repo.name,
          cwd: ctx.repo.root,
          kunjVersion: getVersion(),
          allowPrivileged: ctx.config.container?.allowPrivileged === true,
          pruneAfterDays: ctx.config.container?.pruneAfterDays,
          snapshotPruneDays: ctx.config.container?.snapshotPruneDays ?? 14,
          force: !!options.force,
          currentBlueprintHash: () => this.currentHash(ctx),
          kunjImages: runs.length === 0,
        });
        runs.push({ root, ctx, plan });
      }

      const merged = mergePlans(runs.map(r => r.plan));
      const count = removalCount(merged);
      if (!this.jsonMode) this.printPrunePlan(runs, dryRun);

      let removed: string[] = [];
      let failed: string[] = [];
      let apply = !dryRun && count > 0;
      // Not a dry run and no --yes: a terminal and no --json, so there is someone to ask
      if (apply && !options.yes) {
        const inquirer = (await import('inquirer')).default;
        const { ok } = await inquirer.prompt([{ type: 'confirm', name: 'ok', message: `Remove ${count} object${count === 1 ? '' : 's'}?`, default: false }]);
        apply = ok;
        if (!ok) console.log(chalk.gray('Nothing removed'));
      }
      if (apply) {
        for (const run of runs) {
          if (removalCount(run.plan) === 0) continue;
          enter(run.root);
          const hookOptions = { hooks: run.ctx.config.hooks, jsonMode: this.jsonMode, skip: options.hooks === false };
          const result = await applyPrune(run.ctx.backend, run.plan, {
            repoId: run.ctx.repo.id,
            kunjVersion: getVersion(),
            allowPrivileged: run.ctx.config.container?.allowPrivileged === true,
            force: !!options.force,
            hook: async (name, values) => {
              await runActionHook(name, values, hookOptions);
            },
          });
          removed = removed.concat(result.removed);
          failed = failed.concat(result.failed);
        }
      }

      if (this.jsonMode) {
        this.outputJSON({ success: failed.length === 0, dryRun, plan: merged, removed, failed });
        return;
      }
      if (apply) {
        console.log(chalk.green(`✓ Removed ${removed.length} object${removed.length === 1 ? '' : 's'}`));
        for (const f of failed) console.error(chalk.red(`✗ ${f}`));
        if (failed.length) process.exitCode = 1;
      } else if (dryRun && count > 0) {
        const how = options.dryRun ? 'without --dry-run' : 'in a terminal, or with --yes,';
        console.log(chalk.gray(`Dry run: nothing removed. Run kunj ct prune${options.all ? ' --all' : ''} ${how} to remove these.`));
      }
      // Cloud machines are pruned by their own command: it asks the cloud, which this one never does
      const machineConfig = runs[0]?.ctx.config.machine;
      if (typeof machineConfig?.provider === 'string' && machineConfig.provider) console.log(chalk.gray('Cloud machines are not included: kunj machine prune.'));
    } finally {
      if (options.all) {
        process.chdir(startDir);
        resetRepoCache();
      }
    }
  }

  private printPrunePlan(runs: Array<{ ctx: Context; plan: PrunePlan }>, dryRun: boolean): void {
    for (const { ctx, plan } of runs) {
      console.log(chalk.blue(`Prune ${ctx.repo.name}${dryRun ? ' (dry run)' : ''}:`));
      for (const w of plan.warnings) console.log(chalk.yellow(`  ⚠ ${w}`));
      if (removalCount(plan) === 0 && !plan.containers.length && !plan.orphans.length) console.log(chalk.gray('  nothing to prune'));
      for (const c of plan.containers) {
        const why = c.reason === 'snapshot-leftover' ? 'leftover of a snapshot build' : c.reason === 'branch-gone' ? `branch ${c.branch} is gone from origin` : `stopped, created over ${ctx.config.container?.pruneAfterDays} days ago`;
        if (c.kept) console.log(`  ${chalk.yellow('keep  ')} ${c.names.container}  ${chalk.gray(`${why}, but: ${c.kept}`)}`);
        else console.log(`  ${chalk.red('remove')} ${c.names.container}  ${chalk.gray(why)}`);
      }
      for (const o of plan.orphans) {
        if (o.kept) console.log(`  ${chalk.yellow('keep  ')} ${o.kind} ${o.name}  ${chalk.gray(o.kept)}`);
        else console.log(`  ${chalk.red('remove')} ${o.kind} ${o.name}  ${chalk.gray('orphan: its branch container is gone')}`);
      }
      for (const tag of plan.images) {
        const why = plan.imageReasons?.[tag];
        console.log(`  ${chalk.red('remove')} image ${tag}${why ? `  ${chalk.gray(why)}` : ''}`);
      }
      if (plan.images.length) console.log(chalk.gray(`  images: ${megabytes(plan.bytes)} MB`));
    }
  }

  // ---------------------------------------------------------------------
  // stop / remove
  // ---------------------------------------------------------------------

  private async stop(target: string | undefined, options: ContainerOptions): Promise<void> {
    let ctx: Context;
    try {
      ctx = await this.context(options);
    } catch (err) {
      // A cloud machine that already sleeps: its container is stopped with it, so this is done
      const asleep = err instanceof ContainerError && /^The machine of .* is (suspended|suspending|stopped|stopping)\./.test(err.message);
      if (!asleep) throw err;
      const branch = target || (await getCurrentBranch().catch(() => '')) || '';
      if (this.jsonMode) this.outputJSON({ success: true, branch, alreadyAsleep: true });
      else console.log(chalk.gray(`The machine of ${branch} is already asleep.`));
      return;
    }
    const branch = await this.resolveBranch(ctx, target);
    const main = await this.requireMain(ctx, branch);
    await stopContainer(ctx.backend, this.names(ctx, branch), this.warn);
    // A cloud machine holds only this branch: with its container stopped it sleeps too (its disk and
    // memory are kept, and the next start wakes it)
    let suspended: string | undefined;
    if (ctx.machine && !options.keepAwake) {
      try {
        await ctx.machine.suspend();
        suspended = ctx.machine.name;
      } catch (err) {
        this.warn(`the container is stopped, but its machine ${ctx.machine.name} could not be suspended: ${(err as Error).message}. kunj machine suspend ${branch} does it.`);
      }
    }
    if (this.jsonMode) {
      this.outputJSON({ success: true, branch, name: main.name, ...(suspended ? { machineSuspended: suspended } : {}) });
      return;
    }
    console.log(chalk.green(`✓ Stopped ${main.name}${suspended ? ' and suspended its machine' : ''}`));
  }

  private async remove(target: string | undefined, options: ContainerOptions): Promise<void> {
    const ctx = await this.context(options);
    const branch = await this.resolveBranch(ctx, target);
    // A cloud machine whose container is gone (never made, or removed with --keep-volumes) is still
    // removed: otherwise it is a bill nothing deletes but kunj machine delete
    const found = ctx.machine ? await this.findMain(ctx, branch) : undefined;
    if (ctx.machine && !found) return this.removeBareMachine(ctx, branch, options);
    const main = found ?? (await this.requireMain(ctx, branch));
    const names = this.names(ctx, branch);
    const removeCtx = { user: this.userOf(main), kunjVersion: getVersion(), allowPrivileged: ctx.config.container?.allowPrivileged === true, warn: this.warn };

    // Inspected here (not inside removeContainer) so each problem prints on its own line
    if (!options.force) {
      this.progress(chalk.gray('Checking the container for unpushed work...'));
      const problems = describeGuard(await inspectForRemove(ctx.backend, names, removeCtx));
      if (problems.length) {
        throw new ContainerError(
          [`${names.container} holds work origin does not have:`, ...problems.map(p => `  - ${p}`), `Push it from the container (kunj ct shell ${branch}), or use --force to remove it anyway.`].join('\n')
        );
      }
    }

    const hookOptions = { hooks: ctx.config.hooks, jsonMode: this.jsonMode, skip: options.hooks === false };
    const hookValues = { branch, container: names.container, image: main.image };
    await runActionHook('pre-container-delete', hookValues, hookOptions);
    await removeContainer(ctx.backend, names, { ...removeCtx, force: true, keepVolumes: !!options.keepVolumes });
    await runActionHook('post-container-delete', hookValues, hookOptions);

    // A cloud machine holds one branch: with its container gone it is only a bill. Kept volumes
    // live on its disk, so --keep-volumes keeps the machine (kunj machine delete removes it).
    let machineDeleted: string | undefined;
    if (ctx.machine && !options.keepVolumes) {
      try {
        machineDeleted = await this.deleteMachine(ctx, branch, options);
      } catch (err) {
        this.warn(`the container is removed, but its machine ${ctx.machine.name} could not be deleted: ${(err as Error).message}. kunj machine delete ${branch} removes it.`);
      }
    }

    if (this.jsonMode) {
      this.outputJSON({ success: true, branch, name: names.container, keptVolumes: !!options.keepVolumes, ...(machineDeleted ? { machine: machineDeleted } : {}) });
      return;
    }
    console.log(chalk.green(`✓ Removed ${names.container}${options.keepVolumes ? ' (volumes kept)' : ''}${machineDeleted ? ` and its machine ${machineDeleted}` : ''}`));
  }

  private async deleteMachine(ctx: Context, branch: string, options: ContainerOptions): Promise<string> {
    const machine = ctx.machine!;
    await this.machineHook('pre-machine-delete', branch, machine.name, machine.provider, ctx.config, options);
    await machine.delete();
    await this.machineHook('post-machine-delete', branch, machine.name, machine.provider, ctx.config, options);
    return machine.name;
  }

  /** `ct remove` of a branch whose cloud machine has no container: the machine goes, unless its disk holds the branch's volumes. */
  private async removeBareMachine(ctx: Context, branch: string, options: ContainerOptions): Promise<void> {
    const machine = ctx.machine!;
    if (options.keepVolumes) {
      throw new ContainerError(`No container for ${branch} on ${machine.name}, so there is nothing to remove with --keep-volumes. kunj machine delete ${branch} deletes the machine.`);
    }
    if (!options.force) {
      // A machine holds one branch: anything of kunj's on it but the caches, whatever its labels say
      // (a repository id that changed since would hide it from a filtered listing), stops the delete
      const [containers, volumes] = await Promise.all([ctx.backend.list({}), ctx.backend.listVolumes({})]);
      const held = [
        ...containers.filter(c => c.labels[LABEL.repo] && c.labels[LABEL.role] !== 'cache-sync').map(c => `container ${c.name}`),
        ...volumes.filter(v => v.labels[LABEL.repo] && v.labels[LABEL.role] !== 'cache').map(v => `volume ${v.name}`),
      ];
      if (held.length) {
        throw new ContainerError(
          [`${machine.name} has no container for ${branch}, but it still holds (they may hold work origin does not have):`,
            ...held.map(h => `  - ${h}`),
            `kunj ct start ${branch} brings the container back on them; --force deletes the machine and them.`].join('\n'));
      }
    }
    const name = await this.deleteMachine(ctx, branch, options);
    if (this.jsonMode) {
      this.outputJSON({ success: true, branch, name: this.names(ctx, branch).container, keptVolumes: false, machine: name });
      return;
    }
    console.log(chalk.green(`✓ ${branch} had no container; deleted its machine ${name}`));
  }
}

// Kill every tmux session whose name matches the `case` pattern; prints the names it ended
function killAllScript(pattern: string): string {
  return `tmux list-sessions -F '#{session_name}' 2>/dev/null | while IFS= read -r n; do case "$n" in ${pattern}) tmux kill-session -t "=$n" 2>/dev/null && echo "$n";; esac; done; true`;
}

// container.agentCommand is shell text (it may quote its own arguments); extra args are data
export function agentCommandLine(setting: string | undefined, args: string[]): string {
  return [(setting || CONTAINER_AGENT_COMMAND_DEFAULT).trim(), ...args.map(shellQuote)].join(' ');
}

function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

function blueprintSummary(bp: StartResult['blueprint']): string | null {
  if (!bp) return null;
  if (bp.snapshot) return `snapshot ${bp.hash}${bp.stale ? ' (stale)' : ''}`;
  const ran = [bp.toolsRun.length ? 'tools' : '', bp.setupRan ? 'setup' : ''].filter(Boolean);
  return ran.length ? `no snapshot; ran ${ran.join(' + ')}` : 'no snapshot';
}

const NOT_IN_REPO = 'Not inside a git repository. Run kunj ct from a repository, or cd into one first.';
const NO_BLUEPRINT = 'No blueprint for this repository. Write one with kunj ct blueprint init.';

// `node=24, apt=jq git-lfs`: what `blueprint init` shows and lets the user edit
function formatTools(tools: Record<string, ToolValue>): string {
  return Object.entries(tools)
    .map(([name, value]) => `${name}=${value === true ? 'true' : Array.isArray(value) ? value.join(' ') : value}`)
    .join(', ');
}

// A tool proposed as a list (apt) stays a list; otherwise several words become one
function parseToolsText(text: string, proposed: Record<string, ToolValue>): Record<string, ToolValue> {
  const tools: Record<string, ToolValue> = {};
  for (const pair of text.split(',').map(p => p.trim()).filter(Boolean)) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new ContainerError(`"${pair}" is not name=value (e.g. node=20).`);
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const words = value.split(/\s+/).filter(Boolean);
    tools[name] = value === 'true' ? true : Array.isArray(proposed[name]) || words.length > 1 ? words : value;
  }
  return tools;
}

function commandsText(text: string): string[] {
  return text.split(',').map(c => c.trim()).filter(Boolean);
}

function parsePublish(text: string | undefined): number[] {
  if (!text) return [];
  return text
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => {
      const port = Number(p);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ContainerError(`Invalid port "${p}" in --publish: expected a comma-separated list of ports from 1 to 65535, e.g. 3000,5432.`);
      }
      return port;
    });
}

// Branch names on origin, for the picker when there are no containers yet
async function remoteBranches(): Promise<string[]> {
  const { execFile } = await import('child_process');
  return new Promise(resolve => {
    execFile('git', ['branch', '-r', '--format=%(refname:short)'], (err, stdout) => {
      if (err) return resolve([]);
      resolve(
        stdout
          .split('\n')
          .map(l => l.trim())
          .filter(l => l.startsWith('origin/') && l !== 'origin/HEAD' && l !== 'origin')
          .map(l => l.slice('origin/'.length))
      );
    });
  });
}

function forwarderRecord(pid: number, main: ContainerInfo, port: number, hostPort: number): ForwardRecord {
  return { pid, container: main.name, containerId: main.id, port, hostPort, kind: 'forward' };
}
