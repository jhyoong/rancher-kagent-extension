// Checks the user's decision on a paused step and builds the body that
// resumes it. kagent approves any waiting item a decision leaves out and
// treats a stale decision as a new message, so the step is re-read from
// kagent and the decision validated against that, not against what the page
// showed. Port of the decision path of internal/web/chat.go in RANK-proxy-webapp.

import { KagentTarget } from './kagent';
import { getPaused, HistoryError } from './history';
import { Choice, decisionBody, validate } from './decide';
import { Pause, validTaskId } from './pause';
import { byteLen, MAX_MESSAGE_BYTES, MAX_QUESTIONS, MAX_REASON_BYTES } from './limits';
import { EXPIRED_MSG } from './check';
import { TurnItem } from './transcript';

export type ResumeRefusal = 'stale' | 'forbidden' | 'expired' | 'bad-request' | 'failed';

export const STALE_MSG = 'This request has already been decided or has changed. Reopen the conversation to see where it is.';
export const FORBIDDEN_MSG = "You don't have kagent access on this cluster";
export const REASON_TOO_LONG_MSG = 'Reason is too long';
export const BAD_REQUEST_MSG = "This decision doesn't fit the request. Check it and try again.";
export const HISTORY_FAILED_MSG = 'History unavailable';

type Refused = { refusal: ResumeRefusal; message: string };

function refuse(refusal: ResumeRefusal, message: string): Refused {
  return { refusal, message };
}

/** The shape checks the portal runs before reading kagent; null when fine. */
function shapeError(taskId: string, choices: Record<string, Choice>, answers: string[][] | null): Refused | null {
  if (!validTaskId(taskId) || Object.keys(choices).length === 0) {
    return refuse('bad-request', BAD_REQUEST_MSG);
  }
  for (const c of Object.values(choices)) {
    if (c.reason && byteLen(c.reason) > MAX_REASON_BYTES) {
      return refuse('bad-request', REASON_TOO_LONG_MSG);
    }
  }
  if (answers !== null) {
    if (answers.length === 0 || answers.length > MAX_QUESTIONS) {
      return refuse('bad-request', BAD_REQUEST_MSG);
    }
    let size = 0;

    for (const list of answers) {
      if (!Array.isArray(list) || list.length > MAX_QUESTIONS || !list.some((a) => a.trim() !== '')) {
        return refuse('bad-request', BAD_REQUEST_MSG);
      }
      size += list.reduce((n, a) => n + byteLen(a), 0);
    }
    if (size > MAX_MESSAGE_BYTES) {
      return refuse('bad-request', BAD_REQUEST_MSG);
    }
  }

  return null;
}

/**
 * Validates the decision on taskId (choices per item key; answers, one list
 * per question, or null) against what kagent says the task waits on now, and
 * builds the message/stream body that resumes it. Nothing is sent here.
 */
export async function prepareResume(
  t: KagentTarget, csrf: string, contextId: string, taskId: string,
  choices: Record<string, Choice>, answers: string[][] | null
): Promise<{ body: object; pause: Pause } | Refused> {
  const bad = shapeError(taskId, choices, answers);

  if (bad) {
    return bad;
  }

  let pause: Pause;

  try {
    pause = await getPaused(t, csrf, contextId, taskId);
  } catch (e) {
    switch (e instanceof HistoryError ? e.code : 'failed') {
    case 'not-found':
    case 'not-paused':
      return refuse('stale', STALE_MSG);
    case 'forbidden':
      return refuse('forbidden', FORBIDDEN_MSG);
    case 'expired':
      return refuse('expired', EXPIRED_MSG);
    default:
      return refuse('failed', HISTORY_FAILED_MSG);
    }
  }

  switch (validate(pause, choices, answers)) {
  case null:
    break;
  case 'keys-mismatch':
  case 'unsupported':
    return refuse('stale', STALE_MSG);
  default: // answers-mismatch, answers-and-reject
    return refuse('bad-request', BAD_REQUEST_MSG);
  }

  return { body: decisionBody(contextId, taskId, pause, choices, answers), pause };
}

/** The decided step as the transcript shows it: one approval or ask item per
 *  pause item, as kagent will read the decision. */
export function decidedItems(p: Pause, choices: Record<string, Choice>, answers: string[][] | null): TurnItem[] {
  return p.items.map((it): TurnItem => {
    const approved = !!choices[it.key]?.approve;

    if (it.kind === 'questions') {
      return {
        type:      'ask',
        questions: it.questions || [],
        subagent:  it.subagent || '',
        skipped:   !approved,
        ...(approved && answers ? { answers } : {}),
      };
    }

    return {
      type:     'approval',
      name:     it.name || '',
      args:     it.args || '',
      subagent: it.subagent || '',
      approved,
      reason:   approved ? '' : choices[it.key]?.reason || '',
    };
  });
}
