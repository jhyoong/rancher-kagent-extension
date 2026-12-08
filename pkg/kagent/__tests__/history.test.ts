/* eslint-disable @typescript-eslint/no-explicit-any, no-undef, camelcase */
import {
  Conversation, FOLLOW_TRIES, followTranscript, getPaused, getTranscript, groupByDay, HistoryError, HistoryErrorCode, listConversations, retryFailed
} from '../utils/history';
import { Transcript } from '../utils/normalise';
import { KagentTarget } from '../utils/kagent';
import { MockResponse, mockFetch } from './fetchMock';

// Port of internal/history/history_test.go in RANK-proxy-webapp.

const t: KagentTarget = {
  clusterId: 'c-1', namespace: 'kagent', service: 'http:kagent-controller:8083', agentNamespace: 'kagent', agentName: 'k8s-agent'
};
const proxy = '/k8s/clusters/c-1/api/v1/namespaces/kagent/services/http:kagent-controller:8083/proxy';

/** A valid lowercase UUID numbered n. */
const uid = (n: number) => `00000000-0000-4000-8000-${ String(n).padStart(12, '0') }`;
const s1 = uid(1);

interface Session { id: string; name?: string; updated_at?: string }

const listOf = (ss: Session[]): MockResponse => ({ body: { error: false, data: ss } });
const ok = (data: unknown): MockResponse => ({ body: { error: false, data } });

const oneTask = [{
  id:        't1',
  contextId: 's1',
  kind:      'task',
  status:    { state: 'completed', timestamp: '2026-11-20T11:34:22Z' },
  history:   [
    {
      role: 'user', messageId: 'u', parts: [{ kind: 'text', text: 'hello' }]
    },
    {
      role: 'agent', messageId: 'a', parts: [{ kind: 'text', text: 'hi back' }]
    }
  ]
}];

const approvalPart = {
  kind:     'data',
  metadata: { kagent_type: 'function_call', kagent_is_long_running: true },
  data:     {
    name: 'adk_request_confirmation',
    id:   'conf-del',
    args: {
      originalFunctionCall: {
        name: 'delete_pod', id: 'call_del', args: { name: 'web-1', namespace: 'prod' }
      },
      toolConfirmation: { confirmed: false, payload: null }
    }
  }
};

function pausedTasks() {
  return [
    {
      id: 't0', status: { state: 'completed', timestamp: '2026-11-20T11:00:00Z' }, history: []
    },
    {
      id:      't1',
      status:  {
        state: 'input-required', timestamp: '2026-11-20T11:34:22Z', message: { role: 'agent', parts: [approvalPart] }
      },
      history: []
    }
  ];
}

async function code(p: Promise<unknown>): Promise<HistoryErrorCode | string> {
  try {
    await p;
  } catch (e) {
    return e instanceof HistoryError ? e.code : `other: ${ e }`;
  }

  return 'no error';
}

