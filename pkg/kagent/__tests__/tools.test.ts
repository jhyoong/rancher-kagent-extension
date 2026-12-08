import { MAX_RESULT_BYTES, TRUNCATED_MARKER, byteLen } from '../utils/limits';
import {
  argsSummary, formatArgs, formatArgsFull, formatResult, truncate
} from '../utils/tools';

describe('formatArgs', () => {
  it('handles empty, pretty-prints and caps', () => {
    expect(formatArgs(undefined)).toBe('');
    expect(formatArgs(null)).toBe('');
    expect(formatArgs({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatArgs({ s: 'x'.repeat(9000) }).endsWith(TRUNCATED_MARKER)).toBe(true);
  });

  it('formatArgsFull does not cap', () => {
    expect(formatArgsFull({ s: 'x'.repeat(9000) }).endsWith(TRUNCATED_MARKER)).toBe(false);
    expect(formatArgsFull(undefined)).toBe('');
  });
});

describe('truncate', () => {
  it('leaves short strings and cuts on a code-point boundary', () => {
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('éé', 3)).toBe(`é${ TRUNCATED_MARKER }`);
    expect(truncate('a😀', 3)).toBe(`a${ TRUNCATED_MARKER }`);
  });
});

describe('formatResult', () => {
  it('renders MCP content, result and raw JSON', () => {
    expect(formatResult({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }], isError: true })).toStrictEqual({ text: 'a\nb', isError: true });
    expect(formatResult({ result: 'ok' })).toStrictEqual({ text: 'ok', isError: false });
    expect(formatResult({ result: { n: 1 } }).text).toBe('{\n  "n": 1\n}');
    expect(formatResult({ x: 1 }).text).toBe('{\n  "x": 1\n}');
    expect(formatResult(null)).toStrictEqual({ text: '', isError: false });
  });

  it('truncates at 64 KiB on a char boundary', () => {
    const r = formatResult({ result: 'é'.repeat(40000) }).text;

    expect(r.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(byteLen(r.slice(0, -TRUNCATED_MARKER.length))).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(r).not.toContain('�');
  });
});

describe('argsSummary', () => {
  it('joins up to three string/number values', () => {
    expect(argsSummary({
      ns: 'kube-system', n: 3, deep: { x: 1 }, b: true, c: 'z', d: 'w'
    })).toBe('kube-system, 3, z');
  });

  it('caps at 60 characters with an ellipsis', () => {
    expect([...argsSummary({ a: 'x'.repeat(100) })].length).toBe(60);
    expect(argsSummary({ a: 'x'.repeat(100) }).endsWith('…')).toBe(true);
  });

  it('ignores non-objects', () => {
    expect(argsSummary([1, 2])).toBe('');
    expect(argsSummary(undefined)).toBe('');
  });
});
