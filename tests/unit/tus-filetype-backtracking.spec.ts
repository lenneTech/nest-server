import { Server } from '@tus/server';
import { describe, expect, it } from 'vitest';

/**
 * GHSA-73q6-56q7-5877 (high, @tus/server <= 2.4.7): the GET handler matched the `filetype` metadata of an upload with an
 * expression that backtracks exponentially. The metadata is the client's, so one GET sent while an upload is being
 * finished stopped the event loop: 26 dots took 30 seconds through our route. Runs against the installed package, so a
 * lower pin turns it red.
 */
describe('tus: filetype metadata', () => {
  const contentType = (filetype: string): string => {
    // Reading the metadata never touches the store
    const datastore = {} as ConstructorParameters<typeof Server>[0]['datastore'];
    const server = new Server({ datastore, path: '/tus' });
    const { GET } = server.handlers as unknown as {
      GET: { filterContentType(upload: { metadata: Record<string, string> }): { contentType: string } };
    };
    return GET.filterContentType({ metadata: { filetype } }).contentType;
  };

  it('refuses an unterminated quoted parameter without backtracking', () => {
    const start = performance.now();
    expect(contentType(`text/plain; a="${'.'.repeat(26)}`)).toBe('application/octet-stream');
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('still accepts a well-formed type with a quoted parameter (control)', () => {
    expect(contentType('text/plain; charset="utf-8"')).toBe('text/plain; charset="utf-8"');
  });
});
