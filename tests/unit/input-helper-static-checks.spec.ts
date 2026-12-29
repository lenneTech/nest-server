import { describe, expect, it } from 'vitest';

import InputHelper, { isNonEmptyArray } from '../../src/core/common/helpers/input.helper';

describe('InputHelper.isNonEmptyArray()', () => {
  /**
   * @regression   11.52.2 — the static method asked the string check: a filled array counted as empty, a text as an array.
   * @seen-failing Call isNonEmptyString() in InputHelper.isNonEmptyArray() in src/core/common/helpers/input.helper.ts —
   *   registered as mutation `input-helper-non-empty-array-checks-string` in tests/regression-mutations.json.
   */
  it.each([
    [['a'], true],
    [[], false],
    ['text', false],
    [null, false],
    [undefined, false],
  ])('answers %j with %s, like the function', (value, expected) => {
    const no = () => false;

    expect(InputHelper.isNonEmptyArray(value, no)).toBe(expected);
    expect(isNonEmptyArray(value, no)).toBe(expected);
  });
});
