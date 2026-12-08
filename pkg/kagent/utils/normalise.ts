// Turn kagent's stored tasks of a conversation into a transcript, one turn per
// task. Port of internal/history/normalise.go in RANK-proxy-webapp.

import { Pause, PauseItem } from './pause';
import { Decision, outcome, parseDecision } from './decide';
import { parseDataPart, ToolResult } from './events';
import { argsSummary, formatArgs, formatResult } from './tools';
import { ToolItem, Turn } from './transcript';

export const NOTICE_UNFINISHED = "This reply didn't finish.";
export const NOTICE_UNANSWERED = "This request wasn't answered.";
export const NOTICE_CANT_SHOW = "The agent is waiting on something this page can't show. Open it in kagent's UI.";

/** What the conversation's last task is paused on (tool approvals and
 *  questions). The page decides it by resuming taskId. */
export interface Pending {
  taskId: string;
  pause: Pause;
}

/** A whole conversation. running is true while the last turn may still be in
 *  progress; pending is set while it waits for an answer. */
export interface Transcript {
  turns: Turn[];
  running: boolean;
  pending?: Pending;
}

type Obj = Record<string, unknown>;

interface Part {
  kind: string;
  text: string;
  data: unknown;
  metadata: Obj | null;
  /** not a part Go's typed decode reads: not an object, a non-string kind,
   *  or metadata that isn't an object */
  malformed: boolean;
}

interface Message {
  role: string;
  messageId: string;
  parts: Part[];
}

interface Task {
  id: string;
  state: string;
  timestamp: string;
  message: Message | null;
  history: Message[];
  artifacts: Part[][];
}

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

const absent = (v: unknown) => v === null || v === undefined;

function readPart(v: unknown): Part {
  const p = isObj(v) ? v : {};
  const malformed = !isObj(v) ||
    (!absent(p.kind) && typeof p.kind !== 'string') ||
    (!absent(p.metadata) && !isObj(p.metadata));

  return {
    kind: str(p.kind), text: str(p.text), data: p.data, metadata: isObj(p.metadata) ? p.metadata : null, malformed
  };
}

function readMessage(v: unknown): Message {
  const m = isObj(v) ? v : {};

  return {
    role: str(m.role), messageId: str(m.messageId), parts: list(m.parts).map(readPart)
  };
}

function readTask(v: unknown): Task {
  const t = isObj(v) ? v : {};
  const status = isObj(t.status) ? t.status : {};

  return {
    id:        str(t.id),
    state:     str(status.state),
    timestamp: str(status.timestamp),
    message:   isObj(status.message) ? readMessage(status.message) : null,
    history:   list(t.history).map(readMessage),
    artifacts: list(t.artifacts).map((a) => list(isObj(a) ? a.parts : undefined).map(readPart)),
  };
}

export interface ParsedTime {
  /** ms epoch */
  ms: number;
  /** the date as written, in the timestamp's own offset (as Go formats it) */
  year: number;
  month: number;
  day: number;
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Parses an RFC 3339 timestamp strictly, like Go's time.Parse(RFC3339Nano),
 *  or returns null. */
export function parseRfc3339(s: string): ParsedTime | null {
  const m = RFC3339.exec(s);

  if (!m) {
    return null;
  }
  const [year, month, day, hour, min, sec] = m.slice(1, 7).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || min > 59 || sec > 59) {
    return null;
  }
  let offset = 0;

