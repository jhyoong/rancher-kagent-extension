import {
  proxyBase, agentPath, readCsrfCookie, serviceName, streamBody
} from '../utils/kagent';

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
