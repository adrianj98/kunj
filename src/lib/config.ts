// Configuration management for Kunj CLI

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { KunjConfig } from '../types';
import { defaultConfig, KUNJ_DIR, CONFIG_FILE } from '../constants';
import { expandConfigStrings, resolveConfigVariables, treeHasVariables } from './config-vars';
import { recordRepo } from './repos';
import { describeError } from './errors';

// Helper function to get global .kunj directory path
export function getGlobalKunjDir(): string {
  return path.join(os.homedir(), '.kunj');
}

// Helper function to get global config file path
export function getGlobalConfigPath(): string {
  return path.join(getGlobalKunjDir(), 'config.json');
}

function gitSync(args: string, cwd?: string): string | null {
  try {
    return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', ...(cwd ? { cwd } : {}) }).trim();
  } catch {
    return null;
  }
}

// Extract a repository name from a remote URL (ssh, https, or local path)
export function repoNameFromUrl(url: string): string {
  let name = url.trim().replace(/[\/\\]+$/, '');
  name = name.substring(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'), name.lastIndexOf(':')) + 1);
  return name.replace(/\.git$/, '');
}

// Get the main (common) directory of the repository, shared across all worktrees
let commonRootCache: string | null | undefined;
let commonDirCache: string | null = null;
export function getRepoCommonRoot(): string | null {
  if (commonRootCache !== undefined) {
    return commonRootCache;
  }
  const commonDir = gitSync('rev-parse --path-format=absolute --git-common-dir');
  commonDirCache = commonDir;
  if (!commonDir) {
    commonRootCache = null;
    return null;
  }
  // Non-bare repos: <root>/.git. Bare repos: the directory itself.
  commonRootCache = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
  return commonRootCache;
}

// The git common dir (<root>/.git, or the repository itself when bare)
export function getRepoCommonDir(): string | null {
  getRepoCommonRoot();
  return commonDirCache;
}

// The origin remote's URL, or null when there is none
let originUrlCache: string | null | undefined;
export function getOriginUrl(): string | null {
  if (originUrlCache === undefined) {
    originUrlCache = gitSync('remote get-url origin') || null;
  }
  return originUrlCache;
}

// Resolve the repository name used to namespace ~/.kunj/{reponame}
let repoNameCache: string | null | undefined;
export function getRepoName(): string | null {
  if (repoNameCache !== undefined) {
    return repoNameCache;
  }
  const origin = getOriginUrl();
  if (origin) {
    const fromUrl = repoNameFromUrl(origin);
    if (fromUrl) {
      repoNameCache = fromUrl;
      return repoNameCache;
    }
  }
  const root = getRepoCommonRoot();
  repoNameCache = root ? path.basename(root).replace(/\.git$/, '') : null;
  return repoNameCache;
}

// Test/refresh helper: clear cached repo resolution
export function resetRepoCache(): void {
  commonRootCache = undefined;
  commonDirCache = null;
  repoNameCache = undefined;
  originUrlCache = undefined;
  migrationChecked = false;
}

// Helper function to get the per-repository kunj directory path.
// Lives in ~/.kunj/{reponame} so every worktree of a repo shares it.
// Outside a git repository, falls back to ./.kunj in the current directory.
let migrationChecked = false;
export function getKunjDir(): string {
  const repoName = getRepoName();
  if (!repoName) {
    return path.join(process.cwd(), KUNJ_DIR);
  }
  const dir = path.join(getGlobalKunjDir(), repoName);
  if (!migrationChecked) {
    migrationChecked = true;
    migrateLegacyKunjDir(dir);
    // Remember where the repository lives for `kunj repos` (the Workspace app)
    getRepoCommonRoot();
    if (commonDirCache) recordRepo(commonDirCache);
  }
  return dir;
}

// One-time migration: copy a legacy ./.kunj directory into the new location
// Only files git does not track are copied: repositories now commit .kunj/ (the blueprint, presets),
// and a committed .kunj/config.json must never become host config (hooks.*, container.mcp). The
// blueprint and presets are the repository's, never migrated. When git cannot list the tracked files,
// nothing is copied.
export function migrateLegacyKunjDir(newDir: string, cwd: string = process.cwd()): void {
  try {
    if (fs.existsSync(newDir)) {
      return;
    }
    const candidates = [path.join(cwd, KUNJ_DIR)];
    const toplevel = gitSync('rev-parse --show-toplevel', cwd);
    if (toplevel) {
      candidates.push(path.join(toplevel, KUNJ_DIR));
    }
    const legacy = candidates.find(c => fs.existsSync(path.join(c, CONFIG_FILE)) || fs.existsSync(path.join(c, 'branches.json')));
    if (!legacy) {
      return;
    }
    const listed = gitSync('ls-files -z -- .', legacy);
    if (listed === null) {
      return;
    }
    const tracked = new Set(listed.split('\0').filter(Boolean));
    const copied: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(legacy, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (child === 'blueprint.json' || child === 'presets') continue;
        if (entry.isDirectory()) {
          walk(child);
        } else if (entry.isFile() && !tracked.has(child)) {
          const target = path.join(newDir, ...child.split('/'));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(path.join(legacy, ...child.split('/')), target);
          copied.push(child);
        }
      }
    };
    walk('');
    // Created even when nothing was copied, so the check does not run again on every command
    fs.mkdirSync(newDir, { recursive: true });
    if (copied.length) console.error(`kunj: migrated ${legacy} -> ${newDir} (${copied.join(', ')})`);
  } catch {
    // Migration is best-effort
  }
}

