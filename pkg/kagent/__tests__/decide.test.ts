import {
  validate, decisionBody, parseDecision, outcome, RESUME_TEXT, BATCH_TEXT, Choice, Decision
} from '../utils/decide';
import { Pause, PauseItem } from '../utils/pause';

const tool = (key: string): PauseItem => ({
  key, confId: `c-${ key }`, kind: 'tool', name: 'delete_pod', args: '{}'
});
const qs = (key: string, n: number): PauseItem => ({
  key, confId: `c-${ key }`, kind: 'questions', questions: Array.from({ length: n }, (_, i) => ({ question: `q${ i }` }))
});

function pause(...items: PauseItem[]): Pause {
  const p = new Pause();

  p.items = items;

  return p;
}

interface Body { id: string; jsonrpc: string; method: string; params: { message: { messageId: string; parts: { data: Record<string, unknown>; text?: string }[] } & Record<string, unknown> } }

const yes: Choice = { approve: true };
const no: Choice = { approve: false };

describe('validate', () => {
  it('rejects an unsupported pause', () => {
    const p = pause(tool('t1'));

    p.unsupported = 'credential';
    expect(validate(p, { t1: yes }, null)).toBe('unsupported');
  });

  it('flags missing and extra keys', () => {
    const p = pause(tool('t1'), tool('t2'));

    expect(validate(p, { t1: yes }, null)).toBe('keys-mismatch');
    expect(validate(p, {
      t1: yes, t2: yes, t3: yes
    }, null)).toBe('keys-mismatch');
    expect(validate(p, { t1: yes, t3: yes }, null)).toBe('keys-mismatch');
  });

  it('requires one answer per question for an approved questions item', () => {
    const p = pause(qs('q', 2));

    expect(validate(p, { q: yes }, null)).toBe('answers-mismatch');
    expect(validate(p, { q: yes }, [['a']])).toBe('answers-mismatch');
    expect(validate(p, { q: yes }, [['a'], []])).toBeNull();
  });

  it('rejects answers with no approved questions item', () => {
    expect(validate(pause(tool('t1')), { t1: yes }, [['a']])).toBe('answers-mismatch');
    expect(validate(pause(qs('q', 1)), { q: no }, [['a']])).toBe('answers-mismatch');
  });

  it('rejects answers together with a rejected tool', () => {
    const p = pause(qs('q', 1), tool('t1'));

    expect(validate(p, { q: yes, t1: no }, [['a']])).toBe('answers-and-reject');
    expect(validate(p, { q: yes, t1: yes }, [['a']])).toBeNull();
  });

  it('accepts a valid batch and a rejected questions item', () => {
    expect(validate(pause(tool('t1'), tool('t2')), { t1: yes, t2: no }, null)).toBeNull();
    expect(validate(pause(qs('q', 1)), { q: no }, null)).toBeNull();
  });
});

describe('own keys only', () => {
  it('validate does not count inherited properties as choices', () => {
    // toString is inherited by every {}: it must not stand in for a choice.
    expect(validate(pause(tool('toString')), {}, null)).toBe('keys-mismatch');
    const choices: Record<string, Choice> = Object.create({ t2: yes });

    choices.t1 = yes;
    expect(validate(pause(tool('t1'), tool('t2')), choices, null)).toBe('keys-mismatch');
  });

  it('outcome does not read inherited decisions', () => {
    const d: Decision = { type: 'batch', decisions: Object.create({ toString: 'reject' }) };

    expect(outcome(d, 'toString')).toEqual({ approved: true, reason: '' });
    expect(outcome(d, 'constructor')).toEqual({ approved: true, reason: '' });
    const r: Decision = {
      type: 'batch', decisions: { k: 'reject' }, reasons: Object.create({ k: 'inherited' })
    };

    expect(outcome(r, 'k')).toEqual({ approved: false, reason: '' });
  });

  it('decisionBody keeps a __proto__ key', () => {
    const choices: Record<string, Choice> = Object.create(null);
    const PROTO = '__proto__'; // a variable: choices.__proto__ is lint's no-proto

    choices[PROTO] = { approve: false, reason: 'no' };
    choices.t1 = yes;
    const body = decisionBody('c', 't', pause(tool('__proto__'), tool('t1')), choices, null) as Body;
    const sent = JSON.parse(JSON.stringify(body)).params.message.parts[0].data;

    expect(Object.keys(sent.decisions)).toEqual(['__proto__', 't1']);
    expect(Object.getOwnPropertyDescriptor(sent.decisions, '__proto__')?.value).toBe('reject');
    expect(Object.getOwnPropertyDescriptor(sent.rejection_reasons, '__proto__')?.value).toBe('no');
  });

  it('parseDecision keeps a __proto__ key', () => {
    const d = parseDecision(JSON.parse('{"decision_type":"batch","decisions":{"__proto__":"reject"},"rejection_reasons":{"__proto__":"r"}}')) as Decision;

    expect(Object.keys(d.decisions || {})).toEqual(['__proto__']);
    expect(outcome(d, '__proto__')).toEqual({ approved: false, reason: 'r' });
  });
});

