/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion, no-undef */
import {
  proxyBase, agentPath, readCsrfCookie, serviceName, streamBody, getEnvelope, KagentError, openStream, parseRef, refString, validRef
} from '../utils/kagent';
import { mockFetch } from './fetchMock';

const t = {
  clusterId: 'c-m-abc12', namespace: 'kagent', service: 'http:kagent-controller:8083', agentNamespace: 'kagent', agentName: 'k8s-agent'
};

describe('kagent paths', () => {
  it('builds the cluster service-proxy base, keeping ":" in the proxy name', () => {
    expect(proxyBase(t)).toBe('/k8s/clusters/c-m-abc12/api/v1/namespaces/kagent/services/http:kagent-controller:8083/proxy');
    expect(agentPath(t)).toBe(`${ proxyBase(t) }/api/a2a/kagent/k8s-agent`);
  });

  it('escapes path segments', () => {
    expect(proxyBase({ ...t, clusterId: 'a/b' })).toContain('/k8s/clusters/a%2Fb/');
  });

  it('extracts the Service name from a proxy name', () => {
    expect(serviceName('http:kagent-controller:8083')).toBe('kagent-controller');
    expect(serviceName('kagent-controller:8083')).toBe('kagent-controller');
    expect(serviceName('https:kagent-controller')).toBe('kagent-controller');
    expect(serviceName('kagent-controller')).toBe('kagent-controller');
  });
});

describe('readCsrfCookie', () => {
  it('finds the CSRF cookie', () => {
    expect(readCsrfCookie('R_PCS=light; CSRF=abc123; other=1')).toBe('abc123');
    expect(readCsrfCookie('XCSRF=no')).toBe('');
  });
});

describe('streamBody', () => {
  it('builds a message/stream request, with taskId only when resuming', () => {
    const b: any = streamBody({ text: 'hi', contextId: 'ctx' });

    expect(b.method).toBe('message/stream');
    expect(b.params.message).toMatchObject({
      kind: 'message', contextId: 'ctx', role: 'user', parts: [{ kind: 'text', text: 'hi' }]
    });
    expect(b.params.message.taskId).toBeUndefined();
    expect((streamBody({
      text: 'x', contextId: 'c', taskId: 'tk'
    }) as any).params.message.taskId).toBe('tk');
  });
});

describe('getEnvelope', () => {
  it('unwraps data and sends the CSRF header', async() => {
    const { calls } = mockFetch([{ body: { error: false, data: [1, 2] } }]);

    await expect(getEnvelope(t, '/api/x', 'tok')).resolves.toStrictEqual([1, 2]);
    expect(calls[0].url).toBe(`${ proxyBase(t) }/api/x`);
    expect((calls[0].init.headers as any)['x-api-csrf']).toBe('tok');
  });

  it('throws KagentError on error:true', async() => {
    mockFetch([{ body: { error: true, message: 'nope' } }]);
    const e: any = await getEnvelope(t, '/api/x', 'tok').catch((x) => x);

    expect(e).toBeInstanceOf(KagentError);
    expect(e.message).toBe('nope');
  });
});

describe('openStream', () => {
  it('posts the given body with CSRF and event-stream accept', async() => {
    const { calls } = mockFetch([{ body: 'data: {}\n\n', headers: { 'content-type': 'text/event-stream' } }]);
    const body = streamBody({ text: 'hi', contextId: 'c' });
    const open = await openStream(t, 'tok', body);

    expect(open.status).toBe(200);
    expect(calls[0].url).toBe(`${ agentPath(t) }/`);
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as any)['x-api-csrf']).toBe('tok');
    expect((calls[0].init.headers as any).Accept).toBe('text/event-stream');
    expect(JSON.parse(calls[0].init.body as string)).toStrictEqual(body);
  });
});

describe('agent refs', () => {
  it('parses valid refs only', () => {
    expect(parseRef('kagent/k8s-agent')).toStrictEqual({ namespace: 'kagent', name: 'k8s-agent' });
    expect(parseRef('Bad/x')).toBeNull();
    expect(parseRef('a')).toBeNull();
    expect(parseRef('a/b/c')).toBeNull();
    expect(refString({ namespace: 'a', name: 'b.c' })).toBe('a/b.c');
    expect(validRef({ namespace: 'a.b', name: 'x' })).toBe(false);
    expect(validRef({ namespace: 'a', name: 'x.y-z' })).toBe(true);
  });
});
