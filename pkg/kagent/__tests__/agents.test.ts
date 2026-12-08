/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion, no-undef */
import { buildAgentList, listAgents } from '../utils/agents';
import { parseRef } from '../utils/kagent';
import { mockFetch } from './fetchMock';

const def = parseRef('kagent/test-agent')!;
const ref = (s: string) => parseRef(s)!;
const names = (l: { ref: any }[]) => l.map((a) => `${ a.ref.namespace }/${ a.ref.name }`);

describe('buildAgentList', () => {
  it('live: default first, rest sorted, deduped, invalid dropped', () => {
    const live = [
      { ref: ref('team-b/zeta'), description: '' },
      { ref: def, description: 'Default' },
      { ref: ref('team-a/db-agent'), description: 'Databases' },
      { ref: ref('team-a/db-agent'), description: 'dup' },
      { ref: { namespace: 'Bad', name: 'x' }, description: '' },
    ];
    const l = buildAgentList(live, def, def);

    expect(names(l)).toStrictEqual(['kagent/test-agent', 'team-a/db-agent', 'team-b/zeta']);
    expect(l[0].description).toBe('Default');
    expect(l[1].description).toBe('Databases');
  });

  it('always offers the default and the current agent', () => {
    const l = buildAgentList([{ ref: ref('team-a/db-agent'), description: '' }], ref('team-a/slow'), def);

    expect(names(l)).toStrictEqual(['kagent/test-agent', 'team-a/db-agent', 'team-a/slow']);
  });

  it('an empty live list is not a fallback', () => {
    expect(names(buildAgentList([], def, def))).toStrictEqual(['kagent/test-agent']);
  });

  it('null live offers only default and current', () => {
    expect(names(buildAgentList(null, ref('team-a/y'), def))).toStrictEqual(['kagent/test-agent', 'team-a/y']);
  });
});

describe('listAgents', () => {
  const t = {
    clusterId: 'c-1', namespace: 'kagent', service: 'http:kagent-controller:8083', agentNamespace: 'kagent', agentName: 'k8s-agent'
  };

  it('parses /api/agents; ready needs deploymentReady and accepted', async() => {
    const { calls } = mockFetch([{
      body: {
        error: false,
        data:  [
          {
            agent: { metadata: { namespace: 'kagent', name: 'k8s-agent' }, spec: { description: 'K8s' } }, deploymentReady: true, accepted: true
          },
          {
            agent: { metadata: { namespace: 'team', name: 'x' }, spec: {} }, deploymentReady: false, accepted: true
          },
          {
            agent: {}, deploymentReady: true, accepted: true
          },
        ]
      }
    }]);
    const got = await listAgents(t, 'tok');

    expect(calls[0].url).toBe('/k8s/clusters/c-1/api/v1/namespaces/kagent/services/http:kagent-controller:8083/proxy/api/agents');
    expect(got).toStrictEqual([
      {
        namespace: 'kagent', name: 'k8s-agent', description: 'K8s', ready: true
      },
      {
        namespace: 'team', name: 'x', description: '', ready: false
      },
    ]);
  });
});
