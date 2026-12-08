/* eslint-disable @typescript-eslint/no-explicit-any, no-undef, camelcase */
import {
  getPaused, getTranscript, HistoryError, HistoryErrorCode, listConversations
} from '../utils/history';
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
