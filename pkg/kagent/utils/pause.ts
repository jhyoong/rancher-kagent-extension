// A paused step is an input-required status whose message carries one or more
// long-running adk_request_confirmation calls: tool approvals and ask_user
// questions, directly or relayed from a subagent via hitl_parts.
// Port of internal/a2a/pause.go in RANK-proxy-webapp.

import { formatArgsFull } from './tools';
import { MAX_PAUSE_ITEMS } from './limits';

export const CONFIRMATION_CALL = 'adk_request_confirmation';
export const CREDENTIAL_CALL = 'adk_request_credential';
export const ASK_USER_TOOL = 'ask_user';

/** Joins names in kagent's agent-tool names (ui/src/lib/utils.ts). */
const SUBAGENT_SEP = '__NS__';
const MAX_TASK_ID_LEN = 128;

export interface Question {
  question: string;
  choices?: string[];
  multiple?: boolean;
}

export type ItemKind = 'tool' | 'questions';

export interface PauseItem {
  /** decision key */
  key: string;
  /** adk_request_confirmation call id (outer) */
  confId: string;
  kind: ItemKind;
  name?: string;
  /** indented JSON, NOT truncated */
  args?: string;
  questions?: Question[];
  subagent?: string;
}

export type Unsupported = '' | 'empty-id' | 'subagent-without-parts' | 'nested-subagent' | 'multiple-questions' | 'credential' | 'malformed' | 'duplicate-key' | 'invalid-key' | 'too-many-items';

type Meta = Record<string, unknown> | null | undefined;

/** adk_<key>, then kagent_<key>, as kagent's UI does. */
function metaValue(m: Meta, key: string): unknown {
  if (!m) {
    return undefined;
  }
  if (`adk_${ key }` in m) {
    return m[`adk_${ key }`];
  }

  return m[`kagent_${ key }`];
}

function isFunctionCall(m: Meta): boolean {
  if (!m) {
    return false;
  }

  return Object.entries(m).some(([k, v]) => k.endsWith('_type') && v === 'function_call');
}

// Go's json.Unmarshal into a struct fails when a field has the wrong JSON type
// (null is always accepted and leaves the zero value). The data here is
// already parsed, so these helpers throw in the same cases: a non-object where
// an object is expected, a non-string where a string is expected, a non-array
// where an array is expected.
class Malformed extends Error {}

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj {
  if (v === null || v === undefined) {
    return {};
  }
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new Malformed();
  }

  return v as Obj;
}

function str(v: unknown): string {
  if (v === null || v === undefined) {
    return '';
  }
  if (typeof v !== 'string') {
    throw new Malformed();
  }

  return v;
}

function arr(v: unknown): unknown[] {
  if (v === null || v === undefined) {
    return [];
  }
  if (!Array.isArray(v)) {
    throw new Malformed();
  }

  return v;
}

interface PauseCall { id: string; name: string; args: unknown }

function readCall(v: unknown): PauseCall {
  const o = obj(v);

  return {
    id: str(o.id), name: str(o.name), args: o.args
  };
}

/** ask_user args; lenient like Go, which ignores the unmarshal error. */
function readQuestions(args: unknown): Question[] {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Array.isArray((args as Obj).questions)) {
    return [];
  }

  return ((args as Obj).questions as unknown[]).map((q) => {
    const o = q && typeof q === 'object' && !Array.isArray(q) ? q as Obj : {};
    const out: Question = { question: typeof o.question === 'string' ? o.question : '' };

    if (Array.isArray(o.choices) && o.choices.every((c) => typeof c === 'string')) {
      out.choices = o.choices as string[];
    }
    if (o.multiple === true) {
      out.multiple = true;
    }

    return out;
  });
}

function newPauseItem(confId: string, c: PauseCall, subagent: string): PauseItem {
  const it: PauseItem = {
    key: c.id, confId, kind: 'tool', name: c.name, subagent
  };

  if (c.name === ASK_USER_TOOL) {
    it.kind = 'questions';
    it.questions = readQuestions(c.args);
  } else {
    it.args = formatArgsFull(c.args);
  }

  return it;
}

/** Everything a paused step is waiting on. `unsupported`, when set, says why
 *  the portal can't answer it. */
export class Pause {
  items: PauseItem[] = [];
  unsupported: Unsupported = '';

