// Fold streamed A2A events into the items shown for one agent turn.

import { A2AEvent } from './events';
import { formatResult } from './tools';

export interface TextItem {
  type: 'text';
  text: string;
  partial: boolean;
}

export interface ToolItem {
  type: 'tool';
  id: string;
  name: string;
  args: string;
  result?: string;
  isError?: boolean;
}

export type TurnItem = TextItem | ToolItem;

function argsText(args: unknown): string {
  if (args === undefined || args === null) {
    return '';
  }

  return JSON.stringify(args, null, 2);
}

/**
 * Apply one event to a turn's items, in place.
 *
 * - Partial chunks (kagent_adk_partial) append to the trailing partial text.
 * - A complete step replaces any trailing partial text (it repeats the full
 *   text), then adds its tool calls.
 * - Tool results attach to their call by id.
 * - artifact-update repeats the final text, so it is used only when the turn
 *   produced no text at all.
 */
export function applyEvent(items: TurnItem[], ev: A2AEvent): void {
  if (ev.role === 'user') {
    return; // echo of the user's own message
  }
  if (ev.kind === 'artifact-update') {
    if (!items.some((i) => i.type === 'text' && !i.partial)) {
      dropTrailingPartial(items);
      for (const t of ev.texts) {
        if (t.text) {
          items.push({
            type: 'text', text: t.text, partial: false
          });
        }
      }
    }

    return;
  }

  for (const t of ev.texts) {
    if (t.partial) {
      const last = items[items.length - 1];

      if (last && last.type === 'text' && last.partial) {
        last.text += t.text;
      } else {
        items.push({
          type: 'text', text: t.text, partial: true
        });
      }
    }
  }

  const complete = ev.texts.filter((t) => !t.partial && t.text);

  if (complete.length || ev.calls.length) {
    dropTrailingPartial(items);
  }
  for (const t of complete) {
    items.push({
      type: 'text', text: t.text, partial: false
    });
  }
  for (const c of ev.calls) {
    items.push({
      type: 'tool', id: c.id, name: c.name, args: argsText(c.args)
    });
  }
  for (const r of ev.results) {
    const { text, isError } = formatResult(r.response);
    const call = [...items].reverse().find((i): i is ToolItem => i.type === 'tool' && i.id === r.id && i.result === undefined);

    if (call) {
      call.result = text;
      call.isError = isError;
    } else {
      items.push({
        type: 'tool', id: r.id, name: r.name, args: '', result: text, isError
      });
    }
  }
}

function dropTrailingPartial(items: TurnItem[]) {
  while (items.length) {
    const last = items[items.length - 1];

    if (last.type === 'text' && last.partial) {
      items.pop();
    } else {
      break;
    }
  }
}
