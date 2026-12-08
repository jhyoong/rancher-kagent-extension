// The user's human-in-the-loop decision: validated against the waiting pause
// and built into the message/stream body that resumes the task. kagent
// approves any waiting item a decision leaves out, so validate must be exact.
// Port of internal/a2a/decide.go and ask.go in RANK-proxy-webapp.

import { newId } from './kagent';
import { Pause } from './pause';

export const RESUME_TEXT = 'Answered questions';
export const BATCH_TEXT = 'Decided tool approvals';

/** The user's decision on one pause item. reason applies only when rejected. */
export interface Choice {
  approve: boolean;
  reason?: string;
}

export type DecideError = 'unsupported' | 'keys-mismatch' | 'answers-mismatch' | 'answers-and-reject';

/** answers: null means no answers (distinct from an empty list). */
export function validate(p: Pause, choices: Record<string, Choice>, answers: string[][] | null): DecideError | null {
  if (p.unsupported !== '') {
    return 'unsupported';
  }
  // Own keys only: an inherited property (toString) is not a choice.
  if (Object.keys(choices).length !== p.items.length) {
    return 'keys-mismatch';
  }
  for (const k of p.keys()) {
    if (!Object.prototype.hasOwnProperty.call(choices, k)) {
      return 'keys-mismatch';
    }
  }

  let answered = false;

  for (const it of p.items) {
    if (it.kind !== 'questions' || !choices[it.key].approve) {
      continue;
    }
    answered = true;
    if (answers === null || answers.length !== (it.questions || []).length) {
      return 'answers-mismatch';
    }
  }
  if (!answered) {
    return answers !== null ? 'answers-mismatch' : null;
  }
  for (const it of p.items) {
    if (it.kind === 'tool' && !choices[it.key].approve) {
      return 'answers-and-reject';
    }
  }

  return null;
}

function decisionRequest(contextId: string, taskId: string, text: string, decision: object): object {
  return {
    jsonrpc: '2.0',
    id:      newId(),
    method:  'message/stream',
    params:  {
      message: {
        kind:      'message',
        messageId: newId(),
        contextId,
        taskId,
        role:      'user',
        parts:     [
          // No kagent_type metadata: kagent reads this as a decision, not a tool part.
          {
            kind: 'data', metadata: {}, data: decision
          },
          { kind: 'text', text }
        ]
      }
    }
  };
}

/** Builds the message/stream body that resumes taskId. Call only after validate succeeds. Reasons on approved items are dropped. */
export function decisionBody(contextId: string, taskId: string, p: Pause, choices: Record<string, Choice>, answers: string[][] | null): object {
  if (answers !== null) {
    return decisionRequest(contextId, taskId, RESUME_TEXT, {
      decision_type:    'approve',
      ask_user_answers: answers.map((a) => ({ answer: a || [] }))
    });
  }

  // No prototype: a "__proto__" key is an own key and is serialised (on {}
  // it would be dropped, and kagent approves a key the decision leaves out).
  const decisions: Record<string, string> = Object.create(null);
  const reasons: Record<string, string> = Object.create(null);

  for (const k of p.keys()) {
    const c = choices[k];

    if (c.approve) {
      decisions[k] = 'approve';
      continue;
    }
    decisions[k] = 'reject';
    if (c.reason) {
      reasons[k] = c.reason;
    }
  }

  const d: Record<string, unknown> = { decision_type: 'batch', decisions };

  if (Object.keys(reasons).length > 0) {
    d.rejection_reasons = reasons;
  }

  return decisionRequest(contextId, taskId, BATCH_TEXT, d);
}

export interface Decision {
  type: string;
  answers?: string[][];
  decisions?: Record<string, string>;
  reasons?: Record<string, string>;
  reason?: string;
}

function strMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return undefined;
  }
  const out: Record<string, string> = Object.create(null);

  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string') {
      out[k] = x;
    }
  }

  return out;
}

/** Reads a decision data part (one with a decision_type), or null for any other part. */
export function parseDecision(data: unknown): Decision | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const d = data as Record<string, unknown>;

  if (typeof d.decision_type !== 'string') {
    return null;
  }

  const out: Decision = { type: d.decision_type };

  if (Array.isArray(d.ask_user_answers)) {
    out.answers = d.ask_user_answers.map((a) => {
      const ans = a && typeof a === 'object' ? (a as Record<string, unknown>).answer : undefined;

      return Array.isArray(ans) ? ans.filter((s): s is string => typeof s === 'string') : [];
    });
  }
  const decisions = strMap(d.decisions);
  const reasons = strMap(d.rejection_reasons);

  if (decisions) {
    out.decisions = decisions;
  }
  if (reasons) {
    out.reasons = reasons;
  }
  if (typeof d.rejection_reason === 'string') {
    out.reason = d.rejection_reason;
  }

  return out;
}

/** m[key] if it is m's own property, else undefined. */
function own(m: Record<string, string> | undefined, key: string): string | undefined {
  return m && Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined;
}

/** What the decision means for the item with this key, as kagent reads it: a missing key in a batch counts as approved. */
export function outcome(d: Decision, key: string): { approved: boolean; reason: string } {
  switch (d.type) {
  case 'reject':
    return { approved: false, reason: d.reason || '' };
  case 'batch':
    if (own(d.decisions, key) === 'reject') {
      return { approved: false, reason: own(d.reasons, key) || '' };
    }
  }

  return { approved: true, reason: '' };
}
