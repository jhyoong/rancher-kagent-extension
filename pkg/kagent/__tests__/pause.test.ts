import { Pause, validTaskId, validUuid } from '../utils/pause';

const LR = { kagent_type: 'function_call', kagent_is_long_running: true };

function conf(confId: string, orig: unknown, payload: unknown = null): [Record<string, unknown>, unknown] {
  return [LR, {
    id: confId, name: 'adk_request_confirmation', args: { originalFunctionCall: orig, toolConfirmation: { confirmed: false, payload } }
  }];
}

const approval = (conf_ = 'conf-del', call = 'call_del') => conf(conf_, {
  id: call, name: 'delete_pod', args: { name: 'web-1', namespace: 'prod' }
});
const ask = (conf_ = 'adk-conf-1', call = 'call_abc') => conf(conf_, {
  id:   call,
  name: 'ask_user',
  args: {
    questions: [{
      question: 'Which env?', choices: ['dev', 'prod'], multiple: false
    }, { question: 'Anything else?' }]
  }
});
const subagent = (parts: unknown[] = [{
  originalFunctionCall: {
    id: 'in_1', name: 'scale', args: { replicas: 0 }
  }
}]) => conf(
  'conf-sub',
  {
    id: 'call_outer', name: 'ops__NS__k8s_agent', args: { request: 'x' }
  },
  {
    task_id: 'st1', context_id: 'sc1', subagent_name: 'k8s_agent', hitl_parts: parts
  }
);
const cred: [Record<string, unknown>, unknown] = [LR, {
  id: 'cred-1', name: 'adk_request_credential', args: {}
}];

function addAll(...parts: [Record<string, unknown>, unknown][]): Pause {
  const p = new Pause();

  parts.forEach(([m, d]) => p.addPart(m, d));

  return p;
}

