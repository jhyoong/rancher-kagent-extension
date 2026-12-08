// Past kagent conversations of an agent, read through Rancher as the user.
// kagent gets no user_id, so everyone with access to the agent sees the same
// history. Port of internal/history/history.go in RANK-proxy-webapp.

import { HttpError, KagentTarget, getEnvelope, seg } from './kagent';
import { Pause, validUuid } from './pause';
import { MAX_CONVERSATIONS, MAX_REPLY_MS } from './limits';
import { Transcript, normalise, parseRfc3339, pausedStep } from './normalise';

/** One kagent session. updated (ms epoch) is null if kagent's timestamp could
 *  not be parsed. */
export interface Conversation {
  id: string;
  title: string;
  updated: number | null;
}

export type HistoryErrorCode = 'expired' | 'forbidden' | 'not-found' | 'not-paused' | 'failed';

export class HistoryError extends Error {
  constructor(public code: HistoryErrorCode, message = `history: ${ code }`) {
    super(message);
    this.name = 'HistoryError';
  }
}

const DEFAULT_TITLE = 'Conversation';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Maps a failed call: 401 expired, 403 forbidden, 404 not-found when
 *  notFound, anything else failed. */
function mapErr(e: unknown, notFound: boolean): HistoryError {
  if (e instanceof HistoryError) {
    return e;
  }
  if (e instanceof HttpError && e.status === 401) {
    return new HistoryError('expired');
  }
  if (e instanceof HttpError && e.status === 403) {
    return new HistoryError('forbidden');
  }
  if (e instanceof HttpError && e.status === 404 && notFound) {
    return new HistoryError('not-found');
  }

  return new HistoryError('failed', `history: ${ e instanceof Error ? e.message : String(e) }`);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

/**
 * Up to 50 conversations of t's agent, in kagent's order (newest first).
 * Sessions whose id isn't a lowercase UUID are skipped: this page can't open
 * them. kagent answers 404 for an agent its database doesn't have, and also
 * when its database is unreachable, so a 404 gives an empty list with
 * notListed set rather than an error.
 */
export async function listConversations(t: KagentTarget, csrf: string): Promise<{ list: Conversation[]; notListed: boolean }> {
  let data: unknown;

  try {
    data = await getEnvelope(t, `/api/sessions/agent/${ seg(t.agentNamespace) }/${ seg(t.agentName) }`, csrf);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) {
      return { list: [], notListed: true };
    }
    throw mapErr(e, false);
  }
  if (data === null || data === undefined) {
    data = [];
  }
  if (!Array.isArray(data)) {
    throw new HistoryError('failed', 'history: sessions is not a list');
  }

  const list: Conversation[] = [];

  for (const raw of data) {
    const r = obj(raw);
    const id = str(r.id);

    if (!validUuid(id)) {
      continue;
    }
    if (list.length === MAX_CONVERSATIONS) {
      break;
    }
    const time = parseRfc3339(str(r.updated_at));
    let title = str(r.name);

    if (title === '') {
      title = time ? `${ DEFAULT_TITLE } · ${ time.day } ${ MONTHS[time.month - 1] } ${ time.year }` : DEFAULT_TITLE;
    }
    list.push({
      id, title, updated: time ? time.ms : null
    });
  }

  return { list, notListed: false };
}

/** The tasks of conversation id, which must be one listConversations returns
 *  for t's agent: a conversation is only read through the agent it belongs to. */
async function fetchTasks(t: KagentTarget, csrf: string, id: string): Promise<unknown> {
  const { list } = await listConversations(t, csrf);

  if (id === '' || !list.some((c) => c.id === id)) {
    throw new HistoryError('not-found');
  }
  try {
    return await getEnvelope(t, `/api/sessions/${ seg(id) }/tasks`, csrf);
  } catch (e) {
    throw mapErr(e, true);
  }
}

/** Conversation id as a transcript; now (ms epoch) tells a running turn from
 *  an abandoned one. */
export async function getTranscript(t: KagentTarget, csrf: string, id: string, now: number = Date.now()): Promise<Transcript> {
  const data = await fetchTasks(t, csrf, id);

  try {
    return normalise(data, now, MAX_REPLY_MS);
  } catch (e) {
    throw mapErr(e, false);
  }
}

