// Tool call/result display formatting. Port of RANK-proxy-webapp
// internal/a2a/tools.go.

import { MAX_ARGS_BYTES, MAX_RESULT_BYTES, TRUNCATED_MARKER } from './limits';

const MAX_SUMMARY_CHARS = 60;
const MAX_SUMMARY_VALS = 3;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Cut s to at most maxBytes UTF-8 bytes on a code-point boundary and append the marker. */
export function truncate(s: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(s);

  if (bytes.length <= maxBytes) {
    return s;
  }
  let cut = maxBytes;

  while (cut > 0 && (bytes[cut] & 0xC0) === 0x80) {
    cut--;
  }

  return new TextDecoder().decode(bytes.subarray(0, cut)) + TRUNCATED_MARKER;
}

function pretty(v: unknown): string {
  return JSON.stringify(v, null, 2) ?? '';
}

/** Pretty-print args in full, uncapped. Empty or null gives ''. */
export function formatArgsFull(args: unknown): string {
  if (args === undefined || args === null) {
    return '';
  }

  return pretty(args);
}

/** Pretty-print args, capped at 8 KiB. */
export function formatArgs(args: unknown): string {
  return truncate(formatArgsFull(args), MAX_ARGS_BYTES);
}

/** Render a tool response as text, capped at 64 KiB: MCP {content,isError}
 *  text items, else {result}, else pretty JSON. */
export function formatResult(response: unknown): { text: string, isError: boolean } {
  if (response === undefined || response === null) {
    return { text: '', isError: false };
  }
  if (isObj(response)) {
    if (Array.isArray(response.content)) {
      const texts = response.content
        .filter((it: unknown) => isObj(it) && it.type === 'text')
        .map((it: Record<string, unknown>) => String(it.text ?? ''));

      return { text: truncate(texts.join('\n'), MAX_RESULT_BYTES), isError: response.isError === true };
    }
    if ('result' in response) {
      const r = response.result;

      return { text: truncate(typeof r === 'string' ? r : pretty(r), MAX_RESULT_BYTES), isError: false };
    }
  }

  return { text: truncate(pretty(response), MAX_RESULT_BYTES), isError: false };
}

/** Up to 3 top-level string/number arg values joined for the collapsed tool
 *  line, at most 60 characters. */
export function argsSummary(args: unknown): string {
  if (!isObj(args)) {
    return '';
  }
  const vals: string[] = [];

  for (const v of Object.values(args)) {
    if (vals.length >= MAX_SUMMARY_VALS) {
      break;
    }
    if (typeof v === 'string') {
      vals.push(v);
    } else if (typeof v === 'number') {
      vals.push(JSON.stringify(v));
    }
  }
  const chars = [...vals.join(', ')];

  return chars.length > MAX_SUMMARY_CHARS ? `${ chars.slice(0, MAX_SUMMARY_CHARS - 1).join('') }…` : chars.join('');
}
