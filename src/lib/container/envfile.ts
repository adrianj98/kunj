// container.env and container-targeted env secrets on every start (remote-parity.md G9). The docker run
// env file holds them as they were at create; a changed value reaches new login shells and agents
// (`sh -lc`) through ~/.kunj/env.sh, re-rendered on every `kunj ct start` and sourced by a hook in
// /etc/profile.d. The values travel as a tar on the exec's stdin (mode 0600), never in argv or
// `docker exec -e`. Running processes and `kunj ct exec` keep the create-time values.
import { ContainerBackend } from './backend';
import { deliverHostFiles } from './hostpresets';

export const ENV_FILE = '.kunj/env.sh';
export const PROFILE_HOOK = '/etc/profile.d/kunj-env.sh';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `export NAME='value'` lines; names that are not shell names, and multi-line values, are left out. */
export function envFileText(env: Record<string, string>): string {
  const lines = Object.keys(env)
    .sort()
    .filter(k => ENV_NAME.test(k) && !/[\n\r\0]/.test(env[k]))
    .map(k => `export ${k}=${shellQuote(env[k])}`);
  return ['# Written by kunj ct start from container.env and secrets; replaced on every start', ...lines, ''].join('\n');
}

// Root writes only this fixed text (no value), so a shell of any user sources its own file
const HOOK_TEXT = '# kunj: container.env and secrets as of the last kunj ct start\n[ -r "$HOME/.kunj/env.sh" ] && . "$HOME/.kunj/env.sh"\n';
export const PROFILE_HOOK_SCRIPT = `mkdir -p /etc/profile.d && printf '%s' ${shellQuote(HOOK_TEXT)} > ${PROFILE_HOOK}`;

/** Renders the env file into the user's home and installs the profile hook; a failure is a warning. */
export async function renderEnvFile(
  backend: ContainerBackend,
  id: string,
  user: string,
  env: Record<string, string>,
  warn: (m: string) => void
): Promise<void> {
  // Nothing to set: no exec (a file left by an earlier start keeps its values until --rebuild)
  if (!Object.keys(env).length) return;
  try {
    await deliverHostFiles(backend, id, user, [{ path: ENV_FILE, content: Buffer.from(envFileText(env)) }]);
    const r = await backend.exec(id, ['sh', '-c', PROFILE_HOOK_SCRIPT], { user: 'root' });
    if (r.exitCode !== 0) throw new Error(`writing ${PROFILE_HOOK} failed (exit ${r.exitCode})`);
  } catch (err) {
    warn(`container.env and secrets were not refreshed for new shells: ${err instanceof Error ? err.message : String(err)}`);
  }
}
