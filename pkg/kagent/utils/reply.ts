// Drive one streamed reply: fold events into a Turn, enforce the silence and
// total caps, handle Stop, and classify how it ended. Port of Send / relay /
// event / preStreamError in RANK-proxy-webapp internal/chat/chat.go.

import { EXPIRED_MSG } from './check';
import { HttpError, StreamItem, StreamOpen } from './kagent';
import { IDLE_MS, MAX_REPLY_MS } from './limits';
import { Pause } from './pause';
import { EventTooLargeError } from './sse';
import { applyEvent, Turn } from './transcript';

export type ReplyResult = 'completed' | 'input-required' | 'error' | 'failed' | 'cut-off' | 'idle-timeout' | 'timeout' | 'unexpected' | 'cancelled' | 'expired' | 'no-access' | 'not-installed' | 'not-running' | 'unreachable';

export interface ReplyOutcome {
  result: ReplyResult;
  /** last task state seen */
  state: string;
  taskId: string;
  /** the step to decide, when result is input-required */
  pause?: Pause;
  /** user-facing copy; unset for completed, input-required and cancelled */
  error?: string;
  /** kagent may still be running the turn: follow the stored transcript
   *  before allowing another message. */
  running: boolean;
  diag: { status: number; headersMs: number; firstEventMs: number; totalMs: number; events: number; longestGapMs: number };
}

export interface ReplyOptions {
  /** aborted when the user presses Stop */
  signal: AbortSignal;
  /** called after the turn changes */
  onChange: () => void;
  /** every stream item, for diagnostics */
  onItem?: (it: StreamItem) => void;
  idleMs?: number;
  maxMs?: number;
}

const NO_ACCESS_MSG = "You don't have kagent access on this cluster";
const NOT_INSTALLED_MSG = "kagent or the agent isn't installed on this cluster";
const NOT_RUNNING_MSG = 'kagent is installed but not running';
const UNREACHABLE_MSG = 'Cluster unreachable through Rancher';
const UNEXPECTED_STATUS_MSG = 'Unexpected response from the cluster. Try again, or contact your platform team.';
const CUT_OFF_MSG = 'The connection to the agent was cut before the reply finished';
const BAD_EVENT_MSG = 'Unexpected event from the agent';
const FAILED_MSG = 'The agent reported the task failed';
const CANT_SHOW_MSG = "The agent is waiting on something this page can't show. Open it in kagent's UI.";
const STOPPED_NOTICE = 'Stopped.';
const MAX_AGENT_ERR = 300;

/** d for people, e.g. "10 minutes" or "1 hour 30 minutes", rounded up to
 *  whole seconds (at least "1 second"). */
export function humanDuration(ms: number): string {
  let secs = Math.max(1, Math.ceil(ms / 1000));
  const parts: string[] = [];

  for (const [size, name] of [[3600, 'hour'], [60, 'minute'], [1, 'second']] as const) {
    const n = Math.floor(secs / size);

    if (n > 0) {
      parts.push(n === 1 ? `1 ${ name }` : `${ n } ${ name }s`);
      secs %= size;
    }
  }

  return parts.join(' ');
}

function idleMsg(ms: number): string {
  return `No response from the agent for ${ humanDuration(ms) }, so the reply was stopped`;
}

function totalMsg(ms: number): string {
  return `The reply took longer than ${ humanDuration(ms) } and was stopped`;
}

/** For promises whose outcome is handled elsewhere or no longer matters. */
function ignore(): void {
  // nothing to do
}

type StopReason = '' | 'idle' | 'total' | 'cancelled';

const STOPPED = Symbol('stopped');

