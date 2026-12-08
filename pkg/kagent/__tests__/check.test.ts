import { runCheck, EXPIRED_MSG } from '../utils/check';
import { mockFetch, MockResponse } from './fetchMock';

const t = {
  clusterId: 'c-1', namespace: 'kagent', service: 'http:kagent-controller:8083', agentNamespace: 'kagent', agentName: 'k8s-agent'
};
const ssarOk: MockResponse = { body: { status: { allowed: true } } };

describe('runCheck', () => {
  it('SSAR not allowed -> no-access', async() => {
    mockFetch([{ body: { status: { allowed: false } } }]);
    const r = await runCheck(t, 'c', true);

    expect(r.outcome).toBe('no-access');
    expect(r.message).toBe("You don't have kagent access on this cluster");
  });

  it('SSAR 401 -> expired', async() => {
    mockFetch([{ status: 401, body: '' }]);
    const r = await runCheck(t, 'c', true);

    expect(r.outcome).toBe('expired');
    expect(r.message).toBe(EXPIRED_MSG);
  });

  it('SSAR 500 -> check-failed', async() => {
    mockFetch([{ status: 500, body: 'boom' }]);
    expect((await runCheck(t, 'c', true)).outcome).toBe('check-failed');
  });

  it.each([
    [404, 'not-installed', 'kagent or the agent isn\'t installed on this cluster'],
    [503, 'not-running', 'kagent is installed but not running'],
    [502, 'unreachable', 'Cluster unreachable through Rancher'],
    [403, 'denied', 'Access denied by the cluster (the permission check said yes)'],
    [401, 'expired', EXPIRED_MSG],
    [418, 'unexpected', 'Unexpected response (HTTP 418)'],
  ])('card %i -> %s', async(code, outcome, message) => {
    mockFetch([ssarOk, { status: code, body: '' }]);
    const r = await runCheck(t, 'c', true);

    expect(r.outcome).toBe(outcome);
    expect(r.message).toBe(message);
  });

  it('card 404 with kagent not-found body -> agent-not-found unless default', async() => {
    mockFetch([ssarOk, { status: 404, body: 'Agent kagent/x not found' }]);
    const r = await runCheck({ ...t, agentName: 'x' }, 'c', false);

    expect(r.outcome).toBe('agent-not-found');
    expect(r.message).toBe("This agent isn't available on this cluster");
    mockFetch([ssarOk, { status: 404, body: 'Agent kagent/x not found' }]);
    expect((await runCheck({ ...t, agentName: 'x' }, 'c', true)).outcome).toBe('not-installed');
  });

  it('card without name or non-JSON -> bad-card', async() => {
    mockFetch([ssarOk, { body: { version: '1' } }]);
    expect((await runCheck(t, 'c', true)).outcome).toBe('bad-card');
    mockFetch([ssarOk, { body: '<html>' }]);
    expect((await runCheck(t, 'c', true)).outcome).toBe('bad-card');
  });

  it('transport failure on the card -> unreachable', async() => {
    mockFetch([ssarOk]);
    expect((await runCheck(t, 'c', true)).outcome).toBe('unreachable');
  });

  it('200 -> ready with the card and timings', async() => {
    mockFetch([ssarOk, {
      body: {
        name: 'k8s_agent', version: '0.9', capabilities: { streaming: true }
      }
    }]);
    const r = await runCheck(t, 'c', true);

    expect(r.outcome).toBe('ready');
    expect(r.card).toStrictEqual({
      name: 'k8s_agent', version: '0.9', streaming: true
    });
    expect(typeof r.ssarMs).toBe('number');
    expect(typeof r.cardMs).toBe('number');
  });
});
