/* eslint-disable @typescript-eslint/no-explicit-any, no-undef, camelcase */
import { decidedItems, prepareResume, STALE_MSG } from '../utils/resume';
import { KagentTarget } from '../utils/kagent';
import { Choice } from '../utils/decide';
import { MockResponse, mockFetch } from './fetchMock';

const t: KagentTarget = {
  clusterId: 'c-1', namespace: 'kagent', service: 'http:kagent-controller:8083', agentNamespace: 'kagent', agentName: 'k8s-hitl-agent'
};
const ctx = '00000000-0000-4000-8000-000000000001';

const ok = (data: unknown): MockResponse => ({ body: { error: false, data } });
const sessions = ok([{ id: ctx, name: 'chat' }]);

function confirmation(confId: string, name: string, id: string, args: unknown) {
  return {
    kind:     'data',
    metadata: { kagent_type: 'function_call', kagent_is_long_running: true },
    data:     {
      name: 'adk_request_confirmation',
      id:   confId,
      args: {
        originalFunctionCall: {
          name, id, args
        },
        toolConfirmation: { confirmed: false, payload: null }
      }
    }
  };
}

const delPart = confirmation('conf-del', 'delete_pod', 'call_del', { name: 'web-1', namespace: 'prod' });
const scalePart = confirmation('conf-scale', 'scale', 'call_scale', { replicas: 0 });
const askPart = confirmation('conf-ask', 'ask_user', 'call_ask', { questions: [{ question: 'Which namespace?' }] });

function tasks(lastId: string, state: string, parts: unknown[]) {
  return [
    {
      id: 't0', status: { state: 'completed', timestamp: '2026-11-20T11:00:00Z' }, history: []
    },
    {
      id:      lastId,
      status:  {
        state, timestamp: '2026-11-20T11:34:22Z', message: { role: 'agent', parts }
      },
      history: []
    }
  ];
}

const approveBoth: Record<string, Choice> = { call_del: { approve: true }, call_scale: { approve: false, reason: 'not now' } };