/**
 * Re-reads from kagent what taskId is waiting on. taskId must be the
 * conversation's last task and be input-required with something to decide,
 * else not-paused.
 */
export async function getPaused(t: KagentTarget, csrf: string, contextId: string, taskId: string): Promise<Pause> {
  const data = await fetchTasks(t, csrf, contextId);

  if (data !== null && data !== undefined && !Array.isArray(data)) {
    throw new HistoryError('failed', 'history: tasks is not a list');
  }
  const tasks = (data || []) as unknown[];

  if (tasks.length === 0) {
    throw new HistoryError('not-paused');
  }
  const last = obj(tasks[tasks.length - 1]);

  if (str(last.id) !== taskId || str(obj(last.status).state) !== 'input-required') {
    throw new HistoryError('not-paused');
  }
  const p = pausedStep(last);

  if (!p) {
    throw new HistoryError('not-paused');
  }

  return p;
}

// ---------- Sidebar groups ----------

export type DayLabel = 'Today' | 'Yesterday' | 'Earlier';

/** Local midnight of the day daysBack days before now's day. */
function startOfDay(now: number, daysBack: number): number {
  const d = new Date(now);

  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack).getTime();
}

/**
 * list split by local calendar day relative to now, keeping its order.
 * Undated conversations go to Earlier, and anything after now (clock skew)
 * to Today. Empty groups are left out.
 */
export function groupByDay(list: Conversation[], now: number): { label: DayLabel; items: Conversation[] }[] {
  const today = startOfDay(now, 0);
  const yesterday = startOfDay(now, 1);
  const groups: { label: DayLabel; items: Conversation[] }[] = [
    { label: 'Today', items: [] },
    { label: 'Yesterday', items: [] },
    { label: 'Earlier', items: [] },
  ];

  for (const c of list) {
    const u = c.updated;
    const g = u === null ? 2 : u >= today ? 0 : u >= yesterday ? 1 : 2;

    groups[g].items.push(c);
  }

  return groups.filter((g) => g.items.length > 0);
}

// ---------- Following a running turn ----------

/** How often a running conversation is re-read. */
export const FOLLOW_INTERVAL_MS = 3000;

function abortError(): Error {
  const e = new Error('follow aborted');

  e.name = 'AbortError';

  return e;
}

/** Resolves after ms, or rejects with an AbortError as soon as signal
 *  aborts; the timer never outlives either. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());

      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Re-reads a conversation with load every intervalMs (waiting first) and
 * passes each read to onUpdate, until its last turn stops running or maxMs
 * has passed; resolves to the last read (still running at the cap).
 * Rejects with an AbortError when signal aborts, and with load's error if a
 * read fails: the caller decides what a failed read means.
 */
export async function followTranscript(
  load: () => Promise<Transcript>,
  opts: { intervalMs: number; maxMs: number; signal: AbortSignal; onUpdate: (t: Transcript) => void }
): Promise<Transcript> {
  const {
    intervalMs, maxMs, signal, onUpdate
  } = opts;
  const start = Date.now();

  for (;;) {
    await sleep(intervalMs, signal);
    const t = await load();

    if (signal.aborted) {
      throw abortError();
    }
    onUpdate(t);
    if (!t.running || Date.now() - start >= maxMs) {
      return t;
    }
  }
}

/** Failed reads in a row before a follow gives up (the portal's POLL_TRIES). */
export const FOLLOW_TRIES = 3;

/**
 * load, retried: a read that fails for a reason other than not-found,
 * expired or forbidden (a 502/503 from a flaky ingress, a dropped
 * connection) is tried again after intervalMs, up to tries reads per call;
 * then the last error is thrown. Rejects with an AbortError if signal aborts
 * while waiting.
 */
export function retryFailed(
  load: () => Promise<Transcript>,
  opts: { tries: number; intervalMs: number; signal: AbortSignal }
): () => Promise<Transcript> {
  const { tries, intervalMs, signal } = opts;

  return async() => {
    for (let n = 1; ; n++) {
      try {
        return await load();
      } catch (e) {
        const code = e instanceof HistoryError ? e.code : 'failed';

        if (code !== 'failed' || n >= tries) {
          throw e;
        }
      }
      await sleep(intervalMs, signal);
    }
  };
}
