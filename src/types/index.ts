// Type definitions for Kunj CLI

import type { HookName } from '../lib/hook-defs';

export interface FlowConfig {
  enabled: boolean;
  mainBranch: string;
  developBranch: string;
  featurePrefix: string;
  releasePrefix: string;
  hotfixPrefix: string;
  autoDeleteOnFinish: boolean;
  mode: 'local' | 'pr';
  prProvider: 'github' | 'gitlab';
  mergeBackToDevelop: boolean;
}

export interface KunjConfig {
  preferences: {
    autoStash: boolean;
    branchSort: "recent" | "alphabetical";
    showStashDetails: boolean;
    pageSize: number;
    showOnlyWIP: boolean;
    wipTags: string[];
    doneTags: string[];
    personalWIPMode: boolean;
    recentDays: number;
    stashAgeDays: number;
    showOnlyConfigured: boolean;
    graphUnicode?: boolean;
    graphStyle?: "default" | "light" | "dark";
    defaultBaseBranch?: string;
    baseFromOrigin?: boolean;
  };
  aliases: Record<string, string>;
  ai?: {
    provider?: "bedrock" | "openai" | "anthropic";
    model?: string;
    modelSmall?: string;
    awsRegion?: string;
    enabled?: boolean;
    autoGenerateCommitMessage?: boolean;
    includeBranchContext?: boolean;
    maxContextCommits?: number;
    commitStyle?: "conventional" | "semantic" | "simple" | "gitmoji" | "caveman" | "custom";
    subjectMaxLength?: number;
    includeBody?: boolean;
    customInstructions?: string;
    autoGeneratePRDescription?: boolean;
    includeDiffInPR?: boolean;
  };
  flow?: FlowConfig;
  worktree?: {
    baseDir?: string;
    editorCommand?: string;
  };
  repos?: { cloneDir?: string; cloneBare?: boolean };
  agent?: { command?: string; antigravityCommand?: string; default?: string; shareSkills?: boolean; hooks?: boolean; plan?: boolean; taskList?: boolean; tmux?: boolean; tmuxStatus?: boolean; suspendAfterMinutes?: number };
  container?: {
    image?: string;
    agentCommand?: string;
    env?: string[];
    // Forward `gh auth token` as GH_TOKEN when the host env has no token (default true)
    useGhToken?: boolean;
    files?: string[];
    keepFiles?: boolean;
    /** Copy ~/.claude configuration into containers (default true) */
    claudeConfig?: boolean;
    network?: { allow?: string[]; allowHost?: boolean };
    dockerContext?: string;
    // The remote (kunj remote add) whose kunj serve runs this repository's containers; '' or unset: the laptop's Docker
    remote?: string;
    cpus?: string;
    memory?: string;
    // --pids-limit of main containers and services (0 = none); the network helper gets its own small one
    pidsLimit?: number;
    publish?: string[];
    forward?: { auto?: boolean; ignore?: Array<number | string> | number | string };
    // `kunj container prune` removes stopped containers created longer ago (0/unset = off)
    pruneAfterDays?: number;
    // `kunj container prune` removes blueprint snapshots no container uses, built longer ago (0 = off)
    snapshotPruneDays?: number;
    // Cache volumes shared by every branch container of the repository: [{ name, path }] (src/lib/container/caches.ts)
    caches?: unknown;
    // Sidecar services by name (validated by parseServices in src/lib/container/services.ts)
    services?: Record<string, unknown>;
    // Docker inside the branch container (src/lib/container/dind.ts); privileged needs allowPrivileged
    dockerInDocker?: 'off' | 'sysbox' | 'privileged';
    allowPrivileged?: boolean;
    // Host MCP servers bridged into the container; v1: only "chrome" (src/lib/container/mcpbridge.ts)
    mcp?: Record<string, unknown>;
  };
  // Cloud machines (docs/specs/cloud-machines.md), read where the coordinator runs
  machine?: {
    provider?: string;
    network?: 'tunnel' | 'private';
    size?: string;
    diskGb?: number;
    spot?: boolean;
    selfSuspend?: boolean;
    idleMinutes?: number;
    bootTimeoutMs?: number;
    pairWindowMinutes?: number;
    coordinatorIdleMinutes?: number;
    image?: string;
    kunjPackage?: string;
    bootstrap?: boolean;
    /** Where caches are kept outside the machines: { bucket, prefix? } */
    cache?: unknown;
    // machine.<provider>: that provider's own block (machine.gce: src/lib/machines/providers/gce.ts)
    [provider: string]: unknown;
  };
  // Commands run by kunj hooks, keyed by hook name (see src/lib/hook-defs.ts)
  hooks?: Partial<Record<HookName, string | string[]>>;
  jira?: {
    enabled: boolean;
    baseUrl: string;
    email: string;
    apiToken: string;
    projectKey: string;
    defaultIssueType: 'Story' | 'Bug' | 'Task' | 'Epic';
    boardId?: string;
    aiGeneration?: boolean;
  };
  slack?: {
    enabled: boolean;
    token: string;
    signingSecret: string;
    appToken: string;
    channels: string[];
  };
}

export interface BranchStash {
  ref: string;  // git stash reference like stash@{0}
  message: string;
  timestamp: string;
  files?: number;
  additions?: number;
  deletions?: number;
}

export interface BranchMetadata {
  description?: string;
  tags?: string[];
  notes?: string;
  relatedIssues?: string[];
  lastSwitched?: string;
  stashes?: BranchStash[];
  flowType?: 'feature' | 'release' | 'hotfix';
  flowBase?: string;
  flowStatus?: 'active' | 'finished';
  flowCreated?: string;
  prUrl?: string;
  jiraIssueKey?: string;
  jiraIssueTitle?: string;
  jiraIssueStatus?: string;
  jiraIssueType?: string;
}

export interface BranchesMetadata {
  branches: Record<string, BranchMetadata>;
}

export interface GitCommandResult {
  success: boolean;
  message: string;
}

export interface BranchInfo {
  name: string;
  lastActivity?: string;
}

export interface CommandOptions {
  stash?: boolean;
  force?: boolean;
  remote?: boolean;
  all?: boolean;
  wip?: boolean;
  configured?: boolean;
  set?: string;
  get?: string;
  list?: boolean;
  interactive?: boolean;
  reset?: boolean;
  clear?: boolean;
  desc?: string;
  tag?: string[];
  verbose?: boolean;
}