export async function runReply(open: (signal: AbortSignal) => Promise<StreamOpen>, turn: Turn, opts: ReplyOptions): Promise<ReplyOutcome> {
  const idleMs = opts.idleMs ?? IDLE_MS;
  const maxMs = opts.maxMs ?? MAX_REPLY_MS;
  const start = Date.now();
  const out: ReplyOutcome = {
    result:  'completed',
    state:   '',
    taskId:  '',
    running: false,
    diag:    {
      status: 0, headersMs: 0, firstEventMs: 0, totalMs: 0, events: 0, longestGapMs: 0
    },
  };
  let httpOk = false;
  let lastPause: Pause | undefined;

  const fail = (result: ReplyResult, error: string) => {
    out.result = result;
    out.error = error;
  };

  // One controller for the request: Stop, the silence cap and the total cap
  // all abort it, which ends the fetch and any pending read.
  const ctl = new AbortController();
  let reason: StopReason = '';
  const stop = (why: StopReason) => {
    if (!reason) {
      reason = why;
      ctl.abort();
    }
  };
  const stopped = new Promise<typeof STOPPED>((resolve) => {
    ctl.signal.addEventListener('abort', () => resolve(STOPPED), { once: true });
  });
  const onUserStop = () => stop('cancelled');

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop('idle'), idleMs);
  };
  const totalTimer = setTimeout(() => stop('total'), maxMs);

  resetIdle(); // also bounds the wait for response headers
  if (opts.signal.aborted) {
    stop('cancelled');
  } else {
    opts.signal.addEventListener('abort', onUserStop, { once: true });
  }

  let items: AsyncGenerator<StreamItem> | undefined;
  let done = false;
  /** the wait ended because of a stop, not because the reply ended */
  let halted = false;

  try {
    const opening = open(ctl.signal);

    // If Stop or a timer wins the race, the aborted fetch rejects later;
    // a stream that opened anyway is closed (closing twice is harmless).
    opening.then((s) => {
      if (reason) {
        s.items.return(undefined).catch(ignore);
      }
    }, ignore);

    let opened: StreamOpen | typeof STOPPED;

    try {
      opened = reason ? STOPPED : await Promise.race([opening, stopped]);
    } catch (e) {
      if (!reason) {
        preStreamError(e, fail, out);

        return out;
      }
      opened = STOPPED;
    }

    if (opened === STOPPED) {
      halted = true;
    } else {
      items = opened.items;
      httpOk = true;
      out.diag.status = opened.status;
      out.diag.headersMs = opened.headersMs;
      resetIdle();
      let last = Date.now();

      for (;;) {
        const next = items.next();

        next.catch(ignore); // handled below, or after a stop

        let r: IteratorResult<StreamItem> | typeof STOPPED;

        try {
          r = await Promise.race([next, stopped]);
        } catch (e) {
          if (reason) {
            halted = true;
          } else {
            done = true; // a generator that threw is finished
            if (e instanceof EventTooLargeError) {
              fail('unexpected', BAD_EVENT_MSG);
            } else {
              fail('cut-off', CUT_OFF_MSG);
            }
          }
          break;
        }
        if (r === STOPPED) {
          halted = true;
          break;
        }
        if (r.done) {
          done = true;
          fail('cut-off', CUT_OFF_MSG);
          break;
        }

        const now = Date.now();

        out.diag.longestGapMs = Math.max(out.diag.longestGapMs, now - last);
        last = now;
        resetIdle();
        opts.onItem?.(r.value);

        if (!r.value.event) {
          fail('unexpected', BAD_EVENT_MSG);
          break;
        }
        out.diag.events++;
        if (out.diag.events === 1) {
          out.diag.firstEventMs = now - start;
        }
        const ended = onEvent(r.value.event);

        opts.onChange();
        if (ended) {
          break;
        }
      }
    }

    // A stop that lands after the reply ended doesn't change the outcome.
    // `as`: TypeScript doesn't see the timers and listener assign reason.
    switch (halted ? reason as StopReason : '') {
    case 'cancelled':
      out.result = 'cancelled';
      delete out.error;
      turn.items.push({ type: 'notice', text: STOPPED_NOTICE });
      opts.onChange();
      break;
    case 'idle':
      fail('idle-timeout', idleMsg(idleMs));
      break;
    case 'total':
      fail('timeout', totalMsg(maxMs));
      break;
    }

    return out;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    opts.signal.removeEventListener('abort', onUserStop);
    if (items && !done) {
      items.return(undefined).catch(ignore);
    }
    if (out.result === 'input-required') {
      out.pause = lastPause;
    }
    out.running = mayStillRun(out.result, httpOk);
    out.diag.totalMs = Date.now() - start;
  }

  /** Apply one event; reports whether the reply ended. */
  function onEvent(ev: NonNullable<StreamItem['event']>): boolean {
    if (ev.taskId) {
      out.taskId = ev.taskId;
    }
    if (ev.kind === '') {
      return false; // unknown kind: ignored
    }
    if (ev.kind === 'error') {
      fail('error', `Agent error: ${ [...(ev.errMessage || '')].slice(0, MAX_AGENT_ERR).join('') }`);

      return true;
    }
    applyEvent(turn.items, ev);
    // kagent may repeat the confirmation in a working update and the final
    // input-required one: keep the last.
    if (ev.pause) {
      lastPause = ev.pause;
    }
    if (ev.state && ev.state !== out.state) {
      out.state = ev.state;
      turn.state = ev.state;
    }

    if (ev.state === 'failed' || ev.state === 'rejected') {
      fail('failed', FAILED_MSG);

      return true;
    }
    if (ev.final && ev.state === 'input-required') {
      if (lastPause) {
        out.result = 'input-required';
      } else {
        fail('error', CANT_SHOW_MSG);
      }

      return true;
    }
    if (ev.final) {
      out.result = 'completed';

      return true;
    }

    return false;
  }
}

/** Classify a failure to open the stream. */
function preStreamError(e: unknown, fail: (r: ReplyResult, msg: string) => void, out: ReplyOutcome) {
  if (!(e instanceof HttpError)) {
    fail('unreachable', UNREACHABLE_MSG);

    return;
  }
  out.diag.status = e.status;
  switch (e.status) {
  case 401:
    fail('expired', EXPIRED_MSG);
    break;
  case 403:
    fail('no-access', NO_ACCESS_MSG);
    break;
  case 404:
    fail('not-installed', NOT_INSTALLED_MSG);
    break;
  case 503:
    fail('not-running', NOT_RUNNING_MSG);
    break;
  case 502:
    fail('unreachable', UNREACHABLE_MSG);
    break;
  default:
    fail('unexpected', UNEXPECTED_STATUS_MSG);
  }
}

/** Whether kagent may still be running the turn after this ending: the page
 *  stopped waiting, but nothing says the turn ended. Errors before the stream
 *  and agent-reported ends are final. */
function mayStillRun(result: ReplyResult, httpOk: boolean): boolean {
  switch (result) {
  case 'cut-off':
  case 'idle-timeout':
  case 'timeout':
  case 'cancelled':
    return true;
  case 'unexpected':
    return httpOk; // a bad event mid-stream, not a bad status
  }

  return false;
}