describe('Pause', () => {
  it('parses a direct tool confirmation', () => {
    const p = new Pause();

    expect(p.addPart({ adk_type: 'function_call', adk_is_long_running: true }, {
      id:   'c1',
      name: 'adk_request_confirmation',
      args: {
        originalFunctionCall: {
          id: 't1', name: 'delete_pod', args: { name: 'x' }
        }
      }
    })).toBe(true);
    expect(p.items).toEqual([{
      key: 't1', confId: 'c1', kind: 'tool', name: 'delete_pod', args: '{\n  "name": "x"\n}', subagent: ''
    }]);
    expect(p.unsupported).toBe('');
  });

  it('keeps full args and the namespace', () => {
    const p = addAll(approval());

    expect(p.items[0].args).toContain('"namespace": "prod"');
  });

  it('does not truncate args', () => {
    const p = addAll(conf('c', {
      id: 't', name: 'x', args: { data: 'x'.repeat(200 << 10) }
    }));

    expect(p.items[0].args?.length ?? 0).toBeGreaterThan(200 << 10);
    expect(p.items[0].args).not.toContain('truncated');
  });

  it('parses ask_user questions', () => {
    const p = addAll(ask());

    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ kind: 'questions', key: 'call_abc' });
    expect(p.items[0].questions).toEqual([{ question: 'Which env?', choices: ['dev', 'prod'] }, { question: 'Anything else?' }]);
  });

  it('parses a subagent hitl_part', () => {
    const p = addAll(subagent());

    expect(p.items).toHaveLength(1);
    expect(p.unsupported).toBe('');
    expect(p.items[0]).toMatchObject({
      key: 'in_1', name: 'scale', subagent: 'k8s_agent', confId: 'conf-sub', kind: 'tool'
    });
  });

  it('mixes questions and tools, with lookup', () => {
    const p = addAll(ask(), approval());

    expect(p.keys()).toEqual(['call_abc', 'call_del']);
    expect(p.unsupported).toBe('');
    expect(p.item('call_del')?.name).toBe('delete_pod');
    expect(p.item('nope')).toBeUndefined();
  });

  it('mixes direct and subagent items', () => {
    const p = addAll(approval(), subagent());

    expect(p.keys()).toEqual(['call_del', 'in_1']);
    expect(p.unsupported).toBe('');
  });

  it('ignores a repeated confId but returns true', () => {
    const p = new Pause();
    const [m, d] = approval();

    expect(p.addPart(m, d)).toBe(true);
    expect(p.addPart(m, d)).toBe(true);
    expect(p.items).toHaveLength(1);
  });

  it('dedupes a repeated subagent confirmation with two parts', () => {
    const two = subagent([
      {
        originalFunctionCall: {
          id: 'in_1', name: 'scale', args: { replicas: 0 }
        }
      },
      {
        originalFunctionCall: {
          id: 'in_2', name: 'drain', args: {}
        }
      }
    ]);
    const p = addAll(two, two);

    expect(p.keys()).toEqual(['in_1', 'in_2']);
    expect(p.unsupported).toBe('');
  });

  it('accepts adk_ prefixed metadata', () => {
    const [, d] = approval();
    const p = new Pause();

    expect(p.addPart({ adk_type: 'function_call', adk_is_long_running: true }, d)).toBe(true);
    expect(p.items).toHaveLength(1);
  });

  it('reads adk_ before kagent_', () => {
    const [, d] = approval();
    const p = new Pause();

    expect(p.addPart({ ...LR, adk_is_long_running: false }, d)).toBe(false);
  });

  it.each([
    ['plain call', { kagent_type: 'function_call' }, {
      id: 'x', name: 'delete_pod', args: {}
    }],
    ['not long running', { kagent_type: 'function_call', kagent_is_long_running: false }, approval()[1]],
    ['no flag', { kagent_type: 'function_call' }, approval()[1]],
    ['response', { kagent_type: 'function_response', kagent_is_long_running: true }, approval()[1]],
    ['no metadata', null, approval()[1]],
    ['other long-running call', LR, {
      id: 'x', name: 'something_else', args: {}
    }],
  ])('does not recognise %s', (_n, meta, data) => {
    const p = new Pause();

    expect(p.addPart(meta as Record<string, unknown> | null, data)).toBe(false);
    expect(p.empty()).toBe(true);
    expect(p.items).toEqual([]);
  });

  describe('unsupported', () => {
    it('empty id', () => {
      expect(addAll(conf('conf-del', {
        id: '', name: 'delete_pod', args: {}
      })).unsupported).toBe('empty-id');
      expect(addAll(conf('', {
        id: 'k', name: 'delete_pod', args: {}
      })).unsupported).toBe('empty-id');
    });

    it('subagent without parts', () => {
      const p = addAll(subagent([]));

      expect(p.unsupported).toBe('subagent-without-parts');
      expect(p.empty()).toBe(false);
    });

    it('nested subagent', () => {
      const p = addAll(subagent([{
        originalFunctionCall: {
          id: 'in_1', name: 'a__NS__b', args: {}
        }
      }]));

      expect(p.unsupported).toBe('nested-subagent');
    });

    it('multiple questions', () => {
      expect(addAll(ask(), ask('adk-conf-2', 'call_xyz')).unsupported).toBe('multiple-questions');
    });

    it('credential wins over everything', () => {
      const p = addAll(conf('c', { id: '', name: 'x' }), cred);

      expect(p.unsupported).toBe('credential');
      expect(p.empty()).toBe(false);
    });

    it('duplicate key', () => {
      const p = addAll(approval(), approval('conf-other'));

      expect(p.items).toHaveLength(2);
      expect(p.unsupported).toBe('duplicate-key');
    });

    it('invalid key, with duplicate taking precedence', () => {
      const p = addAll(conf('c', { id: 'call del/x', name: 'x' }));

      expect(p.items).toHaveLength(1);
      expect(p.unsupported).toBe('invalid-key');
      expect(addAll(approval(), approval('conf-2'), conf('c3', { id: 'call del', name: 'x' })).unsupported).toBe('duplicate-key');
    });

    it('too many items, with invalid key taking precedence', () => {
      const parts = Array.from({ length: 51 }, (_, i) => approval(`conf-${ i }`, `call_${ i }`));

      expect(addAll(...parts.slice(0, 50)).unsupported).toBe('');
      const p = addAll(...parts);

      expect(p.items).toHaveLength(51);
      expect(p.unsupported).toBe('too-many-items');
      expect(addAll(conf('c', { id: 'bad key', name: 'x' }), ...parts).unsupported).toBe('invalid-key');
    });

    it('a __proto__ key is invalid (it would drop out of a decision map)', () => {
      const p = addAll(conf('c', { id: '__proto__', name: 'x' }));

      expect(p.items).toHaveLength(1);
      expect(p.items[0].key).toBe('__proto__');
      expect(p.unsupported).toBe('invalid-key');
      expect(addAll(approval(), conf('c2', { id: '__proto__', name: 'x' })).unsupported).toBe('invalid-key');
    });

    it('empty confId keeps items', () => {
      const p = addAll(conf('', { id: 'call_del', name: 'x' }), conf('', { id: 'call_two', name: 'x' }));

      expect(p.items).toHaveLength(2);
      expect(p.unsupported).toBe('empty-id');
    });
  });

  describe('precedence', () => {
    const nested = () => subagent([{
      originalFunctionCall: {
        id: 'in_1', name: 'a__NS__b', args: {}
      }
    }]);
    const many = (n: number) => Array.from({ length: n }, (_, i) => approval(`conf-${ i }`, `call_${ i }`));

    it('empty-id beats duplicate-key', () => {
      const p = addAll(approval('conf-a', 'call_x'), approval('conf-b', 'call_x'), conf('c', { id: '', name: 'x' }));

      expect(p.unsupported).toBe('empty-id');
    });

    it('too-many-items beats subagent-without-parts', () => {
      expect(addAll(...many(51), subagent([])).unsupported).toBe('too-many-items');
    });

    it('subagent-without-parts beats nested-subagent', () => {
      expect(addAll(subagent([]), nested()).unsupported).toBe('subagent-without-parts');
    });

    it('nested-subagent beats multiple-questions', () => {
      expect(addAll(nested(), ask(), ask('adk-conf-2', 'call_xyz')).unsupported).toBe('nested-subagent');
    });

    it('credential beats malformed', () => {
      expect(addAll([LR, 'oops'], cred).unsupported).toBe('credential');
      expect(addAll(cred, [LR, 'oops']).unsupported).toBe('credential');
    });
  });

  describe('malformed', () => {
    it.each([
      ['id of wrong type', {
        id: 5, name: 'adk_request_confirmation', args: {}
      }],
      ['data not an object', 'oops'],
      ['args a string', {
        id: 'c', name: 'adk_request_confirmation', args: 'x'
      }],
      ['hitl_parts not an array', {
        id: 'c', name: 'adk_request_confirmation', args: { toolConfirmation: { payload: { hitl_parts: 'x' } } }
      }],
      ['originalFunctionCall an array', {
        id: 'c', name: 'adk_request_confirmation', args: { originalFunctionCall: [] }
      }],
    ])('%s', (_n, data) => {
      const p = new Pause();

      expect(p.addPart(LR, data)).toBe(true);
      expect(p.unsupported).toBe('malformed');
      expect(p.empty()).toBe(false);
    });

    it('flags a long-running call with no data (fails closed)', () => {
      const p = new Pause();

      expect(p.addPart(LR, undefined)).toBe(true);
      expect(p.unsupported).toBe('malformed');
      expect(p.empty()).toBe(false);
    });

    it('is sticky', () => {
      const p = new Pause();

      p.addPart(LR, { id: 5, name: 'adk_request_confirmation' });
      p.addPart(...approval());
      expect(p.unsupported).toBe('malformed');
    });

    it('markMalformed flags the pause and is sticky', () => {
      const p = new Pause();

      p.markMalformed();
      expect(p.unsupported).toBe('malformed');
      expect(p.empty()).toBe(false);
      p.addPart(...approval());
      expect(p.unsupported).toBe('malformed');
      expect(addAll(cred).unsupported).toBe('credential');
      const c = addAll(cred);

      c.markMalformed();
      expect(c.unsupported).toBe('credential');
    });

    it('treats null fields like Go (zero value, not malformed)', () => {
      const p = new Pause();

      p.addPart(LR, null);
      expect(p.unsupported).toBe('');
      expect(p.empty()).toBe(true);
    });
  });
});

describe('validTaskId', () => {
  it('checks length and charset', () => {
    expect(validTaskId('a'.repeat(128))).toBe(true);
    expect(validTaskId('a'.repeat(129))).toBe(false);
    expect(validTaskId('')).toBe(false);
    expect(validTaskId('a b')).toBe(false);
    expect(validTaskId('call_1-a.b:c')).toBe(true);
    expect(validTaskId('a\n')).toBe(false);
  });
});

describe('validUuid', () => {
  it('accepts lowercase 8-4-4-4-12 only', () => {
    expect(validUuid('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(validUuid('0F8FAD5B-D9CB-469F-A165-70867728950E')).toBe(false);
    expect(validUuid('0f8fad5b-d9cb-469f-a165-70867728950')).toBe(false);
    expect(validUuid('0f8fad5bd9cb469fa16570867728950e0000')).toBe(false);
  });
});
