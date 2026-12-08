/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion, no-undef */
import {
  normalise, pausedStep, Transcript, NOTICE_CANT_SHOW, NOTICE_UNANSWERED, NOTICE_UNFINISHED
} from '../utils/normalise';
import { Turn, TurnItem } from '../utils/transcript';

// Port of internal/history/normalise_test.go in RANK-proxy-webapp.

const now = Date.UTC(2026, 10, 20, 12, 0, 0);
const maxMs = 30 * 60_000;

// docTask is the task from docs/kagent-chat-via-rancher.md section 4, with
// the elided data bodies filled in.
function docTask(state: string, ts: string): string {
  return `{"id":"4cec67da","contextId":"0891727d","kind":"task",
 "status":{"state":"${ state }","timestamp":"${ ts }"},
 "metadata":{"kagent_invocation_id":"e-16c16ec7","kagent_user_id":"u"},
 "history":[
   {"role":"user","messageId":"0f95ea83","parts":[{"kind":"text","text":"list pods"}]},
   {"role":"user","messageId":"0f95ea83","parts":[{"kind":"text","text":"list pods"}]},
   {"role":"agent","messageId":"a1","metadata":{"kagent_adk_partial":false},
    "parts":[{"kind":"text","text":"Let me check..."},{"kind":"data","metadata":{"kagent_type":"function_call"},
      "data":{"id":"call_1","name":"k8s_get_resources","args":{"resource_type":"pods","namespace":"default"}}}]},
   {"role":"agent","parts":[{"kind":"data","metadata":{"kagent_type":"function_response"},
      "data":{"id":"call_1","name":"k8s_get_resources","response":{"content":[{"type":"text","text":"pod/a Running"}],"isError":false}}}]},
   {"role":"agent","parts":[{"kind":"text","text":"Final answer ..."}]}],
 "artifacts":[{"artifactId":"x","parts":[{"kind":"text","text":"Final answer ..."}]}]}`;
}

const doneTS = '2026-11-20T11:34:22.391479+00:00';

function norm(...tasks: string[]): Transcript {
  return normalise(JSON.parse(`[${ tasks.join(',') }]`), now, maxMs);
}

function lastItem(tu: Turn): TurnItem {
  return tu.items[tu.items.length - 1];
}

const iso = (ms: number) => new Date(ms).toISOString();

