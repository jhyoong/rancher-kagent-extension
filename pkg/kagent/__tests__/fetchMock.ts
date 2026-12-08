/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion, no-undef */
import { ReadableStream } from 'stream/web';
import { TextEncoder } from 'util';

// Replaces global.fetch with a queue of canned responses and records requests.

export interface MockResponse {
  status?: number;
  /** string is sent as is; anything else is JSON-encoded */
  body?: unknown;
  headers?: Record<string, string>;
}

export interface RecordedRequest {
  url: string;
  init: RequestInit;
}

export function mockFetch(responses: MockResponse[]): { calls: RecordedRequest[] } {
  const queue = [...responses];
  const calls: RecordedRequest[] = [];

  (global as any).fetch = jest.fn(async(url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const next = queue.shift();

    if (!next) {
      throw new TypeError('fetchMock: no response queued');
    }
    const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? '');

    const status = next.status ?? 200;
    const headers = Object.fromEntries(Object.entries(next.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));

    // jsdom has no Response; this is the part of it the client uses.
    return {
      ok:      status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
      text:    async() => text,
      json:    async() => JSON.parse(text),
      body:    new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(text));
          c.close();
        }
      }),
    };
  });

  return { calls };
}
