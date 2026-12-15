// Installing the companion apps - the VS Code extension and the Workspace app -
// from the GitHub release assets the release workflow attaches
// (kunj-worktrees-<version>.vsix and Kunj-workspace-<version>.zip).

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { UserError } from './errors';

const execFileAsync = promisify(execFile);

export const RELEASES_REPO = 'adrianj98/kunj';
export const VSCODE_EXTENSION_ID = 'kunj.kunj-worktrees';
export const WORKSPACE_APP_NAME = 'Kunj Workspace.app';

export type CompanionApp = 'vscode' | 'workspace';

export const COMPANION_APPS: Record<CompanionApp, { label: string; asset: RegExp }> = {
  vscode: { label: 'VS Code extension (Kunj Worktrees)', asset: /^kunj-worktrees-.*\.vsix$/ },
  workspace: { label: 'Kunj Workspace app', asset: /^Kunj-workspace-.*\.zip$/ },
};

// The Workspace app's executable, quit before the app is replaced
const WORKSPACE_APP_EXECUTABLE = 'KunjWorkspace';

export interface ReleaseAsset {
  tag: string;
  name: string;
  url: string;
}

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  assets: Array<{ name: string; browser_download_url: string }>;
}

async function githubJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'kunj-cli' },
  });
  if (!response.ok) {
    throw new UserError(
      `GitHub answered ${response.status} when looking up kunj's releases.`,
      response.status === 403 || response.status === 429
        ? 'GitHub is rate limiting this address: wait a while and try again.'
        : `Try again later, or download the app from https://github.com/${RELEASES_REPO}/releases.`
    );
  }
  return (await response.json()) as T;
}

// Pick the asset for an app from a list of releases: the release for
// `version` when it has one, otherwise the newest release that does.
// Exposed for testing.
export function pickAsset(releases: GitHubRelease[], app: CompanionApp, version?: string): ReleaseAsset | null {
  const pattern = COMPANION_APPS[app].asset;
  const withAsset = releases
    .filter(r => !r.draft)
    .map(r => ({ release: r, asset: r.assets.find(a => pattern.test(a.name)) }))
    .filter(r => r.asset);
  const wanted = version ? withAsset.find(r => r.release.tag_name.replace(/^v/, '') === version.replace(/^v/, '')) : undefined;
  const chosen = wanted || withAsset[0];
  if (!chosen || !chosen.asset) return null;
  return { tag: chosen.release.tag_name, name: chosen.asset.name, url: chosen.asset.browser_download_url };
}

export async function findReleaseAsset(app: CompanionApp, version?: string): Promise<ReleaseAsset | null> {
  // Releases come newest first
  const releases = await githubJson<GitHubRelease[]>(`https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=20`);
  return pickAsset(releases, app, version);
}

export async function downloadAsset(asset: ReleaseAsset): Promise<string> {
  const response = await fetch(asset.url, { headers: { 'User-Agent': 'kunj-cli' } });
  if (!response.ok) {
    throw new UserError(`Downloading ${asset.name} failed (HTTP ${response.status}).`, `Try again, or download it by hand from ${asset.url}.`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-install-'));
  const file = path.join(dir, asset.name);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

// ---------------------------------------------------------------------------
// VS Code
// ---------------------------------------------------------------------------

// The editor CLI to install into: an explicit one, else `code`
export function editorCli(editor?: string): string {
  return (editor || 'code').trim().split(/\s+/)[0];
}

export async function isVscodeExtensionInstalled(editor?: string): Promise<boolean | null> {
  try {
    const { stdout } = await execFileAsync(editorCli(editor), ['--list-extensions'], { timeout: 20000 });
    return stdout.split('\n').some(line => line.trim().toLowerCase() === VSCODE_EXTENSION_ID);
  } catch {
    return null; // editor CLI not available
  }
}

export async function installVscodeExtension(vsixPath: string, editor?: string): Promise<void> {
  const cli = editorCli(editor);
  try {
    await execFileAsync(cli, ['--install-extension', vsixPath, '--force'], { timeout: 120000 });
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      throw new UserError(
        `The editor command ${cli} is not installed or not on your PATH.`,
        `In VS Code run "Shell Command: Install 'code' command in PATH", or pass --editor <cli>.`
      );
    }
    const detail = String(error?.stderr || error?.message || error).trim().split('\n').pop();
    throw new UserError(`${cli} could not install the extension: ${detail}`, `Install ${vsixPath} by hand from the editor's Extensions view.`);
  }
}

// ---------------------------------------------------------------------------
// Workspace app (macOS)
// ---------------------------------------------------------------------------

// /Applications when it is writable, otherwise ~/Applications
export function macAppDestination(): string {
  try {
    fs.accessSync('/Applications', fs.constants.W_OK);
    return '/Applications';
  } catch {
    return path.join(os.homedir(), 'Applications');
  }
}

const APPLICATION_DIRS = () => ['/Applications', path.join(os.homedir(), 'Applications')];

export function installedWorkspaceApp(dirs: string[] = APPLICATION_DIRS()): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, WORKSPACE_APP_NAME);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface InstallWorkspaceAppOptions {
  launch?: boolean; // open it afterwards (default true)
  quit?: boolean; // quit a running copy first (default true)
  dirs?: string[]; // where to look for and install it; tests only (default /Applications, ~/Applications)
}

// Unzip the app into place, replacing (and quitting) any existing copy,
// clear the download quarantine (the app is not notarized) and launch it.
export async function installWorkspaceApp(zipPath: string, options: InstallWorkspaceAppOptions = {}): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new UserError('The Workspace app only runs on macOS.', 'On this system install the VS Code extension: `kunj install vscode`.');
  }
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-app-'));
  try {
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, staging]);
    const built = path.join(staging, WORKSPACE_APP_NAME);
    if (!fs.existsSync(built)) {
      throw new UserError(`${WORKSPACE_APP_NAME} not found in ${path.basename(zipPath)}.`, 'The download looks incomplete: run `kunj install` again.');
    }

    const installed = installedWorkspaceApp(options.dirs);
    const destDir = installed ? path.dirname(installed) : options.dirs ? options.dirs[0] : macAppDestination();
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, WORKSPACE_APP_NAME);

    if (options.quit !== false) {
      await execFileAsync('/usr/bin/pkill', ['-x', WORKSPACE_APP_EXECUTABLE]).catch(() => undefined);
    }
    fs.rmSync(dest, { recursive: true, force: true });
    await execFileAsync('/usr/bin/ditto', [built, dest]);
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', dest]).catch(() => undefined);

    if (options.launch !== false) {
      await execFileAsync('/usr/bin/open', [dest]).catch(() => undefined);
    }
    return dest;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
