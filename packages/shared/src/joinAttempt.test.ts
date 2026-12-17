import { describe, expect, it } from 'vitest';
import { parseJoinAttempt } from './joinAttempt.js';

const VALID_INSTANCE = 'abcDEF0123_-wxyz';

function idOfLength(length: number): string {
  return 'a'.repeat(length);
}

describe('parseJoinAttempt', () => {
  it('returns exactly the instance and the sequence of a valid attempt', () => {
    expect(parseJoinAttempt(VALID_INSTANCE, 1)).toStrictEqual({ instance: VALID_INSTANCE, seq: 1 });
  });

  it('accepts every character of the instance alphabet', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    expect(parseJoinAttempt(alphabet, 7)).toStrictEqual({ instance: alphabet, seq: 7 });
  });

  it.each([
    [16, true],
    [64, true],
    [15, false],
    [65, false],
    [0, false],
  ])('instance length %i is accepted: %s', (length, accepted) => {
    const instance = idOfLength(length);
    expect(parseJoinAttempt(instance, 1)).toStrictEqual(accepted ? { instance, seq: 1 } : null);
  });

  it.each([
    ['space', 'abcdefgh ijklmnop'],
    ['dot', 'abcdefgh.ijklmnop'],
    ['plus', 'abcdefgh+ijklmnop'],
    ['slash', 'abcdefgh/ijklmnop'],
    ['equals', 'abcdefghijklmnop='],
    ['umlaut', 'abcdefghijklmnoä'],
    ['leading whitespace', ' abcdefghijklmnop'],
    ['trailing newline', 'abcdefghijklmnop\n'],
    ['markup', '<script>abcdefgh</script>'],
  ])('rejects an instance with %s', (_label, instance) => {
    expect(parseJoinAttempt(instance, 1)).toBeNull();
  });

  it.each([
    ['number', 1234567890123456],
    ['array', [idOfLength(16)]],
    ['object', { toString: () => idOfLength(16) }],
    ['boxed string', new String(idOfLength(16))],
    ['null', null],
  ])('rejects a non-string instance (%s)', (_label, instance) => {
    expect(parseJoinAttempt(instance, 1)).toBeNull();
  });

  it('accepts the largest safe integer as sequence', () => {
    expect(parseJoinAttempt(VALID_INSTANCE, Number.MAX_SAFE_INTEGER)).toStrictEqual({
      instance: VALID_INSTANCE,
      seq: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    ['zero', 0],
    ['negative zero', -0],
    ['minus one', -1],
    ['smallest safe integer', Number.MIN_SAFE_INTEGER],
  ])('rejects a sequence that is not positive (%s)', (_label, seq) => {
    expect(parseJoinAttempt(VALID_INSTANCE, seq)).toBeNull();
  });

  it.each([
    ['fraction', 1.5],
    ['beyond the safe range', Number.MAX_SAFE_INTEGER + 1],
    ['largest number', Number.MAX_VALUE],
    ['infinity', Number.POSITIVE_INFINITY],
    ['NaN', Number.NaN],
  ])('rejects a sequence that is not a safe integer (%s)', (_label, seq) => {
    expect(parseJoinAttempt(VALID_INSTANCE, seq)).toBeNull();
  });

  it.each([
    ['numeric string', '2'],
    ['empty string', ''],
    ['bigint', 2n],
    ['boolean', true],
    ['array', [2]],
    ['boxed number', new Number(2)],
  ])('rejects a sequence that is not a number (%s)', (_label, seq) => {
    expect(parseJoinAttempt(VALID_INSTANCE, seq)).toBeNull();
  });

  it.each([
    ['both fields', undefined, undefined],
    ['the instance', undefined, 1],
    ['the sequence', VALID_INSTANCE, undefined],
    ['the sequence (null)', VALID_INSTANCE, null],
  ])('returns null when %s is missing', (_label, instance, seq) => {
    expect(parseJoinAttempt(instance, seq)).toBeNull();
  });
});