describe('listConversations', () => {
  it('titles, newest first as kagent lists them, capped at 50', async() => {
    const base = Date.UTC(2026, 10, 1, 9, 0, 0);
    const ss: Session[] = [];

    for (let i = 54; i >= 0; i--) {
      ss.push({
        id: uid(i), name: `chat ${ i }`, updated_at: new Date(base + i * 3600_000).toISOString()
      });
    }
    ss[0].name = ''; // newest: date title
    const { calls } = mockFetch([listOf(ss)]);
    const { list, notListed } = await listConversations(t, 'tok');

    expect(calls[0].url).toBe(`${ proxy }/api/sessions/agent/kagent/k8s-agent`);
    expect((calls[0].init.headers as any)['x-api-csrf']).toBe('tok');
    expect(calls[0].url).not.toContain('user_id');
    expect(notListed).toBe(false);
    expect(list).toHaveLength(50);
    expect(list[0]).toStrictEqual({
      id: uid(54), title: 'Conversation · 3 Nov 2026', updated: base + 54 * 3600_000
    });
    expect(list[1].title).toBe('chat 53');
    expect(list[49].id).toBe(uid(5));
  });

  it('no name and no parseable time: plain title, updated null', async() => {
    mockFetch([listOf([{ id: uid(99) }, { id: uid(98), updated_at: 'yesterday' }])]);
    const { list } = await listConversations(t, 'tok');

    expect(list).toStrictEqual([
      {
        id: uid(99), title: 'Conversation', updated: null
      },
      {
        id: uid(98), title: 'Conversation', updated: null
      },
    ]);
  });

  it('the date title uses the timestamp\'s own date and offset, like Go', async() => {
    mockFetch([listOf([
      { id: uid(1), updated_at: '2026-12-08T23:30:00.123456-05:00' },
      { id: uid(2), updated_at: '2026-01-02T00:00:00Z' },
    ])]);
    const { list } = await listConversations(t, 'tok');

    expect(list[0].title).toBe('Conversation · 8 Dec 2026');
    expect(list[0].updated).toBe(Date.UTC(2026, 11, 9, 4, 30, 0, 123));
    expect(list[1].title).toBe('Conversation · 2 Jan 2026');
  });

  it('skips non-UUID ids before the cap', async() => {
    const base = Date.UTC(2026, 10, 1, 9, 0, 0);
    const ss: Session[] = ['s1', 'not-a-uuid', '00000000-0000-4000-8000-ABCDEF000000', ''].map((id, i) => ({ id, updated_at: new Date(base + (103 - i) * 3600_000).toISOString() }));

    for (let i = 49; i >= 0; i--) {
      ss.push({ id: uid(i), updated_at: new Date(base + i * 3600_000).toISOString() });
    }
    mockFetch([listOf(ss)]);
    const { list } = await listConversations(t, 'tok');

    expect(list).toHaveLength(50);
    expect(list[0].id).toBe(uid(49));
    expect(list[49].id).toBe(uid(0));
  });

  it('null data is an empty list', async() => {
    mockFetch([ok(null)]);
    expect(await listConversations(t, 'tok')).toStrictEqual({ list: [], notListed: false });
  });

  it('a 404 is an empty list, not listed, no throw', async() => {
    mockFetch([{ status: 404, body: 'Agent not found' }]);
    expect(await listConversations(t, 'tok')).toStrictEqual({ list: [], notListed: true });
  });

  it('list maps 401/403', async() => {
    mockFetch([{ status: 401 }]);
    expect(await code(listConversations(t, 'tok'))).toBe('expired');
    mockFetch([{ status: 403 }]);
    expect(await code(listConversations(t, 'tok'))).toBe('forbidden');
  });

  it('other failures are failed', async() => {
    mockFetch([{ status: 500 }]);
    expect(await code(listConversations(t, 'tok'))).toBe('failed');
    mockFetch([{ body: { error: true, message: 'db down' } }]);
    expect(await code(listConversations(t, 'tok'))).toBe('failed');
    mockFetch([ok({ not: 'a list' })]);
    expect(await code(listConversations(t, 'tok'))).toBe('failed');
    mockFetch([]);
    expect(await code(listConversations(t, 'tok'))).toBe('failed');
  });

  it('lists the target agent\'s sessions', async() => {
    const { calls } = mockFetch([listOf([])]);

    await listConversations({
      ...t, agentNamespace: 'team-a', agentName: 'db-agent'
    }, 'tok');
    expect(calls[0].url).toBe(`${ proxy }/api/sessions/agent/team-a/db-agent`);
  });
});

