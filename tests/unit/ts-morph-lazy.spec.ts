import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** ts-morph brings the TypeScript compiler (about 65 MB); only a permissions scan needs it. */
describe('ts-morph is loaded on demand', () => {
  it('is never a static value import in src/', () => {
    const offenders = readdirSync('src', { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => /^\s*(import|export)\s+(?!type\b)[^;]*from\s+'ts-morph'/m.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