describe('normalise', () => {
  it('doc sample: user text on the turn, repeated messageId skipped, call and result paired', () => {
    const tr = norm(docTask('completed', doneTS));

    expect(tr.turns).toHaveLength(1);
    expect(tr.running).toBe(false);
    expect(tr.pending).toBeUndefined();
    const tu = tr.turns[0];

    expect(tu.user).toBe('list pods');
    expect(tu.state).toBe('completed');
    expect(tu.items).toHaveLength(3);
    expect(tu.items[0]).toStrictEqual({
      type: 'text', text: 'Let me check...', partial: false
    });
    const it = tu.items[1] as any;

    expect(it.type).toBe('tool');
    expect(it.id).toBe('call_1');
    expect(it.name).toBe('k8s_get_resources');
    expect(it.result).toBe('pod/a Running');
    expect(it.isError).toBe(false);
    expect(it.summary).toBe('pods, default');
    expect(it.args).toContain('"namespace": "default"');
    expect(tu.items[2]).toStrictEqual({
      type: 'text', text: 'Final answer ...', partial: false
    });
    expect(JSON.stringify(tr).split('list pods')).toHaveLength(2);
  });

  it('artifact text is used only when there is no text', () => {
    const task = `{"status":{"state":"completed","timestamp":"${ doneTS }"},
     "history":[{"role":"user","messageId":"u","parts":[{"kind":"text","text":"hi"}]}],
     "artifacts":[{"parts":[{"kind":"text","text":"Hello "}]},{"parts":[{"kind":"text","text":"there"}]}]}`;
    const tr = norm(task);

    expect(tr.turns[0].items).toStrictEqual([{
      type: 'text', text: 'Hello there', partial: false
    }]);
  });

  it('an unfinished last task within maxMs is running', () => {
    const tr = norm(docTask('completed', doneTS), docTask('working', iso(now - 60_000)));

    expect(tr.running).toBe(true);
    for (const tu of tr.turns) {
      expect(tu.items.filter((i) => i.type === 'notice')).toStrictEqual([]);
    }
  });

  it('an older unfinished last task gets NOTICE_UNFINISHED', () => {
    const tr = norm(docTask('working', iso(now - 31 * 60_000)));

    expect(tr.running).toBe(false);
    expect(lastItem(tr.turns[0])).toStrictEqual({ type: 'notice', text: NOTICE_UNFINISHED });
  });

  it('an unparseable timestamp is not running', () => {
    const tr = norm(docTask('working', 'yesterday'));

    expect(tr.running).toBe(false);
    expect(lastItem(tr.turns[0])).toStrictEqual({ type: 'notice', text: NOTICE_UNFINISHED });
  });

  it('an unfinished earlier task gets NOTICE_UNFINISHED even if recent', () => {
    const tr = norm(docTask('submitted', iso(now - 60_000)), docTask('completed', doneTS));

    expect(tr.running).toBe(false);
    expect(lastItem(tr.turns[0])).toStrictEqual({ type: 'notice', text: NOTICE_UNFINISHED });
    expect(lastItem(tr.turns[1]).type).not.toBe('notice');
  });

  it('input-required last task without a pause gets NOTICE_CANT_SHOW', () => {
    const tr = norm(docTask('input-required', doneTS));

    expect(lastItem(tr.turns[0])).toStrictEqual({ type: 'notice', text: NOTICE_CANT_SHOW });
    expect(tr.pending).toBeUndefined();
    expect(NOTICE_CANT_SHOW).toBe("The agent is waiting on something this page can't show. Open it in kagent's UI.");
  });

  it('an orphan result becomes its own tool item', () => {
    const task = `{"status":{"state":"completed","timestamp":"${ doneTS }"},
     "history":[{"role":"user","messageId":"u","parts":[{"kind":"text","text":"hi"}]},
      {"role":"agent","parts":[{"kind":"data","metadata":{"kagent_type":"function_response"},
        "data":{"id":"call_9","name":"helm_list","response":{"content":[{"type":"text","text":"boom"}],"isError":true}}}]},
      {"role":"agent","parts":[{"kind":"text","text":"done"}]}]}`;
    const items = norm(task).turns[0].items;

    expect(items).toHaveLength(2);
    expect(items[0]).toStrictEqual({
      type: 'tool', id: 'call_9', name: 'helm_list', args: '', summary: '', result: 'boom', isError: true
    });
  });

  it('thought parts are skipped', () => {
    const task = `{"status":{"state":"completed","timestamp":"${ doneTS }"},
     "history":[{"role":"user","messageId":"u","parts":[{"kind":"text","text":"hi"}]},
      {"role":"agent","parts":[{"kind":"text","text":"secret thinking","metadata":{"kagent_thought":true}},
       {"kind":"text","text":"more","metadata":{"adk_thought":true}},
       {"kind":"text","text":"visible","metadata":{"kagent_thought":false}}]}]}`;
    const items = norm(task).turns[0].items;

    expect(items).toStrictEqual([{
      type: 'text', text: 'visible', partial: false
    }]);
  });

  it('a huge result is truncated', () => {
    const big = 'x'.repeat(3 << 20);
    const resp = JSON.stringify({ content: [{ type: 'text', text: big }] });
    const task = `{"status":{"state":"completed","timestamp":"${ doneTS }"},
     "history":[{"role":"user","messageId":"u","parts":[{"kind":"text","text":"hi"}]},
      {"role":"agent","parts":[{"kind":"data","metadata":{"kagent_type":"function_call"},"data":{"id":"c1","name":"t","args":{}}}]},
      {"role":"agent","parts":[{"kind":"data","metadata":{"kagent_type":"function_response"},"data":{"id":"c1","name":"t","response":${ resp }}}]}]}`;
    const it = norm(task).turns[0].items[0] as any;

    expect(it.result.length).toBeLessThanOrEqual((64 << 10) + 64);
    expect(it.result.endsWith('\n… (truncated)')).toBe(true);
  });

  it('not an array throws; null is empty', () => {
    expect(() => normalise({ not: 'array' }, now, maxMs)).toThrow();
    expect(normalise(null, now, maxMs)).toStrictEqual({ turns: [], running: false });
  });
});