describe('getTranscript', () => {
  it('reads the tasks of a listed conversation', async() => {
    const { calls } = mockFetch([listOf([{ id: s1, name: 'hello' }]), ok(oneTask)]);
    const tr = await getTranscript(t, 'tok', s1);

    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(`${ proxy }/api/sessions/${ s1 }/tasks`);
    expect(calls[1].url).not.toContain('user_id');
    expect(tr.turns).toHaveLength(1);
    expect(tr.turns[0].user).toBe('hello');
    expect(tr.turns[0].items).toStrictEqual([{
      type: 'text', text: 'hi back', partial: false
    }]);
  });

  it('an id not in the list is not-found, without reading tasks', async() => {
    const { calls } = mockFetch([listOf([{ id: s1 }])]);

    expect(await code(getTranscript(t, 'tok', 'other'))).toBe('not-found');
    expect(calls).toHaveLength(1);
  });

  it('a non-UUID id kagent lists is not-found', async() => {
    mockFetch([listOf([{ id: 's1' }])]);
    expect(await code(getTranscript(t, 'tok', 's1'))).toBe('not-found');
  });

  it('a not-listed agent is not-found', async() => {
    mockFetch([{ status: 404 }]);
    expect(await code(getTranscript(t, 'tok', s1))).toBe('not-found');
  });

  it('a list error is passed on', async() => {
    mockFetch([{ status: 401 }]);
    expect(await code(getTranscript(t, 'tok', s1))).toBe('expired');
  });

  it('tasks errors map 404/401/403/500', async() => {
    const want: [number, HistoryErrorCode][] = [[404, 'not-found'], [401, 'expired'], [403, 'forbidden'], [500, 'failed']];

    for (const [status, c] of want) {
      const { calls } = mockFetch([listOf([{ id: s1 }]), { status }]);

      expect(await code(getTranscript(t, 'tok', s1))).toBe(c);
      expect(calls).toHaveLength(2);
    }
  });

  it('tasks that are not a list are failed', async() => {
    mockFetch([listOf([{ id: s1 }]), ok({ not: 'array' })]);
    expect(await code(getTranscript(t, 'tok', s1))).toBe('failed');
  });

  it('uses now to tell a running turn', async() => {
    const tasks = [{ ...oneTask[0], status: { state: 'working', timestamp: '2026-11-20T11:34:22Z' } }];

    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect((await getTranscript(t, 'tok', s1, Date.UTC(2026, 10, 20, 11, 40))).running).toBe(true);
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect((await getTranscript(t, 'tok', s1, Date.UTC(2026, 10, 20, 12, 10))).running).toBe(false);
  });
});

describe('getPaused', () => {
  it('returns what the last task waits on', async() => {
    mockFetch([listOf([{ id: s1 }]), ok(pausedTasks())]);
    const p = await getPaused(t, 'tok', s1, 't1');

    expect(p.keys()).toStrictEqual(['call_del']);
  });

  it('a task that is not last is not-paused', async() => {
    const tasks = pausedTasks();

    tasks[0].status = { ...tasks[1].status };
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect(await code(getPaused(t, 'tok', s1, 't0'))).toBe('not-paused');
  });

  it('a last task that is not input-required is not-paused', async() => {
    const tasks = pausedTasks();

    tasks[1].status.state = 'completed';
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('not-paused');
  });

  it('a different id is not-paused', async() => {
    mockFetch([listOf([{ id: s1 }]), ok(pausedTasks())]);
    expect(await code(getPaused(t, 'tok', s1, 'nope'))).toBe('not-paused');
  });

  it('no tasks, or nothing to decide, is not-paused', async() => {
    mockFetch([listOf([{ id: s1 }]), ok([])]);
    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('not-paused');
    const tasks = pausedTasks();

    (tasks[1].status.message as any).parts = [{ kind: 'text', text: 'what now?' }];
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('not-paused');
  });

  it('returns an unsupported pause as-is', async() => {
    const tasks = pausedTasks();

    (tasks[1].status.message as any).parts = [approvalPart, {
      kind:     'data',
      metadata: { kagent_type: 'function_call', kagent_is_long_running: true },
      data:     {
        id: 'cred', name: 'adk_request_credential', args: {}
      }
    }];
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    const p = await getPaused(t, 'tok', s1, 't1');

    expect(p.unsupported).toBe('credential');
    expect(p.keys()).toStrictEqual(['call_del']);
  });

  it.each([
    ['a part that is not an object', 'oops'],
    ['a null part', null],
    ['a part with a non-string kind', { kind: 5, data: {} }],
    ['a part whose metadata is not an object', {
      kind: 'data', metadata: 'x', data: {}
    }],
    ['a part whose metadata is an array', {
      kind: 'text', metadata: [], text: 'hi'
    }],
  ])('%s makes the pause unsupported (malformed)', async(_n, bad) => {
    const tasks = pausedTasks();

    (tasks[1].status.message as any).parts = [approvalPart, bad];
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    const p = await getPaused(t, 'tok', s1, 't1');

    expect(p.unsupported).toBe('malformed');
  });

  it('a malformed part alone still counts as paused (unsupported)', async() => {
    const tasks = pausedTasks();

    (tasks[1].status.message as any).parts = [{
      kind: 'data', metadata: 7, data: approvalPart.data
    }];
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect((await getPaused(t, 'tok', s1, 't1')).unsupported).toBe('malformed');
  });

  it('null kind or metadata is not malformed', async() => {
    const tasks = pausedTasks();

    (tasks[1].status.message as any).parts = [approvalPart, {
      kind: 'text', text: 'x', metadata: null
    }, { kind: null }];
    mockFetch([listOf([{ id: s1 }]), ok(tasks)]);
    expect((await getPaused(t, 'tok', s1, 't1')).unsupported).toBe('');
  });

  it('a not-listed agent (404 list) is not-found', async() => {
    const { calls } = mockFetch([{ status: 404 }]);

    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('not-found');
    expect(calls).toHaveLength(1);
  });

  it('maps errors and checks the list', async() => {
    mockFetch([listOf([{ id: s1 }]), { status: 401 }]);
    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('expired');
    mockFetch([listOf([{ id: s1 }]), { status: 403 }]);
    expect(await code(getPaused(t, 'tok', s1, 't1'))).toBe('forbidden');
    const { calls } = mockFetch([listOf([{ id: s1 }])]);

    expect(await code(getPaused(t, 'tok', 'other', 't1'))).toBe('not-found');
    expect(calls).toHaveLength(1);
  });
});