  private credential = false;
  private malformed = false;
  private noParts = false;
  private nested = false;

  /** Adds a data part. Returns false if the part is not a long-running
   *  confirmation or credential request; a repeated confirmation is ignored
   *  but still returns true. */
  addPart(meta: Meta, data: unknown): boolean {
    if (!isFunctionCall(meta) || metaValue(meta, 'is_long_running') !== true) {
      return false;
    }

    let id: string;
    let name: string;
    let orig: PauseCall;
    let taskId: string;
    let subagent: string;
    let parts: PauseCall[];

    try {
      // An absent data part is Go's nil RawMessage, which fails to unmarshal;
      // only an explicit null is a valid zero value at the top level.
      if (data === undefined) {
        throw new Malformed();
      }
      const d = obj(data);
      const args = obj(d.args);
      const payload = obj(obj(args.toolConfirmation).payload);

      id = str(d.id);
      name = str(d.name);
      orig = readCall(args.originalFunctionCall);
      taskId = str(payload.task_id);
      subagent = str(payload.subagent_name);
      parts = arr(payload.hitl_parts).map((p) => readCall(obj(p).originalFunctionCall));
    } catch (e) {
      if (!(e instanceof Malformed)) {
        throw e;
      }
      // Long-running call we can't read: it may be waiting on a decision.
      this.malformed = true;
      this.unsupported = this.computeUnsupported();

      return true;
    }

    switch (name) {
    case CREDENTIAL_CALL:
      this.credential = true;
      break;
    case CONFIRMATION_CALL:
      if (id !== '' && this.items.some((it) => it.confId === id)) {
        return true;
      }
      if (parts.length > 0) {
        for (const part of parts) {
          if (part.name.includes(SUBAGENT_SEP)) {
            this.nested = true;
          }
          this.items.push(newPauseItem(id, part, subagent));
        }
      } else if (taskId !== '') {
        this.noParts = true;
      } else {
        this.items.push(newPauseItem(id, orig, ''));
      }
      break;
    default:
      return false;
    }
    this.unsupported = this.computeUnsupported();

    return true;
  }

  /** A part of the status message couldn't be read (Go's typed decode
   *  fails the whole read): it may hide a call waiting on a decision. */
  markMalformed() {
    this.malformed = true;
    this.unsupported = this.computeUnsupported();
  }

  /** The first matching reason, in precedence order. */
  private computeUnsupported(): Unsupported {
    if (this.credential) {
      return 'credential';
    }
    if (this.malformed) {
      return 'malformed';
    }
    let questions = 0;
    let empty = false;
    let dup = false;
    let invalid = false;
    const seen = new Set<string>();

    for (const it of this.items) {
      if (it.key === '' || it.confId === '') {
        empty = true;
      }
      // A __proto__ key can't be set on a plain object: it would drop out
      // of the decision, and kagent approves any key a decision leaves out.
      if (!validTaskId(it.key) || it.key === '__proto__') {
        invalid = true;
      }
      if (seen.has(it.key)) {
        dup = true;
      }
      seen.add(it.key);
      if (it.kind === 'questions') {
        questions++;
      }
    }
    if (empty) {
      return 'empty-id';
    }
    if (dup) {
      return 'duplicate-key';
    }
    if (invalid) {
      return 'invalid-key';
    }
    if (this.items.length > MAX_PAUSE_ITEMS) {
      return 'too-many-items';
    }
    if (this.noParts) {
      return 'subagent-without-parts';
    }
    if (this.nested) {
      return 'nested-subagent';
    }
    if (questions > 1) {
      return 'multiple-questions';
    }

    return '';
  }

  /** Nothing was recognised: no items and nothing unsupported. */
  empty(): boolean {
    return this.items.length === 0 && this.unsupported === '';
  }

  keys(): string[] {
    return this.items.map((it) => it.key);
  }

  item(key: string): PauseItem | undefined {
    return this.items.find((it) => it.key === key);
  }
}

/** 1-128 ASCII letters, digits, '-', '_', '.' or ':'. */
export function validTaskId(s: string): boolean {
  return s.length > 0 && s.length <= MAX_TASK_ID_LEN && /^[A-Za-z0-9\-_.:]+$/.test(s);
}

/** 8-4-4-4-12 lowercase hex. */
export function validUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
}
