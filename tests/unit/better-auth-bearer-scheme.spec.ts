import { describe, expect, it } from 'vitest';

import { bearerTokenFromHeader } from '../../src/core/modules/better-auth/core-better-auth-token.helper.js';
import { extractSessionToken } from '../../src/core/modules/better-auth/core-better-auth-web.helper.js';

describe('Authorization: Bearer', () => {
  it.each(['Bearer', 'bearer', 'BEARER'])('reads the token after the scheme %s', (scheme) => {
    expect(bearerTokenFromHeader(`${scheme} abc`)).toBe('abc');
    expect(extractSessionToken({ headers: { authorization: `${scheme} abc` } } as any)).toBe('abc');
  });

  it.each([undefined, null, '', 'Bearer', 'Bearer ', 'Basic abc', 'abc', 'Bearerabc', 'Bearer a b', {}])(
    'finds no token in %j',
    (header) => {
      expect(bearerTokenFromHeader(header)).toBeNull();
    },
  );
});
