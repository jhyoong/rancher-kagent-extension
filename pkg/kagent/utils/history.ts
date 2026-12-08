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
