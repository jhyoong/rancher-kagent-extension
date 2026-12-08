import { A2AEvent } from '../utils/events';
import { applyEvent, TurnItem } from '../utils/transcript';

const ev = (over: Partial<A2AEvent>): A2AEvent => ({
  kind: 'status-update', taskId: 't', contextId: 'c', role: 'agent', state: 'working', final: false, texts: [], calls: [], results: [], confirmation: false, shape: '', ...over
});

describe('applyEvent', () => {
  it('appends partial chunks, then a complete step replaces them', () => {
    const items: TurnItem[] = [];

    applyEvent(items, ev({ texts: [{ text: 'Hel', partial: true }] }));
    applyEvent(items, ev({ texts: [{ text: 'lo', partial: true }] }));
    expect(items).toStrictEqual([{
      type: 'text', text: 'Hello', partial: true
    }]);

    applyEvent(items, ev({ texts: [{ text: 'Hello!', partial: false }] }));
    expect(items).toStrictEqual([{
      type: 'text', text: 'Hello!', partial: false
    }]);
  });

  it('ignores the user echo', () => {
    const items: TurnItem[] = [];

    applyEvent(items, ev({
      role: 'user', state: 'submitted', texts: [{ text: 'q', partial: false }]
    }));
    expect(items).toHaveLength(0);
  });

  it('pairs parallel tool results with their calls by id', () => {
    const items: TurnItem[] = [];

    applyEvent(items, ev({
      calls: [{
        id: 'a', name: 'x', args: { k: 1 }
      }, {
        id: 'b', name: 'y', args: null
      }]
    }));
    applyEvent(items, ev({
      results: [
        {
          id: 'b', name: 'y', response: { result: 'B' }
        },
        {
          id: 'a', name: 'x', response: { content: [{ type: 'text', text: 'A' }], isError: true }
        }
      ]
    }));
    expect(items).toStrictEqual([
      {
        type: 'tool', id: 'a', name: 'x', args: '{\n  "k": 1\n}', result: 'A', isError: true
      },
      {
        type: 'tool', id: 'b', name: 'y', args: '', result: 'B', isError: false
      },
    ]);
  });

  it('uses the artifact only when the turn has no complete text', () => {
    const items: TurnItem[] = [];

    applyEvent(items, ev({ texts: [{ text: 'Done', partial: false }] }));
    applyEvent(items, ev({ kind: 'artifact-update', texts: [{ text: 'Done', partial: false }] }));
    expect(items).toHaveLength(1);

    const empty: TurnItem[] = [{
      type: 'text', text: 'Do', partial: true
    }];

    applyEvent(empty, ev({ kind: 'artifact-update', texts: [{ text: 'Done', partial: false }] }));
    expect(empty).toStrictEqual([{
      type: 'text', text: 'Done', partial: false
    }]);
  });
});
