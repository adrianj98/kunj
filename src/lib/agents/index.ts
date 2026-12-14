// The agents kunj knows. A command none of them matches runs as it is: no state, resume or plan.

import { claude } from './claude';
import type { AgentAdapter, AgentKind } from './types';

export type { AgentAdapter, AgentKind, AgentLaunch, AgentPrepare, AgentPrepared } from './types';

const ADAPTERS: readonly AgentAdapter[] = [claude];

export function adapterFor(command: string): AgentAdapter | null {
  return ADAPTERS.find(a => a.matches(command)) ?? null;
}

export function adapterOf(kind: AgentKind): AgentAdapter {
  return ADAPTERS.find(a => a.kind === kind) ?? claude;
}
