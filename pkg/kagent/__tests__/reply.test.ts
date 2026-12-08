/* eslint-disable @typescript-eslint/no-explicit-any, no-undef */
import { A2AEvent } from '../utils/events';
import { HttpError, StreamItem, StreamOpen } from '../utils/kagent';
import { EXPIRED_MSG } from '../utils/check';
import { Pause } from '../utils/pause';
import { EventTooLargeError } from '../utils/sse';
import { ReplyOptions, runReply } from '../utils/reply';
import { Turn } from '../utils/transcript';

const ev = (over: Partial<A2AEvent>): A2AEvent => ({
  kind: 'status-update', taskId: 't1', contextId: 'c', role: 'agent', state: 'working', final: false, texts: [], calls: [], results: [], shape: '', ...over
});

const item = (event: A2AEvent): StreamItem => ({
  at: 0, raw: '{}', event
});

/** One scripted step: an item, a wait (ms) before the next step, a parse
 *  error, a thrown error, or 'hang' (waits until the request is aborted). */
type Step = StreamItem | number | 'hang' | Error;

function abortError(): Error {
  const e = new Error('The operation was aborted');

  e.name = 'AbortError';

  return e;
}

/** Waits ms (fake timers; Infinity waits forever), rejecting early with an
 *  AbortError on abort. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      return reject(abortError());
    }
    const id = ms === Infinity ? undefined : setTimeout(resolve, ms);

    signal.addEventListener('abort', () => {
      clearTimeout(id);
      reject(abortError());
    }, { once: true });
  });
}

interface Fake {
  open: (signal: AbortSignal) => Promise<StreamOpen>;
  signal?: AbortSignal;
  returned: boolean;
}

function fakeStream(steps: Step[], status = 200): Fake {
  const fake: Fake = { open: undefined as any, returned: false };

  fake.open = async(signal) => {
    fake.signal = signal;

    async function* items(): AsyncGenerator<StreamItem> {
      try {
        for (const s of steps) {
          if (typeof s === 'number') {
            await wait(s, signal);
          } else if (s === 'hang') {
            await wait(Infinity, signal);
          } else if (s instanceof Error) {
            throw s;
          } else {
            yield s;
          }
        }
      } finally {
        fake.returned = true;
      }
    }

    return {
      status, contentType: 'text/event-stream', headersMs: 7, items: items()
    };
  };

  return fake;
}

// The timers module keeps the real setImmediate while fake timers replace
// the global one.
const realSetImmediate: (cb: () => void) => void = jest.requireActual('timers').setImmediate;

/** Let every pending promise callback run. */
function flush(): Promise<void> {
  return new Promise((resolve) => realSetImmediate(resolve));
}

/** Advance fake time in steps, letting promise callbacks run in between. */
async function advance(ms: number, step = 100) {
  await flush();
  for (let t = 0; t < ms; t += step) {
    jest.advanceTimersByTime(Math.min(step, ms - t));
    await flush();
  }
}

function newTurn(): Turn {
  return {
    user: 'hi', items: [], state: ''
  };
}

function opts(over: Partial<ReplyOptions> = {}): ReplyOptions {
  return {
    signal: new AbortController().signal, onChange: jest.fn(), ...over
  };
}

const submitted = item(ev({
  role: 'user', state: 'submitted', texts: [{ text: 'hi', partial: false }]
}));
const working = item(ev({ texts: [{ text: 'Thinking', partial: true }] }));
const completed = item(ev({
  final: true, state: 'completed', texts: [{ text: 'Done', partial: false }]
}));

function pauseWith(key: string): Pause {
  const p = new Pause();

  p.items.push({
    key, confId: `conf-${ key }`, kind: 'tool', name: 'delete', args: '{}'
  });

  return p;
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  expect(jest.getTimerCount()).toBe(0); // no leaked timers
  jest.useRealTimers();
});

