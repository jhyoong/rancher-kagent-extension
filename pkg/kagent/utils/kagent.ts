// Calls to kagent through Rancher's cluster proxy, from the browser, using the
// user's Rancher session (R_SESS cookie) and the CSRF header the dashboard
// itself sends (shell/plugins/axios.js).
//
// BASE = /k8s/clusters/<cluster>/api/v1/namespaces/<ns>/services/<svc>/proxy

import { readSSE } from './sse';
import { A2AEvent, parseEvent } from './events';

export interface KagentTarget {
  clusterId: string;
  /** Namespace of the kagent controller Service. */
  namespace: string;
  /** Service proxy name, e.g. http:kagent-controller:8083 */
  service: string;
  agentNamespace: string;
  agentName: string;
}

export const DEFAULT_TARGET: Omit<KagentTarget, 'clusterId'> = {
  namespace:      'kagent',
  service:        'http:kagent-controller:8083',
  agentNamespace: 'kagent',
  agentName:      'k8s-agent',
};

/** Like Go's url.PathEscape: encodes a path segment but keeps ':' (used in
 *  the service proxy name) readable. */
export function seg(s: string): string {
  return encodeURIComponent(s).replace(/%3A/gi, ':');
}

export function clusterBase(clusterId: string): string {
  return `/k8s/clusters/${ seg(clusterId) }`;
}

export function proxyBase(t: KagentTarget): string {
  return `${ clusterBase(t.clusterId) }/api/v1/namespaces/${ seg(t.namespace) }/services/${ seg(t.service) }/proxy`;
}

export function agentPath(t: KagentTarget): string {
  return `${ proxyBase(t) }/api/a2a/${ seg(t.agentNamespace) }/${ seg(t.agentName) }`;
}

/** Read the dashboard's CSRF cookie. */
export function readCsrfCookie(cookie: string = typeof document === 'undefined' ? '' : document.cookie): string {
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');

    if (eq > 0 && part.slice(0, eq).trim() === 'CSRF') {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }

  return '';
}

export class HttpError extends Error {
  constructor(public status: number, public body: string, public url: string) {
    super(`HTTP ${ status }`);
    this.name = 'HttpError';
  }
}

/** An error kagent reported in its {error, data, message} envelope. */
export class KagentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KagentError';
  }
}

export interface AgentRef {
  namespace: string;
  name: string;
}

export function refString(a: AgentRef): string {
  return `${ a.namespace }/${ a.name }`;
}

function dnsLabel(s: string): boolean {
  return s.length > 0 && s.length <= 63 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(s);
}

function dnsSubdomain(s: string): boolean {
  return s.length > 0 && s.length <= 253 && s.split('.').every(dnsLabel);
}

/** Namespace is a DNS-1123 label, name a DNS-1123 subdomain. */
export function validRef(a: AgentRef): boolean {
  return dnsLabel(a.namespace) && dnsSubdomain(a.name);
}

/** "ns/name" -> AgentRef, or null unless both parts are valid k8s names. */
export function parseRef(s: string): AgentRef | null {
  const parts = s.split('/');

  if (parts.length !== 2) {
    return null;
  }
  const ref = { namespace: parts[0], name: parts[1] };

  return validRef(ref) ? ref : null;
}

export interface Timed<T> {
  ms: number;
  status: number;
  value: T;
}

function headers(csrf: string, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { Accept: 'application/json', ...extra };

  if (csrf) {
    h['x-api-csrf'] = csrf;
  }

  return h;
}

async function bodySnippet(r: Response): Promise<string> {
  try {
    return (await r.text()).slice(0, 2000);
  } catch {
    return '';
  }
}

async function getJSON<T = any>(url: string, csrf: string): Promise<Timed<T>> {
  const start = performance.now();
  const r = await fetch(url, { credentials: 'include', headers: headers(csrf) });

  if (!r.ok) {
    throw new HttpError(r.status, await bodySnippet(r), url);
  }
  const value = await r.json();

  return {
    ms: Math.round(performance.now() - start), status: r.status, value
  };
}

/** GET {proxyBase}{path} and unwrap kagent's {error, data, message} envelope. */
export async function getEnvelope<T = unknown>(t: KagentTarget, path: string, csrf: string): Promise<T> {
  const { value } = await getJSON(`${ proxyBase(t) }${ path }`, csrf);

  if (value?.error) {
    throw new KagentError(String(value.message || 'kagent returned an error'));
  }

  return value?.data as T;
}

