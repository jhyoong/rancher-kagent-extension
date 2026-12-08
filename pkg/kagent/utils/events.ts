// Parse one A2A JSON-RPC event from kagent's message/stream. Port of
// parseEvent / ParseDataPart in RANK-proxy-webapp internal/a2a.

type Meta = Record<string, unknown> | undefined | null;

export interface TextPart {
  text: string;
  partial: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export interface ToolResult {
  id: string;
  name: string;
  response: unknown;
}

export interface A2AEvent {
  /** status-update, artifact-update, task, message, error; '' when unknown */
  kind: string;
  taskId: string;
  contextId: string;
  role: string;
  state: string;
  final: boolean;
  texts: TextPart[];
  calls: ToolCall[];
  results: ToolResult[];
  /** True if the event carries an adk_request_confirmation call (HITL pause). */
  confirmation: boolean;
  errCode?: number;
  errMessage?: string;
  /** Event structure without content: safe to show in diagnostics. */
  shape: string;
}

export const CONFIRMATION_CALL = 'adk_request_confirmation';
export const CREDENTIAL_CALL = 'adk_request_credential';

export class BadEventError extends Error {
  constructor() {
    super('event is not valid JSON-RPC');
    this.name = 'BadEventError';
  }
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isTrue(m: Meta, key: string): boolean {
  return !!m && m[key] === true;
}

function isPartial(m: Meta): boolean {
  return isTrue(m, 'kagent_adk_partial') || isTrue(m, 'adk_partial');
}

/** function_call / function_response from a metadata key ending in _type
 *  (kagent_type for the Python runtime, adk_type for Go). */
function metaType(m: Meta): string {
  if (!m) {
    return '';
  }
  for (const [k, v] of Object.entries(m)) {
    if (k.endsWith('_type') && (v === 'function_call' || v === 'function_response')) {
      return v;
    }
  }

  return '';
}

/** HITL plumbing that is never shown as a tool. */
export function isHidden(name: string, response: unknown): boolean {
  if (name === CONFIRMATION_CALL || name === CREDENTIAL_CALL) {
    return true;
  }
  const status = isObj(response) ? response.status : undefined;

  return status === 'pending' || status === 'confirmation_requested';
}

export function parseDataPart(meta: Meta, data: unknown): { call?: ToolCall, result?: ToolResult } {
  const typ = metaType(meta);

  if (!typ) {
    return {};
  }
  const d = isObj(data) ? data : {};
  const id = typeof d.id === 'string' ? d.id : '';
  const name = typeof d.name === 'string' ? d.name : '';

  if (isHidden(name, d.response)) {
    return {};
  }
  if (typ === 'function_call') {
    return {
      call: {
        id, name, args: d.args
      }
    };
  }

  return {
    result: {
      id, name, response: d.response
    }
  };
}

export function parseEvent(json: string): A2AEvent {
  let env: any;

  try {
    env = JSON.parse(json);
  } catch {
    throw new BadEventError();
  }
  if (!isObj(env)) {
    throw new BadEventError();
  }

  const ev: A2AEvent = {
    kind: '', taskId: '', contextId: '', role: '', state: '', final: false, texts: [], calls: [], results: [], confirmation: false, shape: 'unknown'
  };

  if (isObj(env.error)) {
    ev.kind = 'error';
    ev.errCode = Number(env.error.code) || 0;
    ev.errMessage = String(env.error.message ?? '');
    ev.shape = `error code=${ ev.errCode }`;

    return ev;
  }
  const res = env.result;

  if (!isObj(res)) {
    return ev;
  }

  const metaKeys = new Set<string>();
  const partKinds = new Set<string>();
  const addMeta = (m: Meta) => m && Object.keys(m).forEach((k) => metaKeys.add(k));

  ev.contextId = typeof res.contextId === 'string' ? res.contextId : '';
  addMeta(res.metadata);

  let parts: any[] = [];
  let msgMeta: Meta;

  switch (res.kind) {
  case 'status-update':
  case 'task': {
    ev.kind = res.kind;
    ev.taskId = (res.kind === 'task' ? res.id : res.taskId) || '';
    ev.final = res.kind === 'status-update' && res.final === true;
    const status = isObj(res.status) ? res.status : undefined;

    if (status) {
      ev.state = typeof status.state === 'string' ? status.state : '';
      if (isObj(status.message)) {
        ev.role = status.message.role || '';
        parts = Array.isArray(status.message.parts) ? status.message.parts : [];
        msgMeta = status.message.metadata;
      }
    }
    break;
  }
  case 'artifact-update':
    ev.kind = res.kind;
    ev.taskId = res.taskId || '';
    if (isObj(res.artifact)) {
      parts = Array.isArray(res.artifact.parts) ? res.artifact.parts : [];
      msgMeta = res.artifact.metadata;
    }
    break;
  case 'message':
    ev.kind = res.kind;
    ev.final = true;
    ev.role = res.role || '';
    parts = Array.isArray(res.parts) ? res.parts : [];
    msgMeta = res.metadata;
    break;
  default:
    return ev;
  }

  addMeta(msgMeta);
  const msgPartial = isPartial(msgMeta);

  for (const p of parts) {
    if (!isObj(p)) {
      continue;
    }
    addMeta(p.metadata);
    partKinds.add(String(p.kind));
    if (p.kind === 'text') {
      ev.texts.push({ text: String(p.text ?? ''), partial: msgPartial || isPartial(p.metadata) });
    } else if (p.kind === 'data') {
      if (metaType(p.metadata) === 'function_call' && isObj(p.data) && p.data.name === CONFIRMATION_CALL) {
        ev.confirmation = true;
      }
      const { call, result } = parseDataPart(p.metadata, p.data);

      if (call) {
        ev.calls.push(call);
      }
      if (result) {
        ev.results.push(result);
      }
    }
  }

  let shape = ev.kind;

  if (ev.state) {
    shape += ` state=${ ev.state }`;
  }
  shape += ` final=${ ev.final }`;
  if (partKinds.size) {
    shape += ` parts=${ [...partKinds].sort().join(',') }`;
  }
  if (metaKeys.size) {
    shape += ` meta=${ [...metaKeys].sort().join(',') }`;
  }
  ev.shape = shape;

  return ev;
}

/** Render a tool response as text, as the portal does: MCP {content,isError}
 *  text items, else {result}, else pretty JSON. */
export function formatResult(response: unknown): { text: string, isError: boolean } {
  if (response === undefined || response === null) {
    return { text: '', isError: false };
  }
  if (isObj(response)) {
    if (Array.isArray(response.content)) {
      const texts = response.content
        .filter((it: any) => isObj(it) && it.type === 'text')
        .map((it: any) => String(it.text ?? ''));

      return { text: texts.join('\n'), isError: response.isError === true };
    }
    if ('result' in response) {
      const r = response.result;

      return { text: typeof r === 'string' ? r : JSON.stringify(r, null, 2), isError: false };
    }
  }

  return { text: JSON.stringify(response, null, 2), isError: false };
}