// Helper function to get local config file path
export function getConfigPath(): string {
  return path.join(getKunjDir(), CONFIG_FILE);
}

// Initialize global .kunj directory if it doesn't exist
export function initGlobalKunjDirectory(): void {
  const globalKunjDir = getGlobalKunjDir();
  if (!fs.existsSync(globalKunjDir)) {
    fs.mkdirSync(globalKunjDir, { recursive: true });
  }
}

// Initialize local .kunj directory if it doesn't exist
export function initKunjDirectory(): void {
  const kunjDir = getKunjDir();
  if (!fs.existsSync(kunjDir)) {
    fs.mkdirSync(kunjDir, { recursive: true });
  }
}

// Deep merge function for config objects
function deepMerge(target: any, source: any): any {
  const output = { ...target };
  if (isObject(target) && isObject(source)) {
    Object.keys(source).forEach(key => {
      if (isObject(source[key])) {
        if (!(key in target)) {
          Object.assign(output, { [key]: source[key] });
        } else {
          output[key] = deepMerge(target[key], source[key]);
        }
      } else {
        Object.assign(output, { [key]: source[key] });
      }
    });
  }
  return output;
}

function isObject(item: any): boolean {
  return item && typeof item === 'object' && !Array.isArray(item);
}

// Load global configuration
export function loadGlobalConfig(): Partial<KunjConfig> {
  try {
    initGlobalKunjDirectory();
    const globalConfigPath = getGlobalConfigPath();
    if (fs.existsSync(globalConfigPath)) {
      const data = fs.readFileSync(globalConfigPath, 'utf8');
      return JSON.parse(data);
    }
    return {};
  } catch {
    return {};
  }
}

// Load local configuration
export function loadLocalConfig(): Partial<KunjConfig> {
  try {
    initKunjDirectory();
    const configPath = getConfigPath();
    if (fs.existsSync(configPath)) {
      const data = fs.readFileSync(configPath, 'utf8');
      return JSON.parse(data);
    }
    return {};
  } catch {
    return {};
  }
}

// Load merged configuration (global -> local override)
export function loadConfig(): KunjConfig {
  try {
    // Start with defaults
    let config = { ...defaultConfig };

    // Merge global config
    const globalConfig = loadGlobalConfig();
    config = deepMerge(config, globalConfig) as KunjConfig;

    // Merge local config (overrides global)
    const localConfig = loadLocalConfig();
    config = deepMerge(config, localConfig) as KunjConfig;

    return config;
  } catch {
    return defaultConfig;
  }
}

// Config with ${...} variables expanded. Kept separate from loadConfig() so the
// raw templates stay visible to `kunj config`, and so the git call that resolves
// the variables only happens when something actually references one.
export async function loadResolvedConfig(cwd?: string): Promise<KunjConfig> {
  const config = loadConfig();
  if (!treeHasVariables(config)) return config;
  return expandConfigStrings(config, await resolveConfigVariables(cwd));
}

// Save global configuration
export function saveGlobalConfig(config: Partial<KunjConfig>): void {
  try {
    initGlobalKunjDirectory();
    const globalConfigPath = getGlobalConfigPath();
    fs.writeFileSync(globalConfigPath, JSON.stringify(config, null, 2));
  } catch (error) {
    console.error(`kunj: could not save the settings to ${getGlobalConfigPath()}: ${describeError(error).message}`);
  }
}

// Save local configuration
export function saveLocalConfig(config: Partial<KunjConfig>): void {
  try {
    initKunjDirectory();
    const configPath = getConfigPath();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  } catch (error) {
    console.error(`kunj: could not save the settings to ${getConfigPath()}: ${describeError(error).message}`);
  }
}

// Save configuration (for backward compatibility - saves to local)
export function saveConfig(config: KunjConfig): void {
  saveLocalConfig(config);
}