describe('prepareResume', () => {
  it('prepareResume returns stale when task is no longer last/paused', async() => {
    // The task was decided elsewhere: kagent moved on to a newer task.
    mockFetch([sessions, ok([...tasks('t1', 'completed', []), {
      id: 't2', status: { state: 'input-required', message: { role: 'agent', parts: [delPart, scalePart] } }, history: []
    }])]);
    let r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(r).toStrictEqual({ refusal: 'stale', message: STALE_MSG });

    // Still the last task, but no longer waiting.
    mockFetch([sessions, ok(tasks('t1', 'working', [delPart, scalePart]))]);
    r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);
    expect(r).toStrictEqual({ refusal: 'stale', message: STALE_MSG });
  });

  it('conversation no longer listed is stale', async() => {
    mockFetch([ok([])]);
    const r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(r).toStrictEqual({ refusal: 'stale', message: STALE_MSG });
  });

  it('when keys differ the decision is stale and nothing is built', async() => {
    // The card showed delete + scale; kagent now waits on delete only.
    mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart]))]);
    const r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(r).toStrictEqual({ refusal: 'stale', message: STALE_MSG });

    // And the other way round: a key the card never showed.
    mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart, scalePart]))]);
    const r2 = await prepareResume(t, 'tok', ctx, 't1', { call_del: { approve: true } }, null);

    expect(r2).toStrictEqual({ refusal: 'stale', message: STALE_MSG });
  });

  it('403 on tasks is forbidden, 401 expired, 500 failed', async() => {
    mockFetch([sessions, { status: 403, body: 'no' }]);
    let r: any = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(r.refusal).toBe('forbidden');
    expect(r.message).toBe("You don't have kagent access on this cluster");

    mockFetch([sessions, { status: 401, body: 'no' }]);
    r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);
    expect(r.refusal).toBe('expired');

    mockFetch([sessions, { status: 500, body: 'boom' }]);
    r = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);
    expect(r).toStrictEqual({ refusal: 'failed', message: 'History unavailable' });
  });

  it('a 1001-byte reason is a bad request, checked before any read', async() => {
    const { calls } = mockFetch([]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', { call_del: { approve: true }, call_scale: { approve: false, reason: 'x'.repeat(1001) } }, null);

    expect(r.refusal).toBe('bad-request');
    expect(r.message).toBe('Reason is too long');
    expect(calls).toHaveLength(0);
  });

  it('a 1000-byte multi-byte reason passes the size check', async() => {
    mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart, scalePart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', { call_del: { approve: true }, call_scale: { approve: false, reason: 'é'.repeat(500) } }, null);

    expect(r.body).toBeDefined();
  });

  it('an invalid task id is a bad request', async() => {
    const { calls } = mockFetch([]);
    const r: any = await prepareResume(t, 'tok', ctx, 'bad id', approveBoth, null);

    expect(r.refusal).toBe('bad-request');
    expect(calls).toHaveLength(0);
  });

  it('a blank answer list is a bad request', async() => {
    const { calls } = mockFetch([]);
    const choice = { call_ask: { approve: true } };

    let r: any = await prepareResume(t, 'tok', ctx, 't1', choice, [['  ', '']]);

    expect(r.refusal).toBe('bad-request');
    r = await prepareResume(t, 'tok', ctx, 't1', choice, [[]]);
    expect(r.refusal).toBe('bad-request');
    r = await prepareResume(t, 'tok', ctx, 't1', choice, []);
    expect(r.refusal).toBe('bad-request');
    r = await prepareResume(t, 'tok', ctx, 't1', choice, Array.from({ length: 51 }, () => ['a']));
    expect(r.refusal).toBe('bad-request');
    expect(calls).toHaveLength(0);
  });

  it('answers while rejecting a tool is a bad request', async() => {
    mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart, askPart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', { call_del: { approve: false }, call_ask: { approve: true } }, [['default']]);

    expect(r.refusal).toBe('bad-request');
  });

  it('valid batch builds the body from the re-read pause', async() => {
    const { calls } = mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart, scalePart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(calls[1].url).toContain(`/api/sessions/${ ctx }/tasks`);
    expect(r.refusal).toBeUndefined();
    expect(r.pause.keys()).toStrictEqual(['call_del', 'call_scale']);
    expect(r.body.method).toBe('message/stream');
    expect(r.body.params.message.taskId).toBe('t1');
    expect(r.body.params.message.contextId).toBe(ctx);
    // As sent: the maps have no prototype, so compare the serialised body.
    const data = JSON.parse(JSON.stringify(r.body)).params.message.parts[0].data;

    expect(data.decision_type).toBe('batch');
    expect(data.decisions).toStrictEqual({ call_del: 'approve', call_scale: 'reject' });
    expect(data.rejection_reasons).toStrictEqual({ call_scale: 'not now' });
  });

  it('valid answers build an approve body', async() => {
    mockFetch([sessions, ok(tasks('t1', 'input-required', [askPart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', { call_ask: { approve: true } }, [['default']]);

    const data = r.body.params.message.parts[0].data;

    expect(data.decision_type).toBe('approve');
    expect(data.ask_user_answers).toStrictEqual([{ answer: ['default'] }]);
  });
});

describe('decidedItems', () => {
  it('shows each item as decided, from the pause that was validated', async() => {
    mockFetch([sessions, ok(tasks('t1', 'input-required', [delPart, scalePart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', approveBoth, null);

    expect(decidedItems(r.pause, approveBoth, null)).toStrictEqual([
      {
        type: 'approval', name: 'delete_pod', args: r.pause.items[0].args, subagent: '', approved: true, reason: ''
      },
      {
        type: 'approval', name: 'scale', args: r.pause.items[1].args, subagent: '', approved: false, reason: 'not now'
      },
    ]);
  });

  it('answered and skipped questions', async() => {
    mockFetch([sessions, ok(tasks('t1', 'input-required', [askPart]))]);
    const r: any = await prepareResume(t, 'tok', ctx, 't1', { call_ask: { approve: true } }, [['default']]);
    const qs = [{ question: 'Which namespace?' }];

    expect(decidedItems(r.pause, { call_ask: { approve: true } }, [['default']])).toStrictEqual([{
      type: 'ask', questions: qs, subagent: '', skipped: false, answers: [['default']]
    }]);
    expect(decidedItems(r.pause, { call_ask: { approve: false } }, null)).toStrictEqual([{
      type: 'ask', questions: qs, subagent: '', skipped: true
    }]);
  });
});
