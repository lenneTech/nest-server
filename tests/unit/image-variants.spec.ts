import { Logger } from '@nestjs/common';
import type { Response } from 'express';
import { crc32, deflateSync } from 'node:zlib';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreFileController } from '../../src/core/modules/file/core-file.controller';
import { CoreFileService } from '../../src/core/modules/file/core-file.service';
import {
  CoreImageVariantService,
  DEFAULT_IMAGE_VARIANT_WIDTHS,
  resolveImageVariantsConfig,
} from '../../src/core/modules/file/core-image-variant.service';

/**
 * Smaller WebP versions of stored images (`file.imageVariants`).
 *
 * The rule behind all cases: a conversion may make an image smaller, it must never make one unavailable. So every
 * failure ends in `null`, on which the stored file is delivered — and no image, however it is built, may take the
 * process down or keep the others waiting for long.
 */
vi.setConfig({ testTimeout: 60_000 });

const ID = '65f000000000000000000001';

interface StoredFile {
  content: Buffer;
  contentType: string;
  id?: string;
  length?: number;
}

function setup(file: StoredFile, config: Exclude<Parameters<typeof resolveImageVariantsConfig>[0], boolean> = {}) {
  // A busy machine must not turn a variant into "took too long"; the cases about time set their own limits
  const patient = { maxConversionSeconds: 120, maxWaitMs: 120_000, ...config };
  const open = vi.fn(async (): Promise<null | Readable> => Readable.from([file.content]));
  const source = { contentType: file.contentType, id: file.id ?? ID, length: file.length ?? file.content.length, open };
  const service = new CoreImageVariantService(resolveImageVariantsConfig(patient));
  return {
    getSize: () => service.getSize(source),
    getVariant: (w: number) => service.getVariant(source, w),
    open,
    service,
    source,
  };
}

/** Noise does not compress, so the PNG is large and every version is smaller */
async function noisePng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { background: 'white', channels: 3, height, noise: { mean: 128, sigma: 40, type: 'gaussian' }, width },
  })
    .png()
    .toBuffer();
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveImageVariantsConfig()', () => {
  it('is off unless it is asked for', () => {
    expect(resolveImageVariantsConfig(undefined)).toBeUndefined();
    expect(resolveImageVariantsConfig(false)).toBeUndefined();
    expect(resolveImageVariantsConfig({ enabled: false, widths: [100] })).toBeUndefined();
    expect(resolveImageVariantsConfig('false' as any)).toBeUndefined();
    expect(resolveImageVariantsConfig(true)?.widths).toEqual(DEFAULT_IMAGE_VARIANT_WIDTHS);
    expect(resolveImageVariantsConfig({})).toEqual(resolveImageVariantsConfig(true));
  });

  it('takes own values, widths also as the text an environment variable gives', () => {
    expect(resolveImageVariantsConfig({ quality: 70, widths: [800, 400, 400] })).toMatchObject({
      maxPixels: 50_000_000,
      quality: 70,
      widths: [400, 800],
    });
    expect(resolveImageVariantsConfig({ widths: '400, 800' as any })?.widths).toEqual([400, 800]);
  });

  it.each([0, -1, Number.NaN, Infinity, '9', ''])('never lets the invalid limit %j remove a limit', (value) => {
    const config = { maxDecodeBytes: value, maxPixels: value, maxSourceBytes: value, maxWaiting: value } as any;
    expect(resolveImageVariantsConfig(config)).toEqual(resolveImageVariantsConfig(true));
  });

  it.each([[[]], [[0]], [[5000]], [[1.5]], ['x'], [Array.from({ length: 21 }, (_, i) => i + 1)]])(
    'uses the default for the invalid widths %j',
    (widths) => {
      expect(resolveImageVariantsConfig({ widths: widths as any })?.widths).toEqual(DEFAULT_IMAGE_VARIANT_WIDTHS);
    },
  );
});