/** GET {BASE}/version, e.g. {"kagent_version":"0.9.6",...} */
export function getVersion(t: KagentTarget, csrf: string) {
  return getJSON(`${ proxyBase(t) }/version`, csrf);
}

/** GET the agent card. */
export function getAgentCard(t: KagentTarget, csrf: string) {
  return getJSON(`${ agentPath(t) }/.well-known/agent.json`, csrf);
}

/** The Service name inside a proxy name "[scheme:]name[:port]":
 *  http:kagent-controller:8083 -> kagent-controller */
export function serviceName(proxyName: string): string {
  const parts = proxyName.split(':');

  if (parts.length > 1 && (parts[0] === 'http' || parts[0] === 'https')) {
    parts.shift();
  }

  return parts[0];
}

export interface AccessResult {
  allowed: boolean;
  reason: string;
}

/**
 * SelfSubjectAccessReview for `create services/proxy` on the controller
 * Service, as the user. This is also the spike's check that a POST with
 * x-api-csrf is accepted through /k8s/clusters.
 */
export async function canProxy(t: KagentTarget, csrf: string): Promise<Timed<AccessResult>> {
  const start = performance.now();
  const url = `${ clusterBase(t.clusterId) }/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`;
  const name = serviceName(t.service);
  const r = await fetch(url, {
    method:      'POST',
    credentials: 'include',
    headers:     headers(csrf, { 'Content-Type': 'application/json' }),
    body:        JSON.stringify({
      apiVersion: 'authorization.k8s.io/v1',
      kind:       'SelfSubjectAccessReview',
      spec:       {
        resourceAttributes: {
          namespace: t.namespace, verb: 'create', resource: 'services', subresource: 'proxy', name
        }
      }
    })
  });

  if (!r.ok) {
    throw new HttpError(r.status, await bodySnippet(r), url);
  }
  const body = await r.json();

  return {
    ms:     Math.round(performance.now() - start),
    status: r.status,
    value:  { allowed: body?.status?.allowed === true, reason: String(body?.status?.reason ?? '') }
  };
}

export interface StreamRequest {
  text: string;
  contextId: string;
  /** Set to resume a paused task (HITL); omitted for a new turn. */
  taskId?: string;
}

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }

  return `${ Date.now().toString(16) }-${ Math.random().toString(16).slice(2) }`;
}

export function streamBody(req: StreamRequest) {
  const message: Record<string, unknown> = {
    kind:      'message',
    messageId: newId(),
    contextId: req.contextId,
    role:      'user',
    parts:     [{ kind: 'text', text: req.text }],
  };

  if (req.taskId) {
    message.taskId = req.taskId;
  }

  return {
    jsonrpc: '2.0',
    id:      newId(),
    method:  'message/stream',
    params:  { message },
  };
}

export interface StreamItem {
  /** ms since the request was sent */
  at: number;
  raw: string;
  event?: A2AEvent;
  parseError?: string;
}

export interface StreamOpen {
  status: number;
  contentType: string;
  /** ms from send to response headers */
  headersMs: number;
  items: AsyncGenerator<StreamItem>;
}

/** POST message/stream (body from streamBody) and read the reply as it arrives. */
export async function openStream(t: KagentTarget, csrf: string, body: object, signal?: AbortSignal): Promise<StreamOpen> {
  const url = `${ agentPath(t) }/`;
  const start = performance.now();
  const r = await fetch(url, {
    method:      'POST',
    credentials: 'include',
    signal,
    headers:     headers(csrf, { Accept: 'text/event-stream', 'Content-Type': 'application/json' }),
    body:        JSON.stringify(body),
  });

  if (!r.ok || !r.body) {
    throw new HttpError(r.status, await bodySnippet(r), url);
  }
  const stream = r.body;

  async function* items(): AsyncGenerator<StreamItem> {
    for await (const raw of readSSE(stream)) {
      const at = Math.round(performance.now() - start);

      try {
        yield {
          at, raw, event: parseEvent(raw)
        };
      } catch (e: any) {
        yield {
          at, raw, parseError: e?.message || String(e)
        };
      }
    }
  }

  return {
    status:      r.status,
    contentType: r.headers.get('content-type') || '',
    headersMs:   Math.round(performance.now() - start),
    items:       items(),
  };
}