  if (m[8] !== 'Z') {
    const oh = Number(m[10]);
    const om = Number(m[11]);

    if (oh > 23 || om > 59) {
      return null;
    }
    offset = (m[9] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
  }
  const frac = m[7] ? Number(`${ m[7] }00`.slice(0, 3)) : 0;
  // Date.UTC maps years 0-99 to 1900+; setUTCFullYear doesn't.
  const d = new Date(Date.UTC(2000, month - 1, day, hour, min, sec, frac));

  d.setUTCFullYear(year);

  return {
    ms: d.getTime() - offset, year, month, day
  };
}

function isThought(meta: Obj | null): boolean {
  return !!meta && Object.entries(meta).some(([k, v]) => k.endsWith('_thought') && v === true);
}

function unfinished(state: string): boolean {
  return state === 'submitted' || state === 'working';
}

function recent(ts: string, now: number, maxMs: number): boolean {
  const t = parseRfc3339(ts);

  return t !== null && now - t.ms < maxMs;
}

/**
 * Turns kagent's tasks array (the unwrapped data of api/sessions/{id}/tasks)
 * into a transcript, one turn per task. null is no tasks; anything else that
 * isn't an array throws.
 */
export function normalise(tasks: unknown, now: number, maxMs: number): Transcript {
  if (tasks === null || tasks === undefined) {
    tasks = [];
  }
  if (!Array.isArray(tasks)) {
    throw new TypeError('history: tasks is not an array');
  }
  const tr: Transcript = { turns: [], running: false };

  tasks.forEach((raw, i) => {
    const t = readTask(raw);
    const tu = normaliseTask(t);
    const last = i === tasks.length - 1;

    if (unfinished(t.state) && last && recent(t.timestamp, now, maxMs)) {
      tr.running = true;
    } else if (unfinished(t.state)) {
      tu.items.push({ type: 'notice', text: NOTICE_UNFINISHED });
    } else if (t.state === 'input-required') {
      const p = step(t);

      if (last && p) {
        tr.pending = { taskId: t.id, pause: p };
      } else if (last) {
        tu.items.push({ type: 'notice', text: NOTICE_CANT_SHOW });
      } else {
        tu.items.push({ type: 'notice', text: NOTICE_UNANSWERED });
      }
    }
    tr.turns.push(tu);
  });

  return tr;
}

/** What an input-required task's status message waits on, or null if it
 *  holds no confirmation parts. */
export function pausedStep(task: unknown): Pause | null {
  return step(readTask(task));
}

function step(t: Task): Pause | null {
  if (!t.message) {
    return null;
  }
  const p = new Pause();

  for (const pt of t.message.parts) {
    // Skipping a part we can't read could leave a waiting key out of the
    // decision, which kagent would approve: fail closed instead.
    if (pt.malformed) {
      p.markMalformed();
    } else if (pt.kind === 'data') {
      p.addPart(pt.metadata, pt.data);
    }
  }

  return p.empty() ? null : p;
}

/** The first user decision after history[i], as kagent's UI pairs them, or
 *  null if there is none yet. */
function decisionAfter(history: Message[], i: number): Decision | null {
  for (const m of history.slice(i + 1)) {
    if (m.role !== 'user') {
      continue;
    }
    for (const p of m.parts) {
      if (p.kind === 'data') {
        const d = parseDecision(p.data);

        if (d) {
          return d;
        }
      }
    }
  }

  return null;
}

function normaliseTask(t: Task): Turn {
  const tu: Turn = {
    user: '', items: [], state: t.state
  };
  const seen = new Set<string>();
  const asked = new Set<string>();
  let hasText = false;

  t.history.forEach((m, i) => {
    if (m.messageId !== '') {
      if (seen.has(m.messageId)) {
        return;
      }
      seen.add(m.messageId);
    }
    if (m.role === 'user') {
      for (const p of m.parts) {
        if (tu.user === '' && p.kind === 'text') {
          tu.user = p.text;
        }
      }

      return;
    }
    for (const p of m.parts) {
      if (isThought(p.metadata)) {
        continue;
      }
      if (p.kind === 'text') {
        if (p.text !== '') {
          tu.items.push({
            type: 'text', text: p.text, partial: false
          });
          hasText = true;
        }
      } else if (p.kind === 'data') {
        // An undecided step is shown from the status message (see normalise).
        const cp = new Pause();

        if (cp.addPart(p.metadata, p.data) && cp.items.length > 0 && !asked.has(cp.items[0].confId)) {
          const d = decisionAfter(t.history, i);

          if (d) {
            asked.add(cp.items[0].confId);
            for (const pi of cp.items) {
              addDecided(tu, pi, d);
            }
          }
        }
        const { call, result } = parseDataPart(p.metadata, p.data);

        if (call) {
          tu.items.push({
            type: 'tool', id: call.id, name: call.name, args: formatArgs(call.args), summary: argsSummary(call.args)
          });
        }
        if (result) {
          addResult(tu, result);
        }
      }
    }
  });

  if (!hasText) {
    const text = t.artifacts.flat().filter((p) => p.kind === 'text').map((p) => p.text).join('');

    if (text) {
      tu.items.push({
        type: 'text', text, partial: false
      });
    }
  }

  return tu;
}

/** Appends the item for one decided pause entry. */
function addDecided(tu: Turn, pi: PauseItem, d: Decision) {
  const { approved, reason } = outcome(d, pi.key);

  if (pi.kind === 'questions') {
    tu.items.push({
      type:      'ask',
      questions: pi.questions || [],
      subagent:  pi.subagent || '',
      skipped:   !approved,
      ...(approved && d.answers ? { answers: d.answers } : {}),
    });

    return;
  }
  tu.items.push({
    type: 'approval', name: pi.name || '', args: pi.args || '', subagent: pi.subagent || '', approved, reason
  });
}

/** Fills the tool item with the result's id, or appends a tool item when
 *  there is no matching call. */
function addResult(tu: Turn, res: ToolResult) {
  const { text, isError } = formatResult(res.response);

  for (let i = tu.items.length - 1; i >= 0; i--) {
    const it = tu.items[i];

    if (it.type === 'tool' && it.id === res.id && res.id !== '') {
      (it as ToolItem).result = text;
      (it as ToolItem).isError = isError;

      return;
    }
  }
  tu.items.push({
    type: 'tool', id: res.id, name: res.name, args: '', summary: '', result: text, isError
  });
}
