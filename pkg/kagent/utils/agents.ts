// The agents offered in the picker, ported from the portal's clusters/agents.go.

import {
  AgentRef, KagentTarget, getEnvelope, parseRef, refString, validRef
} from './kagent';

export interface AgentOption {
  ref: AgentRef;
  description: string;
}

export interface ListedAgent {
  namespace: string;
  name: string;
  description: string;
  ready: boolean;
}

interface RawAgent {
  agent?: { metadata?: { namespace?: string; name?: string }; spec?: { description?: string } };
  deploymentReady?: boolean;
  accepted?: boolean;
}

/** GET /api/agents; ready is deploymentReady && accepted. Entries without a
 *  namespace or name are dropped. */
export async function listAgents(t: KagentTarget, csrf: string): Promise<ListedAgent[]> {
  const data = await getEnvelope<RawAgent[]>(t, '/api/agents', csrf);
  const out: ListedAgent[] = [];

  for (const d of Array.isArray(data) ? data : []) {
    const ns = d?.agent?.metadata?.namespace;
    const name = d?.agent?.metadata?.name;

    if (!ns || !name || typeof ns !== 'string' || typeof name !== 'string') {
      continue;
    }
    out.push({
      namespace:   ns,
      name,
      description: String(d.agent?.spec?.description ?? ''),
      ready:       d.deploymentReady === true && d.accepted === true,
    });
  }

  return out;
}

/** Merge live (null if the list failed) with the default and current agents:
 *  default first, the rest sorted by ns/name, deduped, invalid refs dropped. */
export function buildAgentList(live: AgentOption[] | null, current: AgentRef, def: AgentRef): AgentOption[] {
  const seen = new Set<string>([refString(def)]);
  let defDesc = '';
  const rest: AgentOption[] = [];

  for (const a of live || []) {
    const key = refString(a.ref);

    if (key === refString(def)) {
      defDesc = a.description;
    }
    if (seen.has(key) || !validRef(a.ref)) {
      continue;
    }
    seen.add(key);
    rest.push(a);
  }
  if (!seen.has(refString(current))) {
    rest.push({ ref: current, description: '' });
  }
  rest.sort((a, b) => {
    const x = refString(a.ref);
    const y = refString(b.ref);

    return x < y ? -1 : x > y ? 1 : 0;
  });

  return [{ ref: def, description: defDesc }, ...rest];
}

export { parseRef };