describe('decisionBody', () => {
  it('builds an answers body', () => {
    const body = decisionBody('ctx', 'task', pause(qs('q', 1)), { q: yes }, [['a']]) as Body;

    expect(body.jsonrpc).toBe('2.0');
    expect(body.method).toBe('message/stream');
    expect(typeof body.id).toBe('string');
    const { messageId, ...msg } = body.params.message;

    expect(messageId).toBeTruthy();
    expect(msg).toEqual({
      kind:      'message',
      contextId: 'ctx',
      taskId:    'task',
      role:      'user',
      parts:     [
        {
          kind: 'data', metadata: {}, data: { decision_type: 'approve', ask_user_answers: [{ answer: ['a'] }] }
        },
        { kind: 'text', text: RESUME_TEXT }
      ]
    });
    expect(RESUME_TEXT).toBe('Answered questions');
  });

  it('builds a batch body with reasons only for rejected items', () => {
    const p = pause(tool('t1'), tool('t2'), tool('t3'));
    const body = decisionBody('c', 't', p, {
      t1: { approve: true, reason: 'ignored' }, t2: { approve: false, reason: 'no' }, t3: yes
    }, null) as Body;
    const parts = body.params.message.parts;

    expect(parts[0].data).toEqual({
      decision_type: 'batch',
      decisions:     {
        t1: 'approve', t2: 'reject', t3: 'approve'
      },
      rejection_reasons: { t2: 'no' }
    });
    expect(parts[1]).toEqual({ kind: 'text', text: BATCH_TEXT });
    expect(BATCH_TEXT).toBe('Decided tool approvals');
  });

  it('builds a batch with a rejected questions item and an approved tool', () => {
    const body = decisionBody('c', 't', pause(qs('q', 1), tool('t')), { q: no, t: yes }, null) as Body;

    expect(body.params.message.parts[0].data).toEqual({ decision_type: 'batch', decisions: { q: 'reject', t: 'approve' } });
  });

  it('omits rejection_reasons when there are none', () => {
    const body = decisionBody('c', 't', pause(tool('t1'), tool('t2')), { t1: yes, t2: no }, null) as Body;

    expect('rejection_reasons' in body.params.message.parts[0].data).toBe(false);
  });

  it('uses fresh ids', () => {
    const a = decisionBody('c', 't', pause(tool('t1')), { t1: yes }, null) as Body;
    const b = decisionBody('c', 't', pause(tool('t1')), { t1: yes }, null) as Body;

    expect(a.id).not.toBe(b.id);
    expect(a.params.message.messageId).not.toBe(b.params.message.messageId);
  });
});

describe('parseDecision / outcome', () => {
  it('returns null for non-decision data', () => {
    expect(parseDecision({ foo: 1 })).toBeNull();
    expect(parseDecision(null)).toBeNull();
    expect(parseDecision('x')).toBeNull();
    expect(parseDecision({ decision_type: 3 })).toBeNull();
  });

  it('parses answers, decisions and reasons', () => {
    const d = parseDecision({
      decision_type: 'batch', ask_user_answers: [{ answer: ['a'] }, {}], decisions: { t: 'reject' }, rejection_reasons: { t: 'r' }
    }) as Decision;

    expect(d.type).toBe('batch');
    expect(d.answers).toEqual([['a'], []]);
    expect(d.decisions).toEqual({ t: 'reject' });
    expect(d.reasons).toEqual({ t: 'r' });
  });

  it('leaves answers undefined without ask_user_answers; an empty answer is []', () => {
    expect((parseDecision({ decision_type: 'reject' }) as Decision).answers).toBeUndefined();
    expect((parseDecision({ decision_type: 'approve', ask_user_answers: [{ answer: [] }] }) as Decision).answers).toEqual([[]]);
  });

  it('outcome: reject, approve, batch', () => {
    expect(outcome(parseDecision({ decision_type: 'reject', rejection_reason: 'bad' }) as Decision, 'k')).toEqual({ approved: false, reason: 'bad' });
    expect(outcome(parseDecision({ decision_type: 'approve' }) as Decision, 'k')).toEqual({ approved: true, reason: '' });
    const b = parseDecision({
      decision_type: 'batch', decisions: { a: 'reject' }, rejection_reasons: { a: 'why' }
    }) as Decision;

    expect(outcome(b, 'a')).toEqual({ approved: false, reason: 'why' });
    expect(outcome(b, 'missing')).toEqual({ approved: true, reason: '' });
  });
});
