import { SSEParser, EventTooLargeError, MAX_EVENT_BYTES, readSSE } from '../utils/sse';
import { ReadableStream as NodeReadableStream } from 'stream/web';

describe('SSEParser', () => {
  it('joins data lines and splits events on blank lines', () => {
    const p = new SSEParser();

    expect(p.push('data: a\ndata: b\n\ndata: c\n\n')).toStrictEqual(['a\nb', 'c']);
  });

  it('handles chunks split mid-line and CRLF', () => {
    const p = new SSEParser();

    expect(p.push('da')).toStrictEqual([]);
    expect(p.push('ta: {"x"')).toStrictEqual([]);
    expect(p.push(':1}\r\n\r')).toStrictEqual([]);
    expect(p.push('\n')).toStrictEqual(['{"x":1}']);
  });

  it('ignores comments, other fields and stray blank lines', () => {
    const p = new SSEParser();

    expect(p.push(': keep-alive\n\nevent: message\nid: 7\ndata:x\n\n\n')).toStrictEqual(['x']);
  });

  it('returns a final event with no trailing blank line at end', () => {
    const p = new SSEParser();

    expect(p.push('data: last')).toStrictEqual([]);
    expect(p.end()).toStrictEqual(['last']);
  });

  it('rejects an oversized event, including one still on a single line', () => {
    expect(() => new SSEParser().push(`data: ${ 'x'.repeat(MAX_EVENT_BYTES + 1) }`)).toThrow(EventTooLargeError);
    const p = new SSEParser();
    const half = 'x'.repeat(MAX_EVENT_BYTES / 2 + 1);

    expect(() => p.push(`data: ${ half }\ndata: ${ half }\n`)).toThrow(EventTooLargeError);
  });
});

describe('readSSE', () => {
  it('reads events from a byte stream split across multibyte characters', async() => {
    const bytes = new TextEncoder().encode('data: héllo\n\ndata: wörld');
    const stream = new NodeReadableStream<Uint8Array>({
      start(c) {
        // split inside the 2-byte "é"
        c.enqueue(bytes.slice(0, 8));
        c.enqueue(bytes.slice(8));
        c.close();
      }
    });
    const out: string[] = [];

    for await (const d of readSSE(stream as unknown as ReadableStream<Uint8Array>)) {
      out.push(d);
    }
    expect(out).toStrictEqual(['héllo', 'wörld']);
  });
});
