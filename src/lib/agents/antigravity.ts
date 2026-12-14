// The Antigravity CLI (`agy`): how kunj starts it and what its transcript looks like. Its hooks and
// skills come from a plugin kunj writes for each session (antigravity-plugin.ts), loaded with --add-dir.
// Checked against agy 1.5.30; what was observed and what is documented: docs/specs/antigravity-agent.md.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { commandName, fileArgument, shQuote } from './common';
import type { AgentAdapter, AgentLaunch } from './types';

/** The first agy whose hook input has rootConversationId, which tells a subagent from the agent. */
export const AGY_MIN_VERSION = '1.5.22';

/** `1.5.30` ≥ `1.5.22`; null when the text holds no version. */
export function versionAtLeast(text: string, min: string): boolean | null {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!found) return null;
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = Number(found[i + 1]) - want[i];
    if (d !== 0) return d > 0;
  }
  return true;
}

// null: it could not be asked (a program only the login shell finds), which is not a reason to hold back
function agyVersion(command: string): Promise<string | null> {
  const program = command.trim().split(/\s+/)[0] ?? 'agy';
  return new Promise(resolve => {
    execFile(program, ['--version'], { timeout: 5000 }, (error, stdout) => resolve(error ? null : String(stdout).trim()));
  });
}

export function buildAgyCommand(l: AgentLaunch): string {
  return [
    l.command.trim(),
    ...(l.pluginDir ? ['--add-dir', shQuote(l.pluginDir)] : []),
    ...(l.resumeId ? ['--conversation', l.resumeId] : []),
    ...(l.promptFile ? ['-i', fileArgument(l.promptFile)] : []),
  ].join(' ');
}

/** The first prompt in an agy transcript (transcript_full.jsonl), from its first 256 KB; null when there is none. */
export function agyConversationTitle(transcript: unknown, maxBytes = 256 * 1024): string | null {
  if (typeof transcript !== 'string' || !path.isAbsolute(transcript)) return null;
  let text: string;
  try {
    const fd = fs.openSync(transcript, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      text = buf.subarray(0, fs.readSync(fd, buf, 0, maxBytes, 0)).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"USER_INPUT"')) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'USER_INPUT' || typeof entry.content !== 'string') continue;
    const asked = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(entry.content);
    const oneLine = (asked ? asked[1] : entry.content).replace(/\s+/g, ' ').trim();
    if (!oneLine || oneLine.startsWith('<')) continue;
    return oneLine.length > 100 ? `${oneLine.slice(0, 99)}…` : oneLine;
  }
  return null;
}

export const antigravity: AgentAdapter = {
  kind: 'antigravity',
  title: 'Antigravity',
  matches: command => commandName(command) === 'agy',
  can: { teleport: false },
  planEnv: {},
  async prepare(p) {
    const version = await agyVersion(p.command);
    if (version !== null && versionAtLeast(version, AGY_MIN_VERSION) === false) {
      return { pluginDir: null, integrated: false, notice: `agy ${version} is too old to report its state and plan to kunj (${AGY_MIN_VERSION} or newer does): run \`agy update\`.` };
    }
    // loaded only here: the listing imports the adapters for their names and titles
    const { writeAgyPlugin } = await import('./antigravity-plugin');
    try {
      const dir = writeAgyPlugin(p);
      if (dir) return { pluginDir: dir, integrated: p.hooks };
    } catch (error) {
      return { pluginDir: null, integrated: false, notice: `kunj's plugin for agy could not be written, so this agent shows no state or plan: ${(error as Error).message}` };
    }
    return { pluginDir: null, integrated: false, notice: 'No place for kunj\'s agy plugin that keeps agy working in this worktree, so this agent shows no state or plan.' };
  },
  build: buildAgyCommand,
  conversationTitle: transcript => agyConversationTitle(transcript),
};
