// Incremental Server-Sent Events parser. Feeds decoded text in, gets the
// joined `data:` payload of each complete event out. Port of the reader in
// RANK-proxy-webapp internal/a2a/events.go.

export const MAX_EVENT_BYTES = 1 << 20; // 1 MiB, same cap as the portal

export class EventTooLargeError extends Error {
  constructor() {
    super(`SSE event exceeds ${ MAX_EVENT_BYTES } bytes`);
    this.name = 'EventTooLargeError';
  }
}

export class SSEParser {
  private buf = '';
  private data: string[] = [];
  private size = 0;

  /** Add a chunk of text; returns the data payloads of events completed by it. */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let nl: number;

    while ((nl = this.buf.indexOf('\n')) >= 0) {
      let line = this.buf.slice(0, nl);

      this.buf = this.buf.slice(nl + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.line(line, out);
    }

    // A line still waiting for its newline counts toward the cap too, so an
    // endless line cannot exhaust memory.
    if (this.size + this.buf.length > MAX_EVENT_BYTES) {
      throw new EventTooLargeError();
    }

    return out;
  }

  /** Call at end of stream; returns a final event that had no trailing blank line. */
  end(): string[] {
    const out: string[] = [];

    if (this.buf) {
      this.line(this.buf.replace(/\r$/, ''), out);
      this.buf = '';
    }
    if (this.data.length) {
      out.push(this.data.join('\n'));
      this.data = [];
      this.size = 0;
    }

    return out;
  }

  private line(line: string, out: string[]) {
    if (line === '') {
      if (this.data.length) {
        out.push(this.data.join('\n'));
        this.data = [];
        this.size = 0;
      }

      return;
    }
    if (line.startsWith(':')) {
      return; // comment / keep-alive
    }
    const colon = line.indexOf(':');
    const name = colon < 0 ? line : line.slice(0, colon);

    if (name !== 'data') {
      return;
    }
    let val = colon < 0 ? '' : line.slice(colon + 1);

    if (val.startsWith(' ')) {
      val = val.slice(1);
    }
    this.size += val.length + 1;
    if (this.size > MAX_EVENT_BYTES) {
      throw new EventTooLargeError();
    }
    this.data.push(val);
  }
}

/** Read a fetch response body as a sequence of SSE data payloads. */
export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SSEParser();

  try {
    for (;;) {
      const { value, done } = await reader.read();

      if (done) {
        break;
      }
      yield * parser.push(decoder.decode(value, { stream: true }));
    }
    yield * parser.push(decoder.decode());
    yield * parser.end();
  } finally {
    reader.releaseLock();
  }
}