describe('CoreImageVariantService', () => {
  it('returns a WebP in the requested width with the proportions of the original', async () => {
    const metadata = await sharp(
      await setup({ content: await noisePng(1200, 462), contentType: 'image/png' }).getVariant(640),
    ).metadata();
    expect([metadata.format, metadata.width, metadata.height]).toEqual(['webp', 640, 246]);
  });

  it('never enlarges an image', async () => {
    const { getVariant } = setup({ content: await noisePng(200, 100), contentType: 'image/png' });
    expect((await sharp(await getVariant(1920)).metadata()).width).toBe(200);
  });

  it('computes only the widths of the list', async () => {
    const { getVariant, open } = setup({ content: await noisePng(200, 100), contentType: 'image/png' });
    expect(await getVariant(161)).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps transparency', async () => {
    const content = await sharp({
      create: { background: { alpha: 0, b: 0, g: 0, r: 0 }, channels: 4, height: 300, width: 600 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const { getVariant } = setup({ content, contentType: 'image/png' });
    expect((await sharp(await getVariant(160)).metadata()).hasAlpha).toBe(true);
  });

  it('turns a photo upright and drops its EXIF data, which may hold the place it was taken', async () => {
    const content = await sharp(await noisePng(400, 200))
      .jpeg()
      .withExif({ IFD0: { Copyright: 'somebody' } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const { getSize, getVariant } = setup({ content, contentType: 'image/jpeg' });

    expect(await getSize()).toEqual({ height: 400, width: 200 });
    const metadata = await sharp(await getVariant(160)).metadata();
    expect([metadata.width, metadata.height, metadata.exif]).toEqual([160, 320, undefined]);
  });

  it('reads and converts a file once, also for simultaneous requests', async () => {
    const { getVariant, open } = setup({ content: await noisePng(400, 200), contentType: 'image/png' });
    const [first, second] = await Promise.all([getVariant(320), getVariant(320)]);
    expect(first).toBe(second);
    expect(await getVariant(320)).toBe(first);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('keeps the variants within maxCacheBytes, least recently used first out', async () => {
    const { getVariant, open, service } = setup(
      { content: await noisePng(1300, 700), contentType: 'image/png' },
      { maxCacheBytes: 100_000 },
    );
    for (const width of [160, 320, 640, 1280]) {
      await getVariant(width);
      expect((service as any).cachedBytes).toBeLessThanOrEqual(100_000);
    }
    await getVariant(160);
    expect(open).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['a GIF, which may be animated', 'image/gif', undefined],
    ['an SVG, which scales by itself', 'image/svg+xml', undefined],
    ['a file without a type', undefined, undefined],
    ['a file over the size limit', 'image/png', 11 * 1024 * 1024],
  ])('leaves %s as stored without reading it', async (_name, contentType, length) => {
    const { getVariant, open } = setup({ content: Buffer.from('x'), contentType, length });
    expect(await getVariant(320)).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('stops reading a file that is larger than its record says', async () => {
    let read = 0;
    const { getVariant, open } = setup({ content: Buffer.alloc(0), contentType: 'image/png', length: 5 });
    const stream = Readable.from(
      (function* () {
        for (; read < 100; read++) {
          yield Buffer.alloc(1024 * 1024);
        }
      })(),
    );
    open.mockResolvedValue(stream);
    expect(await getVariant(320)).toBeNull();
    expect(read).toBeLessThan(20);
    expect(stream.destroyed).toBe(true);
  });

  it('leaves animated images as stored, WebP and PNG', async () => {
    const frame = { channels: 3 as const, height: 20, width: 20 };
    const webp = await sharp(
      [{ create: { ...frame, background: 'red' } }, { create: { ...frame, background: 'blue' } }] as never,
      { join: { animated: true } } as never,
    )
      .webp()
      .toBuffer();
    expect(await setup({ content: webp, contentType: 'image/webp' }).getVariant(160)).toBeNull();

    const png = await noisePng(400, 200);
    // The control chunk of an animated PNG, right behind IHDR (8 bytes signature, 25 bytes chunk)
    const control = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('acTL'), Buffer.alloc(12)]);
    const animated = Buffer.concat([png.subarray(0, 33), control, png.subarray(33)]);
    expect(await setup({ content: animated, contentType: 'image/png' }).getVariant(160)).toBeNull();
    expect(await setup({ content: png, contentType: 'image/png' }).getVariant(160)).not.toBeNull();
  });

  it('does not try a broken image again', async () => {
    const content = Buffer.concat([(await noisePng(20, 20)).subarray(0, 40), Buffer.alloc(500)]);
    const { getSize, getVariant, open } = setup({ content, contentType: 'image/png' });
    expect(await getVariant(320)).toBeNull();
    expect(await getVariant(640)).toBeNull();
    expect(await getSize()).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });

  /**
   * @regression   Found in the review of the first version of this feature: a 16-bit interlaced PNG is held in memory
   *   as a whole and ended a container of 512 MB.
   * @seen-failing Let heldBytes() in src/core/modules/file/core-image-variant.service.ts answer 0 — registered as
   *   mutation `image-variant-ignores-held-memory` in tests/regression-mutations.json.
   */
  it('leaves an image as stored that needs too much memory at once, but still names its dimensions', async () => {
    const plain = sharp({ create: { background: 'red', channels: 4, height: 3000, width: 3000 } }).toColourspace(
      'rgb16',
    );
    const interlaced = setup({
      content: await plain.clone().png({ progressive: true }).toBuffer(),
      contentType: 'image/png',
    });
    expect(await interlaced.getVariant(160)).toBeNull();
    expect(await interlaced.getSize()).toEqual({ height: 3000, width: 3000 });

    const lineByLine = setup({ content: await plain.clone().png().toBuffer(), contentType: 'image/png' });
    expect(await lineByLine.getVariant(160)).not.toBeNull();
  });

  it('converts a logo with 44 million pixels, but not an image beyond the limit', async () => {
    const png = (width: number, height: number) =>
      sharp({ create: { background: 'white', channels: 3, height, width } })
        .png({ compressionLevel: 1 })
        .toBuffer();
    expect(await setup({ content: await png(8000, 5500), contentType: 'image/png' }).getVariant(640)).not.toBeNull();
    const tooLarge = setup({ content: await png(8000, 6400), contentType: 'image/png' });
    expect(await tooLarge.getVariant(640)).toBeNull();
    expect(await tooLarge.getSize()).toEqual({ height: 6400, width: 8000 });
  });

  /**
   * @regression   Measured before the release: one small PNG of 25 million pixels ended a container of 512 MB. sharp holds
   *   several rows of a very wide image, and the WebP encoder the whole result of a very tall one. Out of memory in
   *   native code ends the process, so both are refused by their dimensions.
   * @seen-failing Raise MAX_ROW_BYTES or MAX_VARIANT_PIXELS in src/core/modules/file/core-image-variant.service.ts beyond
   *   every image — registered as mutations `image-variant-row-unlimited` and `image-variant-result-unlimited` in
   *   tests/regression-mutations.json.
   */
  it('leaves very wide images as stored, and very tall ones in the widths that cost too much', async () => {
    const png = (width: number, height: number) =>
      sharp({ create: { background: { alpha: 1, b: 9, g: 9, r: 9 }, channels: 4, height, width } })
        .png()
        .toBuffer();
    const wide = setup({ content: await png(16_385, 20), contentType: 'image/png' });
    expect(await wide.getVariant(160)).toBeNull();
    expect(await wide.getSize()).toEqual({ height: 20, width: 16_385 });
    expect(
      await setup({ content: await noisePng(16_384, 20), contentType: 'image/png' }).getVariant(160),
    ).not.toBeNull();

    const tallJpeg = async (height: number) =>
      sharp(await noisePng(700, height))
        .jpeg({ quality: 95 })
        .toBuffer();
    const tall = setup({ content: await tallJpeg(6000), contentType: 'image/jpeg' }, { widths: [160, 640, 1280] });
    expect(await tall.getVariant(1280)).not.toBeNull();
    const tooTall = setup({ content: await tallJpeg(7200), contentType: 'image/jpeg' }, { widths: [160, 1280] });
    expect(await tooTall.getVariant(1280)).toBeNull();
    expect(await tooTall.getVariant(1280)).toBeNull();
    expect(tooTall.open).toHaveBeenCalledTimes(1);
    expect(await tooTall.getVariant(160)).not.toBeNull();
  });

  /**
   * @regression   Security review before the release: sharp calls every JPEG with a gain map (Ultra HDR) not progressive,
   *   so a progressive one of 587 KB took 350 MB although `maxDecodeBytes` promises 48 MB.
   * @seen-failing Trust `metadata.isProgressive` alone in heldBytes() in
   *   src/core/modules/file/core-image-variant.service.ts — registered as mutation
   *   `image-variant-trusts-is-progressive` in tests/regression-mutations.json.
   */
  it('recognises a progressive JPEG by its own header, whatever sharp says', async () => {
    const plain = sharp({ create: { background: 'red', channels: 3, height: 3200, width: 3200 } });
    const { metadata } = sharp.prototype as any;
    vi.spyOn(sharp.prototype as any, 'metadata').mockImplementation(async function (this: any, ...args: any[]) {
      return { ...(await metadata.apply(this, args)), chromaSubsampling: undefined, isProgressive: false };
    });
    const jpeg = (options: object) =>
      plain
        .clone()
        .jpeg({ chromaSubsampling: '4:4:4', ...options })
        .toBuffer();

    expect(
      await setup({ content: await jpeg({ progressive: true }), contentType: 'image/jpeg' }).getVariant(160),
    ).toBeNull();
    expect(await setup({ content: await jpeg({}), contentType: 'image/jpeg' }).getVariant(160)).not.toBeNull();
  });

  /**
   * @regression   Measured before the release: libpng unpacks every compressed text of a PNG while it reads the header. A
   *   file of 300 KB ended a container of 512 MB, and others took seconds where no timeout applies.
   * @seen-failing Hand the PNG to the decoder as it is in readSource() of
   *   src/core/modules/file/core-image-variant.service.ts — registered as mutation `image-variant-png-not-reduced` in
   *   tests/regression-mutations.json.
   */
  it('hands the decoder only the visible parts of a PNG, and converts it', async () => {
    const png = await sharp(await noisePng(400, 200))
      .withIccProfile('p3')
      .png()
      .toBuffer();
    const text = pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync(Buffer.alloc(8_000_000))]));
    const parts = [png.subarray(0, 33), ...Array.from({ length: 5 }, () => text), pngChunk('priv', Buffer.alloc(9))];
    const content = Buffer.concat([...parts, png.subarray(33)]);
    const { getVariant, service } = setup({ content, contentType: 'image/png' });
    const readSize = vi.spyOn(service as any, 'readSize');

    const metadata = await sharp(await getVariant(160)).metadata();
    expect([metadata.width, metadata.height]).toEqual([160, 80]);
    const decoded = readSize.mock.calls[0][2] as Buffer;
    expect(decoded.includes('zTXt')).toBe(false);
    expect(decoded.includes('priv')).toBe(false);
    expect(decoded.includes('iCCP')).toBe(true);
    // The rest is the image itself, byte for byte
    expect((await sharp(decoded).raw().toBuffer()).equals(await sharp(png).raw().toBuffer())).toBe(true);
  });

  /**
   * @regression   Measured before the release: the colour profile of a PNG is compressed too. A file of 107 KB with a
   *   profile of 49 MB ended a container of 512 MB.
   * @seen-failing Return true for every part in isSmallPngPart() of
   *   src/core/modules/file/core-image-variant.service.ts — registered as mutation `image-variant-png-profile-unlimited`
   *   in tests/regression-mutations.json.
   */
  it('leaves a PNG with an oversized colour profile or EXIF block as it is, without decoding it', async () => {
    const png = await noisePng(400, 200);
    const withPart = (part: Buffer) => Buffer.concat([png.subarray(0, 33), part, png.subarray(33)]);
    const profile = (size: number) =>
      pngChunk('iCCP', Buffer.concat([Buffer.from('p\0\0'), deflateSync(Buffer.alloc(size))]));
    for (const part of [
      profile(5_000_000),
      pngChunk('eXIf', Buffer.alloc(1_500_000)),
      pngChunk('iCCP', Buffer.from('p')),
    ]) {
      const { getVariant, service } = setup({ content: withPart(part), contentType: 'image/png' });
      const readSize = vi.spyOn(service as any, 'readSize');
      expect(await getVariant(160)).toBeNull();
      expect(readSize).not.toHaveBeenCalled();
    }
  });

  it('keeps the rotation of a PNG, and refuses one that ends in the middle', async () => {
    const png = await sharp(await noisePng(400, 200))
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer();
    expect(await setup({ content: png, contentType: 'image/png' }).getSize()).toEqual({ height: 400, width: 200 });
    expect(await setup({ content: png.subarray(0, -20), contentType: 'image/png' }).getVariant(160)).toBeNull();
  });

  it('goes on with the next image when the store never answers for one, and releases a late stream', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const content = await noisePng(400, 200);
      const hanging = setup({ content, contentType: 'image/png' });
      let answer: (stream: Readable) => void;
      hanging.open.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const stalled = setup({ content, contentType: 'image/png', id: 'stalled' });
      const silent = new Readable({ read: () => undefined });
      stalled.open.mockResolvedValueOnce(silent);
      const sizes = [
        hanging.getSize(),
        stalled.getSize(),
        setup({ content, contentType: 'image/png', id: 'next' }).getSize(),
      ];

      await vi.advanceTimersByTimeAsync(10_001);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await Promise.all(sizes)).toEqual([null, null, { height: 200, width: 400 }]);
      expect(silent.destroyed).toBe(true);
      const late = Readable.from([content]);
      answer(late);
      await vi.waitFor(() => expect(late.destroyed).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers with the stored file when the store hangs, and with the image once it is there', async () => {
    const content = await noisePng(400, 200);
    const { getVariant, open } = setup({ content, contentType: 'image/png' }, { maxWaitMs: 20 });
    let answer: (stream: Readable) => void;
    open.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    expect(await getVariant(160)).toBeNull();
    answer(Readable.from([content]));
    await vi.waitFor(async () => expect(await getVariant(160)).not.toBeNull());
    expect(open).toHaveBeenCalledTimes(1);
  });

  /**
   * @regression   Found in the review of the first version of this feature: the declared type decided, so an SVG
   *   uploaded as "image/png" was rendered and kept the queue busy for 140 seconds.
   * @seen-failing Accept every file in hasConvertibleSignature() in
   *   src/core/modules/file/core-image-variant.service.ts — registered as mutation
   *   `image-variant-trusts-declared-type` in tests/regression-mutations.json.
   */
  it('refuses an SVG that was uploaded as a PNG', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900"/></svg>';
    const { getSize, getVariant } = setup({
      content: Buffer.from(svg + ' '.repeat(50_000)),
      contentType: 'image/png',
    });
    expect(await getSize()).toBeNull();
    expect(await getVariant(320)).toBeNull();
  });

  it('tries again after the file store was unreachable or refused', async () => {
    const { getSize, getVariant, open } = setup({ content: await noisePng(400, 200), contentType: 'image/png' });
    open.mockRejectedValueOnce(new Error('store busy'));
    expect(await getVariant(320)).toBeNull();
    open.mockResolvedValueOnce(null);
    expect(await getSize()).toBeNull();
    expect(await getVariant(320)).not.toBeNull();
    expect(await getSize()).toEqual({ height: 200, width: 400 });
  });

  /**
   * @regression   Found in the review of the first version of this feature: a hundred lookups of dimensions at once
   *   held a hundred files in memory, more than 700 MB.
   * @seen-failing Run each task at once in CoreImageVariantService.enqueue() in
   *   src/core/modules/file/core-image-variant.service.ts — registered as mutation `image-variant-queue-bypassed` in
   *   tests/regression-mutations.json.
   */
  it('has one file in memory at a time in the whole process, and answers with the stored file beyond maxWaiting', async () => {
    const content = await noisePng(100, 100);
    let reading = 0;
    let most = 0;
    // Two services, as two modules with a file service of their own would have
    const services = [1, 2].map(() => new CoreImageVariantService(resolveImageVariantsConfig({ maxWaitMs: 120_000 })));
    const ask = (index: number) => {
      const source = {
        contentType: 'image/png',
        id: `file-${index}`,
        length: content.length,
        open: async () => {
          most = Math.max(most, ++reading);
          await new Promise((resolve) => setTimeout(resolve, 1));
          reading--;
          return Readable.from([content]);
        },
      };
      return index % 4 < 2 ? services[index % 2].getVariant(source, 160) : services[index % 2].getSize(source);
    };
    const results = await Promise.all(Array.from({ length: 60 }, (_, index) => ask(index)));
    expect(most).toBe(1);
    expect(results.filter(Boolean)).toHaveLength(40);
    expect(await ask(59)).not.toBeNull();
  });

  it('remembers per width that the stored file is the smaller one', async () => {
    const content = await sharp(await noisePng(600, 300))
      .webp({ quality: 5 })
      .toBuffer();
    const { getVariant, open } = setup({ content, contentType: 'image/webp' });
    expect(await getVariant(640)).toBeNull();
    expect(await getVariant(640)).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    expect(await getVariant(160)).not.toBeNull();
  });

  it('survives a decompression bomb', async () => {
    // 60000 x 60000 pixels declared in the header of a file of a few bytes
    const header = Buffer.alloc(13);
    header.writeUInt32BE(60_000, 0);
    header.writeUInt32BE(60_000, 4);
    header.set([8, 2, 0, 0, 0], 8);
    const valid = await noisePng(10, 10);
    const content = Buffer.concat([
      valid.subarray(0, 8),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(Buffer.alloc(1000))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    const { getSize, getVariant } = setup({ content, contentType: 'image/png' });
    expect(await getVariant(160)).toBeNull();
    expect(await getSize()).toEqual({ height: 60_000, width: 60_000 });
  });
});

describe('without the package sharp', () => {
  afterEach(() => {
    vi.doUnmock('sharp');
    vi.resetModules();
  });

  it('delivers stored files and says so once', async () => {
    vi.resetModules();
    vi.doMock('sharp', () => {
      throw new Error("Cannot find package 'sharp'");
    });
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const fresh = await import('../../src/core/modules/file/core-image-variant.service');
    const service = new fresh.CoreImageVariantService(fresh.resolveImageVariantsConfig(true));
    const open = vi.fn();
    const source = { contentType: 'image/png', id: ID, length: 100, open };

    expect(await service.getVariant(source, 160)).toBeNull();
    expect(await service.getSize(source)).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('pnpm add sharp');
  });
});

/** A file service with one stored image and a rights check that knows its owner */
async function fileService(image: Buffer) {
  const service = Object.create(CoreFileService.prototype);
  const variants = new CoreImageVariantService(resolveImageVariantsConfig({ maxWaitMs: 120_000, sizeTimeoutMs: 30 }));
  Object.assign(service, { imageVariantService: variants, logger: new Logger('test') });
  const allowed = (options?: any) => options?.currentUser?.id === 'owner';
  const resolveFile = vi.fn(async (_id: string, options?: any) =>
    allowed(options)
      ? { info: { contentType: 'image/png', filename: 'Ü logo.png', id: ID, length: image.length }, store: 's3' }
      : null,
  );
  const getFileStream = vi.fn(async (_id: string, options?: any) => (allowed(options) ? Readable.from([image]) : null));
  Object.assign(service, {
    getDownloadUrl: vi.fn(async () => 'https://s3.example/original'),
    getFileStream,
    resolveFile,
  });
  return { getFileStream, resolveFile, service: service as CoreFileService };
}

describe('CoreFileService image variants', () => {
  const owner = { currentUser: { hasRole: () => false, id: 'owner' } };

  it('checks the rights on every call, also when the variant is there already', async () => {
    const { service } = await fileService(await noisePng(400, 200));
    expect(await service.getImageVariant(ID, 160, owner)).not.toBeNull();
    expect(await service.getImageSize(ID, owner)).toEqual({ height: 200, width: 400 });
    expect(await service.getImageVariant(ID, 160, { currentUser: { hasRole: () => false, id: 'x' } })).toBeNull();
    expect(await service.getImageSize(ID)).toBeNull();
  });

  it('does not tie the shared conversion to the client that asked first', async () => {
    const { getFileStream, service } = await fileService(await noisePng(400, 200));
    await service.getImageVariant(ID, 160, { ...owner, abortSignal: AbortSignal.abort(), range: { end: 1, start: 0 } });
    expect(getFileStream.mock.calls[0][1]).toEqual(owner);
  });

  it('waits only briefly for dimensions and never throws', async () => {
    const { resolveFile, service } = await fileService(await noisePng(400, 200));
    expect(await service.getImageSizeInTime(undefined, owner)).toBeNull();
    resolveFile.mockRejectedValueOnce(new Error('database gone'));
    expect(await service.getImageSizeInTime(ID, owner)).toBeNull();
    resolveFile.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await service.getImageSizeInTime(ID, owner)).toBeNull();
    await service.getImageSize(ID, owner);
    expect(await service.getImageSizeInTime(ID, owner)).toEqual({ height: 200, width: 400 });
  });
});

describe('GET /files/id/:id?w=', () => {
  /** Runs the route; `res` records what was sent */
  async function get(service: CoreFileService, query: Record<string, unknown>, user = 'owner', headers = {}) {
    const sent = {
      body: undefined as Buffer | undefined,
      headers: {} as Record<string, string>,
      redirect: '',
      status: 200,
    };
    const res: any = {
      end: (body?: Buffer) => ((sent.body = body), res),
      header: (name: string, value: string) => ((sent.headers[name.toLowerCase()] = value), res),
      once: () => res,
      redirect: (_status: number, url: string) => (sent.redirect = url),
      req: { headers, once: () => undefined, query },
      status: (code: number) => ((sent.status = code), res),
    };
    const controller = Object.assign(Object.create(CoreFileController.prototype), { fileService: service });
    await controller.getFileById(ID, res as Response, { hasRole: () => false, id: user });
    return sent;
  }

  it('sends the variant with headers of its own, also where the original would be a redirect to S3', async () => {
    const { service } = await fileService(await noisePng(400, 200));
    const sent = await get(service, { w: '160' });
    expect((await sharp(sent.body).metadata()).width).toBe(160);
    expect(sent.redirect).toBe('');
    expect(sent.headers).toMatchObject({
      'cache-control': 'private, no-store',
      'content-length': String(sent.body.length),
      'content-type': 'image/webp',
      etag: `W/"${ID}-w160"`,
      'x-content-type-options': 'nosniff',
    });
    expect(sent.headers['content-disposition']).toContain(`filename*=UTF-8''%C3%9C%20logo.webp`);
    expect((await get(service, { w: '160' }, 'owner', { 'if-none-match': `W/"${ID}-w160"` })).status).toBe(304);
    // The validator of the original does not vouch for the variant
    expect((await get(service, { w: '160' }, 'owner', { 'if-none-match': `W/"${ID}"` })).status).toBe(200);
  });

  it('answers a width outside the list with 400, and only to somebody who may read the file', async () => {
    const { service } = await fileService(await noisePng(400, 200));
    for (const w of ['161', '', '160.0', ['160', '320'], { $gt: 1 }]) {
      await expect(get(service, { w }), JSON.stringify(w)).rejects.toMatchObject({ status: 400 });
      await expect(get(service, { w }, 'x')).rejects.toMatchObject({ status: 404 });
    }
  });

  /**
   * @regression   A variant kept in memory must never be the way around the rights check.
   * @seen-failing Answer `known ?? { info: { id } }` instead of asking resolveFile() in imageSource() in
   *   src/core/modules/file/core-file.service.ts — registered as mutation `image-variant-skips-rights-check` in
   *   tests/regression-mutations.json.
   */
  it('answers 404 to anybody else, although the variant is in memory', async () => {
    const { service } = await fileService(await noisePng(400, 200));
    await get(service, { w: '160' });
    await expect(get(service, { w: '160' }, 'x')).rejects.toMatchObject({ status: 404 });
    expect(await service.getImageVariant(ID, 160, { currentUser: { hasRole: () => false, id: 'x' } })).toBeNull();
  });

  it('delivers the stored file where there is no variant, and ignores `w` while the feature is off', async () => {
    const broken = await fileService(Buffer.from('no image'));
    expect((await get(broken.service, { w: '160' })).redirect).toBe('https://s3.example/original');
    const off = await fileService(await noisePng(400, 200));
    Object.assign(off.service, { imageVariantService: undefined });
    expect((await get(off.service, { w: '161' })).redirect).toBe('https://s3.example/original');
  });
});
