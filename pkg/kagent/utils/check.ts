// Two-step access check (SSAR, then agent card), ported from the portal's
// clusters/check.go. Never cached.

import {
  HttpError, KagentTarget, canProxy, getAgentCard, refString
} from './kagent';

export type Outcome = 'ready' | 'no-access' | 'not-installed' | 'agent-not-found' | 'not-running' | 'unreachable' | 'denied' | 'expired' | 'bad-card' | 'unexpected' | 'check-failed';

export interface CheckResult {
  outcome: Outcome;
  message: string;
  card?: { name: string; version: string; streaming: boolean };
  ssarMs?: number;
  cardMs?: number;
  /** short technical detail */
  detail?: string;
}

export const EXPIRED_MSG = 'Your Rancher session has expired. Reload the page to log in again.';

/** kagent's own 404 for an agent it doesn't serve: "Agent <ns>/<name> not found". */
function agentNotFound(body: string, t: KagentTarget): boolean {
  return body.trim().startsWith(`Agent ${ refString({ namespace: t.agentNamespace, name: t.agentName }) } not found`);
}

export async function runCheck(t: KagentTarget, csrf: string, isDefaultAgent: boolean): Promise<CheckResult> {
  let ssarMs: number;

  try {
    const ssar = await canProxy(t, csrf);

    ssarMs = ssar.ms;
    if (!ssar.value.allowed) {
      return {
        outcome: 'no-access', message: "You don't have kagent access on this cluster", ssarMs, detail: ssar.value.reason || undefined
      };
    }
  } catch (err) {
    const e = err as Error & { status?: number };

    if (e instanceof HttpError && e.status === 401) {
      return {
        outcome: 'expired', message: EXPIRED_MSG, detail: 'HTTP 401 from Rancher'
      };
    }
    const detail = e instanceof HttpError ? `HTTP ${ e.status } from Rancher` : (e?.message || String(e));

    return {
      outcome: 'check-failed', message: `Permission check failed: ${ detail }`, detail
    };
  }

  const start = performance.now();

  try {
    const { value, ms } = await getAgentCard(t, csrf);

    if (!value || typeof value !== 'object' || typeof value.name !== 'string' || !value.name) {
      return {
        outcome: 'bad-card', message: 'Unexpected agent card format', ssarMs, cardMs: ms, detail: 'card has no name'
      };
    }

    return {
      outcome: 'ready',
      message: 'kagent is ready',
      card:    {
        name: value.name, version: String(value.version ?? ''), streaming: value.capabilities?.streaming === true
      },
      ssarMs,
      cardMs: ms,
    };
  } catch (err) {
    const e = err as Error & { status?: number };
    const cardMs = Math.round(performance.now() - start);
    const base = { ssarMs, cardMs };

    if (e instanceof HttpError) {
      const detail = `HTTP ${ e.status } from Rancher`;

      switch (e.status) {
      case 404:
        if (!isDefaultAgent && agentNotFound(e.body, t)) {
          return {
            ...base, outcome: 'agent-not-found', message: "This agent isn't available on this cluster", detail
          };
        }

        return {
          ...base, outcome: 'not-installed', message: "kagent or the agent isn't installed on this cluster", detail
        };
      case 503:
        return {
          ...base, outcome: 'not-running', message: 'kagent is installed but not running', detail
        };
      case 502:
        return {
          ...base, outcome: 'unreachable', message: 'Cluster unreachable through Rancher', detail
        };
      case 403:
        return {
          ...base, outcome: 'denied', message: 'Access denied by the cluster (the permission check said yes)', detail
        };
      case 401:
        return {
          ...base, outcome: 'expired', message: EXPIRED_MSG, detail
        };
      default:
        return {
          ...base, outcome: 'unexpected', message: `Unexpected response (HTTP ${ e.status })`, detail
        };
      }
    }
    if (e instanceof SyntaxError) {
      return {
        ...base, outcome: 'bad-card', message: 'Unexpected agent card format', detail: e.message
      };
    }

    return {
      ...base, outcome: 'unreachable', message: 'Cluster unreachable through Rancher', detail: e?.message || String(e)
    };
  }
}