// askTask is a task paused on (or resumed from) an ask_user question, shaped
// as kagent stores it: while input-required, the confirmation is only in the
// status message; once answered, it is in the history, followed by the user's
// decision.
function askTask(answered: boolean): string {
  const conf = `{"kind":"data","metadata":{"kagent_type":"function_call","kagent_is_long_running":true},
   "data":{"name":"adk_request_confirmation","id":"adk-conf-1","args":{
    "originalFunctionCall":{"name":"ask_user","id":"call_ask","args":{"questions":[
     {"question":"Which env?","choices":["dev","prod"]},{"question":"Why?"}]}},
    "toolConfirmation":{"confirmed":false}}}}`;
  const head = `{"id":"T1","contextId":"S1","kind":"task",`;
  const hist = `{"role":"user","messageId":"u1","parts":[{"kind":"text","text":"deploy it"}]},
   {"role":"agent","messageId":"a1","parts":[{"kind":"data","metadata":{"kagent_type":"function_call"},
     "data":{"id":"call_ask","name":"ask_user","args":{"questions":[]}}}]},
   {"role":"agent","messageId":"a2","parts":[{"kind":"data","metadata":{"kagent_type":"function_response"},
     "data":{"id":"call_ask","name":"ask_user","response":{"status":"pending"}}}]}`;

  if (!answered) {
    return `${ head }"status":{"state":"input-required","timestamp":"${ doneTS }",
     "message":{"role":"agent","messageId":"c1","parts":[${ conf }]}},"history":[${ hist }]}`;
  }

  return `${ head }"status":{"state":"completed","timestamp":"${ doneTS }"},"history":[${ hist },
   {"role":"agent","messageId":"c1","parts":[${ conf }]},
   {"role":"user","messageId":"d1","parts":[{"kind":"data","data":{"decision_type":"approve",
     "ask_user_answers":[{"answer":["prod"]},{"answer":["because"]}]}},{"kind":"text","text":"Answered questions"}]},
   {"role":"agent","messageId":"a3","parts":[{"kind":"data","metadata":{"kagent_type":"function_response"},
     "data":{"id":"call_ask","name":"ask_user","response":{"result":"ok"}}}]},
   {"role":"agent","messageId":"a4","parts":[{"kind":"text","text":"Deploying to prod."}]}]}`;
}

const approvalPart = `{"kind":"data","metadata":{"kagent_type":"function_call","kagent_is_long_running":true},
"data":{"name":"adk_request_confirmation","id":"conf-del","args":{
 "originalFunctionCall":{"name":"delete_pod","id":"call_del","args":{"name":"web-1","namespace":"prod"}},
 "toolConfirmation":{"confirmed":false,"payload":null}}}}`;

const askPart = `{"kind":"data","metadata":{"kagent_type":"function_call","kagent_is_long_running":true},
"data":{"name":"adk_request_confirmation","id":"adk-conf-1","args":{
 "originalFunctionCall":{"name":"ask_user","id":"call_ask","args":{"questions":[
  {"question":"Which env?","choices":["dev","prod"]}]}},
 "toolConfirmation":{"confirmed":false}}}}`;

const nestedPart = `{"kind":"data","metadata":{"kagent_type":"function_call","kagent_is_long_running":true},
"data":{"name":"adk_request_confirmation","id":"conf-sub","args":{
 "originalFunctionCall":{"name":"ops__NS__k8s_agent","id":"call_outer","args":{}},
 "toolConfirmation":{"confirmed":false,"payload":{"subagent_name":"k8s_agent","hitl_parts":[
   {"originalFunctionCall":{"name":"a__NS__b","id":"in_1","args":{}}}]}}}}}`;

// pausedTask is a task paused on the given confirmation parts.
function pausedTask(...parts: string[]): string {
  return `{"id":"t1","contextId":"s1","kind":"task","status":{"state":"input-required","timestamp":"${ doneTS }",
   "message":{"role":"agent","messageId":"c1","parts":[${ parts.join(',') }]}},
   "history":[{"role":"user","messageId":"u1","parts":[{"kind":"text","text":"go"}]}]}`;
}

// decidedTask has the confirmations twice (as Python records them), then the
// user's decision data part.
function decidedTask(decision: string, ...parts: string[]): string {
  const conf = parts.join(',');

  return `{"id":"t1","contextId":"s1","kind":"task","status":{"state":"completed","timestamp":"${ doneTS }"},
   "history":[{"role":"user","messageId":"u1","parts":[{"kind":"text","text":"go"}]},
    {"role":"agent","messageId":"c1","parts":[${ conf }]},
    {"role":"agent","messageId":"c2","parts":[${ conf }]},
    {"role":"user","messageId":"d1","parts":[{"kind":"data","data":${ decision }},{"kind":"text","text":"Decided"}]}]}`;
}