describe('runReply', () => {
  it('completed', async() => {
    const f = fakeStream([submitted, working, completed]);
    const turn = newTurn();
    const o = opts();
    const out = await runReply(f.open, turn, o);

    expect(out.result).toBe('completed');
    expect(out.running).toBe(false);
    expect(out.error).toBeUndefined();
    expect(out.state).toBe('completed');
    expect(out.taskId).toBe('t1');
    expect(turn.state).toBe('completed');
    expect(turn.items).toStrictEqual([{
      type: 'text', text: 'Done', partial: false
    }]);
    expect(out.diag.status).toBe(200);
    expect(out.diag.headersMs).toBe(7);
    expect(out.diag.events).toBe(3);
    expect((o.onChange as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(f.returned).toBe(true);
  });

  it('calls onItem with each stream item', async() => {
    const f = fakeStream([submitted, completed]);
    const onItem = jest.fn();

    await runReply(f.open, newTurn(), opts({ onItem }));
    expect(onItem).toHaveBeenCalledTimes(2);
    expect(onItem.mock.calls[0][0]).toBe(submitted);
    expect(onItem.mock.calls[1][0]).toBe(completed);
  });

  it('ignores unknown kinds but counts them', async() => {
    const f = fakeStream([item(ev({ kind: '', state: '' })), completed]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('completed');
    expect(out.diag.events).toBe(2);
  });

  it('a final message completes', async() => {
    const f = fakeStream([item(ev({
      kind: 'message', taskId: '', state: '', final: true, texts: [{ text: 'Hi', partial: false }]
    }))]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('completed');
    expect(out.running).toBe(false);
  });

  it('input-required with pause keeps the last one', async() => {
    const first = pauseWith('a');
    const last = pauseWith('b');
    const f = fakeStream([
      submitted,
      item(ev({ pause: first })),
      item(ev({
        final: true, state: 'input-required', pause: last
      })),
    ]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('input-required');
    expect(out.running).toBe(false);
    expect(out.error).toBeUndefined();
    expect(out.pause).toBe(last);
    expect(out.pause?.items).toHaveLength(1);
    expect(out.state).toBe('input-required');
  });

  it('input-required without pause is an error', async() => {
    const f = fakeStream([submitted, item(ev({ final: true, state: 'input-required' }))]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('error');
    expect(out.error).toBe("The agent is waiting on something this page can't show. Open it in kagent's UI.");
    expect(out.running).toBe(false);
    expect(out.pause).toBeUndefined();
  });

  it.each(['failed', 'rejected'])('%s state is failed', async(state) => {
    const f = fakeStream([submitted, item(ev({ final: true, state }))]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('failed');
    expect(out.error).toBe('The agent reported the task failed');
    expect(out.running).toBe(false);
  });

  it('JSON-RPC error event', async() => {
    const msg = 'x'.repeat(250) + 'é'.repeat(100);
    const f = fakeStream([submitted, item(ev({
      kind: 'error', taskId: '', state: '', errCode: -32603, errMessage: msg
    }))]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('error');
    expect(out.error).toBe(`Agent error: ${ msg.slice(0, 300) }`);
    expect(out.running).toBe(false);
  });

  it('cut-off marks running', async() => {
    const f = fakeStream([submitted, working]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('cut-off');
    expect(out.error).toBe('The connection to the agent was cut before the reply finished');
    expect(out.running).toBe(true);
    expect(out.state).toBe('working');
  });

  it('a broken connection mid-stream is cut-off', async() => {
    const f = fakeStream([submitted, new TypeError('network error')]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('cut-off');
    expect(out.running).toBe(true);
  });

  it('idle-timeout aborts the request', async() => {
    const f = fakeStream([submitted, 'hang']);
    const p = runReply(f.open, newTurn(), opts({ idleMs: 1000 }));

    await advance(999);
    expect(f.signal?.aborted).toBe(false);
    await advance(1);
    const out = await p;

    expect(out.result).toBe('idle-timeout');
    expect(out.error).toBe('No response from the agent for 1 second, so the reply was stopped');
    expect(out.running).toBe(true);
    expect(f.signal?.aborted).toBe(true);
  });

  it('the idle timer resets on each event', async() => {
    const f = fakeStream([submitted, 800, working, 800, working, 800, completed]);
    const p = runReply(f.open, newTurn(), opts({ idleMs: 1000 }));

    await advance(2400);
    const out = await p;

    expect(out.result).toBe('completed');
  });

  it('idle-timeout before the response headers', async() => {
    let signal: AbortSignal | undefined;
    const open = (s: AbortSignal) => {
      signal = s;

      return wait(Infinity, s).then(() => {
        throw new Error('unreachable');
      });
    };
    const p = runReply(open, newTurn(), opts({ idleMs: 1000 }));

    await advance(1000);
    const out = await p;

    expect(out.result).toBe('idle-timeout');
    expect(out.running).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it('default copy uses 10 and 30 minutes', async() => {
    const f = fakeStream(['hang']);
    const p = runReply(f.open, newTurn(), opts());

    await advance(10 * 60_000, 60_000);
    expect((await p).error).toBe('No response from the agent for 10 minutes, so the reply was stopped');

    const steps: Step[] = [];

    for (let i = 0; i < 40; i++) {
      steps.push(60_000, working);
    }
    const g = fakeStream(steps);
    const q = runReply(g.open, newTurn(), opts());

    await advance(30 * 60_000, 60_000);
    expect((await q).error).toBe('The reply took longer than 30 minutes and was stopped');
  });

  it('timeout', async() => {
    const steps: Step[] = [submitted];

    for (let i = 0; i < 20; i++) {
      steps.push(1000, working);
    }
    const f = fakeStream(steps);
    const p = runReply(f.open, newTurn(), opts({ idleMs: 5000, maxMs: 3500 }));

    await advance(3500);
    const out = await p;

    expect(out.result).toBe('timeout');
    expect(out.error).toBe('The reply took longer than 4 seconds and was stopped');
    expect(out.running).toBe(true);
    expect(out.diag.events).toBe(4);
    expect(f.signal?.aborted).toBe(true);
  });

  it('bad event after HTTP 200 is unexpected and running', async() => {
    const f = fakeStream([submitted, {
      at: 5, raw: '{not json', parseError: 'event is not valid JSON-RPC'
    }, completed]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('unexpected');
    expect(out.error).toBe('Unexpected event from the agent');
    expect(out.running).toBe(true);
    expect(f.returned).toBe(true);
  });

  it('an oversized event is unexpected and running', async() => {
    const f = fakeStream([submitted, new EventTooLargeError()]);
    const out = await runReply(f.open, newTurn(), opts());

    expect(out.result).toBe('unexpected');
    expect(out.running).toBe(true);
  });

  it('user stop is cancelled and running', async() => {
    const stop = new AbortController();
    const f = fakeStream([submitted, working, 'hang']);
    const turn = newTurn();
    const o = opts({ signal: stop.signal });
    const p = runReply(f.open, turn, o);

    await advance(500);
    stop.abort();
    const out = await p;

    expect(out.result).toBe('cancelled');
    expect(out.running).toBe(true);
    expect(out.error).toBeUndefined();
    expect(f.signal?.aborted).toBe(true);
    expect(turn.items[turn.items.length - 1]).toStrictEqual({ type: 'notice', text: 'Stopped.' });
    expect((o.onChange as jest.Mock)).toHaveBeenCalled();
  });

  it('a stop after the final event keeps the outcome', async() => {
    const stop = new AbortController();
    const f = fakeStream([submitted, completed]);
    const turn = newTurn();
    const onChange = () => {
      if (turn.state === 'completed') {
        stop.abort();
      }
    };
    const out = await runReply(f.open, turn, opts({ signal: stop.signal, onChange }));

    expect(stop.signal.aborted).toBe(true);

    expect(out.result).toBe('completed');
    expect(out.running).toBe(false);
    expect(turn.items.some((i) => i.type === 'notice')).toBe(false);
  });

  it('stop before the response is cancelled', async() => {
    const stop = new AbortController();
    const open = (s: AbortSignal) => wait(Infinity, s).then(() => {
      throw new Error('unreachable');
    });
    const turn = newTurn();
    const p = runReply(open, turn, opts({ signal: stop.signal }));

    await advance(100);
    stop.abort();
    const out = await p;

    expect(out.result).toBe('cancelled');
    expect(out.running).toBe(true);
    expect(turn.items).toStrictEqual([{ type: 'notice', text: 'Stopped.' }]);
  });

  it('an already-aborted signal is cancelled', async() => {
    const stop = new AbortController();

    stop.abort();
    const f = fakeStream([completed]);
    const out = await runReply(f.open, newTurn(), opts({ signal: stop.signal }));

    expect(out.result).toBe('cancelled');
    expect(out.running).toBe(true);
  });

  it.each([
    [401, 'expired', EXPIRED_MSG],
    [403, 'no-access', "You don't have kagent access on this cluster"],
    [404, 'not-installed', "kagent or the agent isn't installed on this cluster"],
    [502, 'unreachable', 'Cluster unreachable through Rancher'],
    [503, 'not-running', 'kagent is installed but not running'],
    [500, 'unexpected', 'Unexpected response from the cluster. Try again, or contact your platform team.'],
  ])('pre-stream %i maps to copy', async(status, result, error) => {
    const open = () => Promise.reject(new HttpError(status, 'body', '/url'));
    const out = await runReply(open, newTurn(), opts());

    expect(out.result).toBe(result);
    expect(out.error).toBe(error);
    expect(out.running).toBe(false);
    expect(out.diag.status).toBe(status);
  });

  it('a network error before the response is unreachable', async() => {
    const open = () => Promise.reject(new TypeError('Failed to fetch'));
    const out = await runReply(open, newTurn(), opts());

    expect(out.result).toBe('unreachable');
    expect(out.error).toBe('Cluster unreachable through Rancher');
    expect(out.running).toBe(false);
  });

  it('counts events and the longest gap', async() => {
    const f = fakeStream([1000, submitted, 3000, working, 500, completed]);
    const o = opts();
    const p = runReply(f.open, newTurn(), o);

    await advance(4500);
    const out = await p;

    expect(out.result).toBe('completed');
    expect(out.diag.events).toBe(3);
    expect(out.diag.longestGapMs).toBe(3000);
    expect(out.diag.firstEventMs).toBe(1000);
    expect(out.diag.totalMs).toBe(4500);
    expect((o.onChange as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