describe('groupByDay', () => {
  // Local-time noon on 20 Nov 2026: far from any DST change.
  const now = new Date(2026, 10, 20, 12, 0).getTime();
  const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime();
  const c = (id: string, updated: number | null): Conversation => ({
    id, title: id, updated
  });

  it('buckets today, yesterday, older and undated, keeping order', () => {
    const list = [
      c('later-today', at(20, 13)), // a little ahead of now (clock skew)
      c('today', at(20, 0, 0)),
      c('undated', null),
      c('yesterday-late', at(19, 23, 59)),
      c('yesterday', at(19, 0, 0)),
      c('older', at(18, 23, 59)),
      c('old', at(1, 9)),
    ];

    expect(groupByDay(list, now).map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['Today', ['later-today', 'today']],
      ['Yesterday', ['yesterday-late', 'yesterday']],
      ['Earlier', ['undated', 'older', 'old']],
    ]);
  });

  it('omits empty groups', () => {
    expect(groupByDay([], now)).toEqual([]);
    expect(groupByDay([c('old', at(1, 9))], now).map((g) => g.label)).toEqual(['Earlier']);
    expect(groupByDay([c('y', at(19, 8))], now).map((g) => g.label)).toEqual(['Yesterday']);
  });
});

describe('followTranscript', () => {
  const tr = (running: boolean, n = 0): Transcript => ({
    turns: [{
      user: `m${ n }`, items: [], state: ''
    }],
    running
  });

  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0); // no leaked timers
    jest.useRealTimers();
  });

  /** Runs pending promise callbacks between timer steps. */
  const flush = async() => {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  };

  it('follows a running transcript until it settles', async() => {
    jest.useFakeTimers('modern');
    const seq = [tr(true, 1), tr(true, 2), tr(false, 3)];
    let calls = 0;
    const load = jest.fn(async() => seq[calls++]);
    const onUpdate = jest.fn();
    const p = followTranscript(load, {
      intervalMs: 3000, maxMs: 60_000, signal: new AbortController().signal, onUpdate
    });

    for (let i = 0; i < 3; i++) {
      await flush();
      jest.advanceTimersByTime(3000);
    }
    const last = await p;

    expect(load).toHaveBeenCalledTimes(3);
    expect(last).toBe(seq[2]);
    expect(onUpdate.mock.calls.map((a) => a[0])).toEqual(seq);
  });

  it('waits an interval before each load', async() => {
    jest.useFakeTimers('modern');
    const load = jest.fn(async() => tr(false));
    const p = followTranscript(load, {
      intervalMs: 3000, maxMs: 60_000, signal: new AbortController().signal, onUpdate: () => undefined
    });

    jest.advanceTimersByTime(2999);
    await flush();
    expect(load).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await p;
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('abort stops it early', async() => {
    jest.useFakeTimers('modern');
    const load = jest.fn(async() => tr(true));
    const ac = new AbortController();
    const p = followTranscript(load, {
      intervalMs: 3000, maxMs: 60_000, signal: ac.signal, onUpdate: () => undefined
    });
    const settled = p.then(() => 'resolved', (e) => e.name);

    await flush();
    jest.advanceTimersByTime(3000);
    await flush();
    ac.abort();

    expect(await settled).toBe('AbortError');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('an already aborted signal loads nothing', async() => {
    jest.useFakeTimers('modern');
    const load = jest.fn(async() => tr(false));
    const ac = new AbortController();

    ac.abort();
    await expect(followTranscript(load, {
      intervalMs: 3000, maxMs: 60_000, signal: ac.signal, onUpdate: () => undefined
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(load).not.toHaveBeenCalled();
  });

  it('gives up at the maxMs cap with the last transcript', async() => {
    jest.useFakeTimers('modern');
    const load = jest.fn(async() => tr(true));
    const p = followTranscript(load, {
      intervalMs: 3000, maxMs: 9000, signal: new AbortController().signal, onUpdate: () => undefined
    });

    for (let i = 0; i < 5; i++) {
      await flush();
      jest.advanceTimersByTime(3000);
    }
    const last = await p;

    expect(last.running).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('passes a load error through and stops', async() => {
    jest.useFakeTimers('modern');
    const load = jest.fn(async(): Promise<Transcript> => {
      throw new HistoryError('not-found');
    });
    const p = followTranscript(load, {
      intervalMs: 3000, maxMs: 60_000, signal: new AbortController().signal, onUpdate: () => undefined
    });
    const settled = p.then(() => 'resolved', (e) => (e as HistoryError).code);

    jest.advanceTimersByTime(3000);
    expect(await settled).toBe('not-found');
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('retryFailed', () => {
  const ok: Transcript = { turns: [], running: false };

  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0); // no leaked timers
    jest.useRealTimers();
  });

  const flush = async() => {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  };

  /** A load that fails with each of errs in turn, then succeeds. */
  function failing(...errs: unknown[]) {
    let calls = 0;

    return jest.fn(async(): Promise<Transcript> => {
      if (calls < errs.length) {
        throw errs[calls++];
      }
      calls++;

      return ok;
    });
  }

  it('matches the portal: 3 reads in a row before giving up', () => {
    jest.useFakeTimers('modern');
    expect(FOLLOW_TRIES).toBe(3);
  });

  it('retries a failed read after intervalMs, then succeeds', async() => {
    jest.useFakeTimers('modern');
    const load = failing(new HistoryError('failed'), new Error('network'));
    const p = retryFailed(load, {
      tries: 3, intervalMs: 3000, signal: new AbortController().signal
    })();

    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(2999);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(3000);
    expect(await p).toBe(ok);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('gives up after tries failed reads with the last error', async() => {
    jest.useFakeTimers('modern');
    const load = failing(new HistoryError('failed', 'a'), new HistoryError('failed', 'b'), new HistoryError('failed', 'c'));
    const settled = retryFailed(load, {
      tries: 3, intervalMs: 3000, signal: new AbortController().signal
    })().then(() => 'resolved', (e) => e.message);

    for (let i = 0; i < 3; i++) {
      await flush();
      jest.advanceTimersByTime(3000);
    }
    expect(await settled).toBe('c');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it.each(['not-found', 'expired', 'forbidden'] as HistoryErrorCode[])('does not retry %s', async(c) => {
    jest.useFakeTimers('modern');
    const load = failing(new HistoryError(c));
    const settled = retryFailed(load, {
      tries: 3, intervalMs: 3000, signal: new AbortController().signal
    })().then(() => 'resolved', (e) => e.code);

    expect(await settled).toBe(c);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('abort during the retry wait stops it', async() => {
    jest.useFakeTimers('modern');
    const load = failing(new HistoryError('failed'));
    const ac = new AbortController();
    const settled = retryFailed(load, {
      tries: 3, intervalMs: 3000, signal: ac.signal
    })().then(() => 'resolved', (e) => e.name);

    await flush();
    ac.abort();
    expect(await settled).toBe('AbortError');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('counts failures per call: a later call gets its tries again', async() => {
    jest.useFakeTimers('modern');
    const load = failing(new HistoryError('failed'), new HistoryError('failed'));
    const read = retryFailed(load, {
      tries: 2, intervalMs: 3000, signal: new AbortController().signal
    });
    const first = read().then(() => 'resolved', (e) => e.code);

    await flush();
    jest.advanceTimersByTime(3000);
    expect(await first).toBe('failed');
    expect(await read()).toBe(ok);
  });
});
