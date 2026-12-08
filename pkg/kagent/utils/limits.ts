// Size and time limits, from the portal's config.go and web/chat.go.

export const MAX_MESSAGE_BYTES = 8192;
export const MAX_REPLY_MS = 30 * 60_000;
export const IDLE_MS = 10 * 60_000;
export const MAX_REASON_BYTES = 1000;
export const MAX_PAUSE_ITEMS = 50;
export const MAX_QUESTIONS = 50;
export const MAX_CONVERSATIONS = 50;
export const MAX_ARGS_BYTES = 8 << 10;
export const MAX_RESULT_BYTES = 64 << 10;
export const TRUNCATED_MARKER = '\n… (truncated)';

const encoder = new TextEncoder();

/** Length of s in UTF-8 bytes. */
export function byteLen(s: string): number {
  return encoder.encode(s).length;
}
