// Keep files in a branch container (remote-parity.md G4): applied on create and again on every start,
// but a file is replaced only while the container's copy is still the one kunj wrote last time, so an
// edit made in the container (by the agent or by hand) is never overwritten without --force. What kunj
// wrote is recorded as sha256 hashes in /workspace/.git/kunj/keep-applied (in the workspace volume,
// never committed).
import fs from 'fs';
import path from 'path';
import { ContainerBackend } from './backend';
import { ContainerError } from './errors';
import { tarEntries } from './image';
import { getKeepDir, listKeptFiles } from '../keep';

export const KEEP_RECORD = '/workspace/.git/kunj/keep-applied';

/**
 * Run as the sandbox user with the keep files as a tar on stdin; $1 is 1 to replace edited copies.
 * Prints one `applied|same|kept<TAB>path` line per file and rewrites the record.
 */
export const KEEP_SYNC_SCRIPT = [
  'set -e',
  'force="$1"; rec=' + KEEP_RECORD,
  't=$(mktemp -d /tmp/kunj-keep.XXXXXX); trap \'rm -rf "$t"\' EXIT',
  'tar -mxf - -C "$t"',
  'mkdir -p "${rec%/*}"; touch "$rec"; next="$t.rec"; : > "$next"',
  'cd "$t"',
  'find . -type f | sed "s|^\\./||" | while IFS= read -r p; do',
  '  nh=$(sha256sum < "./$p" | cut -d" " -f1)',
  '  old=$(awk -F"\\t" -v p="$p" \'$2 == p { h = $1 } END { print h }\' "$rec")',
  '  d="/workspace/$p"',
  '  if [ -L "$d" ] || { [ -e "$d" ] && [ ! -f "$d" ]; }; then',
  '    echo "kept	$p"; [ -z "$old" ] || printf "%s\\t%s\\n" "$old" "$p" >> "$next"; continue',
  '  fi',
  '  if [ -f "$d" ]; then',
  '    ch=$(sha256sum < "$d" | cut -d" " -f1)',
  '    if [ "$ch" = "$nh" ]; then echo "same	$p"; printf "%s\\t%s\\n" "$nh" "$p" >> "$next"; continue; fi',
  '    if [ "$force" != 1 ] && [ "$ch" != "$old" ]; then',
  '      echo "kept	$p"; [ -z "$old" ] || printf "%s\\t%s\\n" "$old" "$p" >> "$next"; continue',
  '    fi',
  '  fi',
  // A failed write keeps the old record and says so: never reported as applied
  '  if mkdir -p "$(dirname "$d")" && cp -p "./$p" "$d.kunj-new" && mv -f "$d.kunj-new" "$d"; then',
  '    echo "applied	$p"; printf "%s\\t%s\\n" "$nh" "$p" >> "$next"',
  '  else',
  '    rm -f "$d.kunj-new"; echo "failed	$p"; [ -z "$old" ] || printf "%s\\t%s\\n" "$old" "$p" >> "$next"',
  '  fi',
  'done',
  'mv -f "$next" "$rec"',
].join('\n');

export interface KeepSyncResult {
  /** Written into the container now */
  applied: string[];
  /** Already the same */
  same: string[];
  /** Changed in the container since kunj wrote it (or never written by kunj and different): left alone */
  kept: string[];
  /** Could not be written (the old record is kept) */
  failed: string[];
}

/** The keep store's files; paths with a tab or newline are left out (the record is line-based). */
export function keepEntries(): Array<{ path: string; content: Buffer; mode: number }> {
  const keepDir = getKeepDir();
  return listKeptFiles()
    .filter(rel => !/[\t\n\r]/.test(rel))
    .map(rel => {
      const full = path.join(keepDir, ...rel.split('/'));
      return { path: rel, content: fs.readFileSync(full), mode: fs.statSync(full).mode & 0o777 };
    });
}

export function parseKeepSync(stdout: string): KeepSyncResult {
  const result: KeepSyncResult = { applied: [], same: [], kept: [], failed: [] };
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const what = line.slice(0, tab);
    if (what === 'applied' || what === 'same' || what === 'kept' || what === 'failed') result[what].push(line.slice(tab + 1));
  }
  return result;
}

export async function syncKeepFiles(
  backend: ContainerBackend,
  id: string,
  user: string,
  opts: { force: boolean; entries?: Array<{ path: string; content: Buffer; mode: number }> }
): Promise<KeepSyncResult> {
  const entries = opts.entries ?? keepEntries();
  if (!entries.length) return { applied: [], same: [], kept: [], failed: [] };
  const r = await backend.exec(id, ['sh', '-c', KEEP_SYNC_SCRIPT, 'sh', opts.force ? '1' : '0'], {
    user: user || undefined,
    stdin: tarEntries(entries),
  });
  if (r.exitCode !== 0) throw new ContainerError(`Copying the keep files into /workspace failed (exit ${r.exitCode})`);
  return parseKeepSync(r.stdout);
}

export function keptWarning(kept: string[], branch: string): string {
  return `keep file${kept.length > 1 ? 's' : ''} ${kept.join(', ')} changed in the container, so ${kept.length > 1 ? 'they are' : 'it is'} not replaced; kunj ct keep apply ${branch} --force replaces ${kept.length > 1 ? 'them' : 'it'}`;
}
