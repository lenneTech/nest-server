/**
 * A GridFS download fetches its chunks in small batches, against the real driver: the batch size is set through state the
 * driver does not document, so only the commands it sends show whether that still works after an update.
 */

import { randomBytes } from 'crypto';
import { type CommandStartedEvent, GridFSBucket, MongoClient } from 'mongodb';
import type { Readable } from 'stream';

import { GridFSHelper } from '../src/core/common/helpers/gridfs.helper';
import { deriveTestDbUri } from './db-lifecycle.reporter';

const CHUNKS = 11;

describe('GridFS download batches (e2e)', () => {
  const commands: CommandStartedEvent[] = [];
  const content = randomBytes(CHUNKS * 255 * 1024 - 1000);
  let client: MongoClient;
  let bucket: any;
  let id: any;

  beforeAll(async () => {
    client = await MongoClient.connect(deriveTestDbUri('gridfs-batches'), { monitorCommands: true });
    client.on('commandStarted', (event) => {
      if ((event.command.find ?? event.command.collection) === 'fs.chunks') {
        commands.push(event);
      }
    });
    bucket = new GridFSBucket(client.db());
    const upload = bucket.openUploadStream('large.bin');
    id = upload.id;
    await new Promise((resolve, reject) => upload.on('finish', resolve).on('error', reject).end(content));
  });

  beforeEach(() => {
    commands.length = 0;
  });

  afterAll(async () => {
    await client.db().dropDatabase();
    await client.close();
  });

  async function read(stream: Readable): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of stream) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  }

  /**
   * @regression   Until 11.51.1 the first batch of a download held up to 16 MB: every open download kept nearly the whole
   *   file in memory, and 40 slow ones of 10 MB ended a container of 512 MB.
   * @seen-failing Leave the batch size alone in limitBatches() of src/core/common/helpers/gridfs.helper.ts — registered as
   *   mutation `gridfs-download-unlimited-batches` in tests/regression-mutations.json.
   */
  it.each([
    ['by id', () => read(GridFSHelper.openDownloadStream(bucket, id))],
    ['by name', () => read(GridFSHelper.openDownloadStreamByName(bucket, 'large.bin'))],
    ['into a buffer by id', () => GridFSHelper.readFileToBuffer(bucket, { _id: id })],
    ['into a buffer by name', () => GridFSHelper.readFileToBuffer(bucket, { filename: 'large.bin' })],
  ])('reads the whole file two chunks at a time: %s', async (_name, download) => {
    expect((await download()).equals(content)).toBe(true);
    expect(commands.length).toBeGreaterThanOrEqual(Math.ceil(CHUNKS / 2));
    expect(commands.map(({ command }) => command.batchSize)).toEqual(commands.map(() => 2));
  });

  it('delivers exactly the bytes of a range, whatever number of chunks it touches', async () => {
    const chunk = 255 * 1024;
    // Within one chunk, over two (as many as a batch), over many, the last byte
    for (const [start, end] of [
      [10, 20],
      [chunk - 5, chunk + 5],
      [chunk + 1, chunk * 6],
      [content.length - 1, content.length - 1],
    ]) {
      const bytes = await read(GridFSHelper.openDownloadStream(bucket, id, { end, start }));
      expect(bytes.equals(content.subarray(start, end + 1))).toBe(true);
    }
    expect(Math.max(...commands.map(({ command }) => command.batchSize))).toBeLessThanOrEqual(3);
  });

  it('still reports a surplus chunk', async () => {
    const upload = bucket.openUploadStream('surplus.bin');
    await new Promise((resolve, reject) => upload.on('finish', resolve).on('error', reject).end(randomBytes(300_000)));
    await client
      .db()
      .collection('fs.chunks')
      .insertOne({ data: Buffer.alloc(10), files_id: upload.id, n: 2 });
    await expect(read(GridFSHelper.openDownloadStream(bucket, upload.id))).rejects.toThrow(/ExtraChunk/);
  });

  it('stops reading when nobody takes the bytes', async () => {
    const stream = GridFSHelper.openDownloadStream(bucket, id);
    await new Promise((resolve) => stream.once('readable', resolve));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(commands).toHaveLength(1);
    stream.destroy();
  });

  /**
   * @regression   Found before the release of 11.51.1: the driver does not close the cursor of a destroyed download, and
   *   with small batches it is still open then. 400 aborted downloads kept 200 MB and 400 sessions for good.
   * @seen-failing Leave out the call of closeCursorWithStream(), or close without awaiting the read in flight, in
   *   src/core/common/helpers/gridfs.helper.ts — registered as mutations `gridfs-aborted-download-keeps-cursor` and
   *   `gridfs-cursor-closed-during-read` in tests/regression-mutations.json.
   */
  it('releases cursor and session of an aborted download, whenever it is aborted', async () => {
    const sessions = () => (client as any).s.activeSessions.size;
    // Cursors open on the server, from the answers to this client: other test files use the same server
    const open = new Set<string>();
    let opened = 0;
    const track = ({ commandName, reply }: any) => {
      if (commandName === 'find' && reply.cursor.ns.endsWith('.fs.chunks') && String(reply.cursor.id) !== '0') {
        open.add(String(reply.cursor.id));
        opened++;
      } else if (commandName === 'killCursors') {
        reply.cursorsKilled.forEach((cursorId: unknown) => open.delete(String(cursorId)));
      }
    };
    client.on('commandSucceeded', track);
    try {
      await Promise.all(
        Array.from({ length: 60 }, async (_, index) => {
          const stream = GridFSHelper.openDownloadStream(bucket, id);
          stream.on('error', () => undefined);
          // The driver starts with the first read
          stream.read(0);
          // Before the first chunk is asked for, while it is on its way, and after it
          if (index % 3 === 1) {
            await new Promise((resolve) => stream.once('file', resolve));
          } else if (index % 3 === 2) {
            await new Promise((resolve) => stream.once('readable', resolve));
          }
          stream.destroy();
        }),
      );
      await vi.waitFor(() => {
        expect(opened).toBeGreaterThanOrEqual(40);
        expect([sessions(), open.size]).toEqual([0, 0]);
      }, 5000);
    } finally {
      client.off('commandSucceeded', track);
    }
  });
});