describe('normalise HITL', () => {
  it('an input-required last task with a pause is pending', () => {
    const tr = norm(askTask(false));

    expect(tr.running).toBe(false);
    expect(tr.pending?.taskId).toBe('T1');
    const p = tr.pending!.pause;

    expect(p.items).toHaveLength(1);
    const q = p.items[0];

    expect(q.key).toBe('call_ask');
    expect(q.confId).toBe('adk-conf-1');
    expect(q.kind).toBe('questions');
    expect(q.questions).toHaveLength(2);
    expect(q.questions![0].choices![1]).toBe('prod');
    const tu = tr.turns[0];

    expect(tu.user).toBe('deploy it');
    for (const it of tu.items as any[]) {
      expect(it.type).not.toBe('notice');
      expect(it.type).not.toBe('ask');
      expect(it.result ?? '').toBe('');
    }
  });

  it('an answered ask becomes an ask item with answers', () => {
    const tr = norm(askTask(true));

    expect(tr.pending).toBeUndefined();
    const tu = tr.turns[0];

    expect(tu.user).toBe('deploy it');
    expect(tu.items).toHaveLength(3);
    const tool = tu.items[0] as any;

    expect(tool.type).toBe('tool');
    expect(tool.name).toBe('ask_user');
    expect(tool.result).toBe('ok');
    const ask = tu.items[1] as any;

    expect(ask.type).toBe('ask');
    expect(ask.questions).toHaveLength(2);
    expect(ask.skipped).toBe(false);
    expect(ask.subagent).toBe('');
    expect(ask.answers).toStrictEqual([['prod'], ['because']]);
    expect(tu.items[2]).toStrictEqual({
      type: 'text', text: 'Deploying to prod.', partial: false
    });
  });

  it('an earlier input-required task gets NOTICE_UNANSWERED', () => {
    const tr = norm(askTask(false), docTask('completed', doneTS));

    expect(tr.pending).toBeUndefined();
    expect(lastItem(tr.turns[0])).toStrictEqual({ type: 'notice', text: NOTICE_UNANSWERED });
  });

  it('a rejected ask is skipped without answers', () => {
    const task = askTask(true).replace(`"decision_type":"approve",
     "ask_user_answers":[{"answer":["prod"]},{"answer":["because"]}]`, '"decision_type":"reject","rejection_reason":"skipped"');
    const it = norm(task).turns[0].items[1] as any;

    expect(it.type).toBe('ask');
    expect(it.skipped).toBe(true);
    expect(it.answers).toBeUndefined();
  });

  it('pending approval leaves the turn empty', () => {
    const tr = norm(pausedTask(approvalPart));

    expect(tr.pending?.taskId).toBe('t1');
    expect(tr.pending!.pause.keys()).toStrictEqual(['call_del']);
    expect(tr.turns[0].items).toStrictEqual([]);
  });

  it('pending mixed keeps order', () => {
    const tr = norm(pausedTask(askPart, approvalPart));

    expect(tr.pending!.pause.keys()).toStrictEqual(['call_ask', 'call_del']);
  });

  it('pending unsupported is still pending', () => {
    const tr = norm(pausedTask(nestedPart));

    expect(tr.pending?.pause.unsupported).toBe('nested-subagent');
  });

  it('pending args are not truncated', () => {
    const big = 'x'.repeat(200 << 10);
    const tr = norm(pausedTask(approvalPart.replace('"web-1"', `"${ big }"`)));

    expect(tr.pending!.pause.items[0].args).toContain(big);
  });

  it('a rejected approval becomes an approval item with the reason', () => {
    const tr = norm(decidedTask('{"decision_type":"batch","decisions":{"call_del":"reject"},"rejection_reasons":{"call_del":"prod"}}', approvalPart));
    const items = tr.turns[0].items;

    expect(items).toHaveLength(1);
    const it = items[0] as any;

    expect(it.type).toBe('approval');
    expect(it.name).toBe('delete_pod');
    expect(it.approved).toBe(false);
    expect(it.reason).toBe('prod');
    expect(it.subagent).toBe('');
    expect(it.args).toContain('"namespace": "prod"');
  });

  it('answers approve both the ask and the tool', () => {
    const tr = norm(decidedTask('{"decision_type":"approve","ask_user_answers":[{"answer":["prod"]}]}', askPart, approvalPart));
    const items = tr.turns[0].items as any[];

    expect(items).toHaveLength(2);
    expect(items[0].type).toBe('ask');
    expect(items[0].skipped).toBe(false);
    expect(items[0].answers).toStrictEqual([['prod']]);
    expect(items[1].type).toBe('approval');
    expect(items[1].approved).toBe(true);
    expect(items[1].reason).toBe('');
  });

  it('decided credential or malformed parts make no decided items', () => {
    const cred = `{"kind":"data","metadata":{"kagent_type":"function_call","kagent_is_long_running":true},
"data":{"name":"adk_request_credential","id":"cred-1","args":{}}}`;
    const malformed = approvalPart.replace('"id":"conf-del"', '"id":5');

    for (const part of [cred, malformed]) {
      const tr = norm(decidedTask('{"decision_type":"approve"}', part));

      for (const it of tr.turns[0].items) {
        expect(['approval', 'ask']).not.toContain(it.type);
      }
    }
  });
});

describe('pausedStep', () => {
  it('reads the status message parts', () => {
    const p = pausedStep(JSON.parse(pausedTask(approvalPart)));

    expect(p?.keys()).toStrictEqual(['call_del']);
  });

  it('null without a message or confirmation parts', () => {
    expect(pausedStep(JSON.parse(docTask('input-required', doneTS)))).toBeNull();
    expect(pausedStep(null)).toBeNull();
  });
});
