import { parseEvent, BadEventError } from '../utils/events';

const status = (state: string, message?: object, extra: object = {}) => JSON.stringify({
  jsonrpc: '2.0',
  id:      '1',
  result:  {
    kind: 'status-update', taskId: 't1', contextId: 'c1', final: false, status: { state, message }, ...extra
  }
});

describe('parseEvent', () => {
  it('parses a partial text chunk', () => {
    const ev = parseEvent(status('working', {
      role: 'agent', metadata: { kagent_adk_partial: true }, parts: [{ kind: 'text', text: 'Hel' }]
    }));

    expect(ev.kind).toBe('status-update');
    expect(ev.taskId).toBe('t1');
    expect(ev.contextId).toBe('c1');
    expect(ev.state).toBe('working');
    expect(ev.texts).toStrictEqual([{ text: 'Hel', partial: true }]);
  });

  it('reads the Go runtime adk_ prefix', () => {
    const ev = parseEvent(status('working', {
      role: 'agent', metadata: { adk_partial: true }, parts: [{ kind: 'text', text: 'x' }]
    }));

    expect(ev.texts[0].partial).toBe(true);
  });

  it('parses tool calls and results', () => {
    const call = parseEvent(status('working', {
      role:  'agent',
      parts: [
        { kind: 'text', text: 'Let me check' },
        {
          kind:     'data',
          metadata: { kagent_type: 'function_call' },
          data:     {
            id: 'call_1', name: 'k8s_get_resources', args: { namespace: 'kagent' }
          }
        }
      ]
    }));

    expect(call.texts).toStrictEqual([{ text: 'Let me check', partial: false }]);
    expect(call.calls).toStrictEqual([{
      id: 'call_1', name: 'k8s_get_resources', args: { namespace: 'kagent' }
    }]);

    const res = parseEvent(status('working', {
      role:  'agent',
      parts: [{
        kind:     'data',
        metadata: { adk_type: 'function_response' },
        data:     {
          id: 'call_1', name: 'k8s_get_resources', response: { content: [{ type: 'text', text: 'NAME' }], isError: false }
        }
      }]
    }));

    expect(res.results).toHaveLength(1);
    expect(res.results[0].id).toBe('call_1');
  });

  it('hides HITL plumbing but flags the confirmation', () => {
    const ev = parseEvent(status('input-required', {
      role:  'agent',
      parts: [
        {
          kind:     'data',
          metadata: { kagent_type: 'function_call', kagent_is_long_running: true },
          data:     {
            id:   'c2',
            name: 'adk_request_confirmation',
            args: {
              originalFunctionCall: {
                id: 't1', name: 'delete_pod', args: {}
              }
            }
          }
        },
        {
          kind:     'data',
          metadata: { kagent_type: 'function_response' },
          data:     {
            id: 'c1', name: 'delete_pod', response: { status: 'confirmation_requested' }
          }
        }
      ]
    }, { final: true }));

    expect(ev.calls).toHaveLength(0);
    expect(ev.results).toHaveLength(0);
    expect(ev.pause?.items).toHaveLength(1);
    expect(ev.final).toBe(true);
  });

  it('leaves pause unset when no confirmation is present', () => {
    const ev = parseEvent(status('working', { role: 'agent', parts: [{ kind: 'text', text: 'hi' }] }));

    expect(ev.pause).toBeUndefined();
  });

  it('parses a pause from an input-required status-update', () => {
    const ev = parseEvent(status('input-required', {
      role:  'agent',
      parts: [{
        kind:     'data',
        metadata: { adk_type: 'function_call', adk_is_long_running: true },
        data:     {
          id:   'c1',
          name: 'adk_request_confirmation',
          args: {
            originalFunctionCall: {
              id: 't1', name: 'delete_pod', args: { name: 'x' }
            }
          }
        }
      }]
    }, { final: true }));

    expect(ev.pause?.items).toHaveLength(1);
    expect(ev.pause?.items[0].key).toBe('t1');
    expect(ev.pause?.unsupported).toBe('');
  });

  it('parses artifact-update, task and message kinds', () => {
    const art = parseEvent(JSON.stringify({
      result: {
        kind: 'artifact-update', taskId: 't', artifact: { parts: [{ kind: 'text', text: 'Final' }] }
      }
    }));

    expect(art.kind).toBe('artifact-update');
    expect(art.texts[0].text).toBe('Final');

    const task = parseEvent(JSON.stringify({
      result: {
        kind: 'task', id: 'task-9', status: { state: 'completed' }
      }
    }));

    expect(task.taskId).toBe('task-9');
    expect(task.final).toBe(false);

    const msg = parseEvent(JSON.stringify({
      result: {
        kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'hi' }]
      }
    }));

    expect(msg.final).toBe(true);
  });

  it('parses JSON-RPC errors', () => {
    const ev = parseEvent(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'bad' } }));

    expect(ev).toMatchObject({
      kind: 'error', errCode: -32600, errMessage: 'bad'
    });
  });

  it('returns kind "" for unknown kinds and throws on bad JSON', () => {
    expect(parseEvent(JSON.stringify({ result: { kind: 'weird' } })).kind).toBe('');
    expect(() => parseEvent('not json')).toThrow(BadEventError);
    expect(() => parseEvent('[1]')).toThrow(BadEventError);
  });

  it('builds a shape without content values', () => {
    const ev = parseEvent(status('working', {
      role: 'agent', metadata: { kagent_adk_partial: false }, parts: [{ kind: 'text', text: 'SECRET' }]
    }));

    expect(ev.shape).toBe('status-update state=working final=false parts=text meta=kagent_adk_partial');
    expect(ev.shape).not.toContain('SECRET');
  });
});
