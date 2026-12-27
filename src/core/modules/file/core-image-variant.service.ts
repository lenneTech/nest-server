import { Logger } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { inflateSync } from 'node:zlib';

import type { IFileImageVariantsConfig } from '../../common/interfaces/server-options.interface.js';
import type { CoreImageSize } from './core-image-size.model.js';

/** Widths an image can be requested in unless `file.imageVariants.widths` names others */
export const DEFAULT_IMAGE_VARIANT_WIDTHS: readonly number[] = [160, 320, 640, 960, 1280, 1920];

/**
 * Formats that are converted. A GIF may be animated and an SVG scales by itself, both are delivered as stored — as is
 * every other type.
 */
const CONVERTIBLE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

/**
 * Largest row of an image in bytes. sharp holds several rows at a time however narrow the variant is, so a very wide image
 * of few pixels (100000 x 250) needs hundreds of megabytes.
 */
const MAX_ROW_BYTES = 64 * 1024;

/** Largest variant in pixels. The WebP encoder holds the whole result, so a very tall image costs far more than a photo. */
const MAX_VARIANT_PIXELS = 5_000_000;

const PNG_FIRST_BYTE = 0x89;

/** Largest part of a PNG besides its image data, unpacked. Real colour profiles have a few KB, the largest about 1 MB. */
const MAX_PNG_PART_BYTES = 1024 * 1024;

/** Parts of a PNG that decide how it looks, `eXIf` for its rotation. All but `IDAT` occur once in a valid file. */
const VISIBLE_PNG_PARTS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'iCCP', 'sRGB', 'eXIf', 'IEND']);

/** Longest time in milliseconds the store may take to hand over one file. All other images wait meanwhile. */
const MAX_READ_MS = 10_000;

/** Number of files whose dimensions, or whose refusal to be converted, are remembered */
const MAX_REMEMBERED_FILES = 500;

const DEFAULTS = {
  maxCacheBytes: 32 * 1024 * 1024,
  maxConversionSeconds: 10,
  maxDecodeBytes: 48 * 1024 * 1024,
  maxPixels: 50_000_000,
  maxSourceBytes: 10 * 1024 * 1024,
  maxWaiting: 40,
  maxWaitMs: 5000,
  quality: 82,
  sizeTimeoutMs: 1500,
};

/** `file.imageVariants` with every default applied */
export type ResolvedImageVariantsConfig = typeof DEFAULTS & { widths: number[] };

/** The stored file a variant is made of. The caller has decided that it may be read. */
export interface ImageVariantSource {
  contentType?: string;
  /** Id of the file as the store knows it, so that every spelling of an id shares one variant */
  id: string;
  length?: number;
  /** Opens the stored bytes; null when they cannot be read */
  open: () => Promise<null | Readable>;
}

/** The part of sharp's metadata that is read */
interface ImageMetadata {
  autoOrient: { height: number; width: number };
  channels: number;
  chromaSubsampling?: string;
  depth: string;
  format: string;
  height: number;
  isProgressive?: boolean;
  orientation?: number;
  pages?: number;
  width: number;
}

const moduleLogger = new Logger('CoreImageVariants');

let loadedSharp: Promise<any> | undefined;

/**
 * Loads `sharp`, an OPTIONAL peer. Its name is not written as a literal on purpose: a vendor-mode project compiles this
 * file as its own source, and a literal would make `tsc` fail there without the package (TS2307).
 *
 * Without it images are delivered as stored, with one error in the log: a missing package for an optimisation must not
 * stop the API.
 */
async function loadSharp(): Promise<any> {
  const name = 'sharp';
  loadedSharp ??= import(name).then(
    (module) => {
      const sharp = module.default ?? module;
      // libvips keeps an operation cache of its own and uses one thread per CPU core. Neither fits a small container:
      // the results are kept here, and one image is processed at a time.
      sharp.cache(false);
      sharp.concurrency(1);
      return sharp;
    },
    (error: unknown) => {
      moduleLogger.error(
        'file.imageVariants is on, but the package "sharp" could not be loaded. Images are delivered as stored. ' +
          `Install it in the project (pnpm add sharp): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    },
  );
  return loadedSharp;
}

/**
 * Resolve `file.imageVariants`: `undefined` when it is off. Absent = off; `true` or an object = on, unless it says
 * `enabled: false`. A value that makes no sense takes its default with a warning — these limits protect the process, so
 * a typo must never remove one.
 */
export function resolveImageVariantsConfig(
  config: boolean | IFileImageVariantsConfig | undefined,
): ResolvedImageVariantsConfig | undefined {
  if (config !== true && (typeof config !== 'object' || config === null || config.enabled === false)) {
    return undefined;
  }
  const given: IFileImageVariantsConfig = config === true ? {} : config;
  const resolved: ResolvedImageVariantsConfig = { ...DEFAULTS, widths: [...DEFAULT_IMAGE_VARIANT_WIDTHS] };
  for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const value = given[key];
    if (value === undefined || value === null) {
      continue;
    }
    const max = key === 'quality' ? 100 : Number.MAX_SAFE_INTEGER;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= max) {
      resolved[key] = Math.floor(value);
    } else {
      moduleLogger.warn(`file.imageVariants.${key} is not a valid number, using ${DEFAULTS[key]}`);
    }
  }
  if (given.widths !== undefined && given.widths !== null) {
    // `NSC__FILE__IMAGE_VARIANTS__WIDTHS=320,640` arrives as text
    const list: unknown[] =
      typeof given.widths === 'string' ? (given.widths as string).split(',') : [given.widths].flat();
    const widths = [...new Set(list.map(Number))].sort((a, b) => a - b);
    if (widths.length && widths.length <= 20 && widths.every((w) => Number.isInteger(w) && w >= 1 && w <= 4096)) {
      resolved.widths = widths;
    } else {
      moduleLogger.warn(
        `file.imageVariants.widths must list 1 to 20 whole numbers from 1 to 4096, using ${resolved.widths.join(', ')}`,
      );
    }
  }
  return resolved;
}

/** Whether the bytes start like one of the formats that are converted. The declared type of an upload proves nothing. */
function hasConvertibleSignature(bytes: Buffer): boolean {
  return (
    (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
  );
}

/**
 * Whether a part of a PNG stays below the limit, a colour profile unpacked: it is compressed like a text. An image with a
 * larger one is left as it is, because without its profile it would show wrong colours.
 */
function isSmallPngPart(type: string, data: Buffer): boolean {
  if (data.length > MAX_PNG_PART_BYTES) {
    return false;
  }
  if (type !== 'iCCP') {
    return true;
  }
  try {
    // Name, a zero byte, the compression method, then the profile
    inflateSync(data.subarray(data.indexOf(0) + 2), { maxOutputLength: MAX_PNG_PART_BYTES });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reduce a PNG to the parts that decide how it looks, in place. Everything else is dropped before the decoder sees it:
 * libpng unpacks every compressed text while it reads the header, so 300 KB of them ended a container of 512 MB.
 *
 * @returns null for an animated PNG (libvips reads its first frame only), a broken one and one with an oversized part
 */
function reducePng(bytes: Buffer): Buffer | null {
  const seen = new Set<string>();
  let end = 8;
  for (let at = 8; at + 12 <= bytes.length;) {
    const type = bytes.toString('latin1', at + 4, at + 8);
    const next = at + 12 + bytes.readUInt32BE(at);
    if (type === 'acTL' || next > bytes.length) {
      return null;
    }
    if (type === 'IDAT' || (VISIBLE_PNG_PARTS.has(type) && !seen.has(type))) {
      if (type !== 'IDAT' && !isSmallPngPart(type, bytes.subarray(at + 8, next - 4))) {
        return null;
      }
      seen.add(type);
      bytes.copyWithin(end, at, next);
      end += next - at;
    }
    if (type === 'IEND') {
      return bytes.subarray(0, end);
    }
    at = next;
  }
  return null;
}

/**
 * Whether a JPEG has to be held as a whole: progressive, or its colours in scans of their own. Read from the file itself,
 * because sharp calls every JPEG with a gain map (Ultra HDR, what current phones take) not progressive.
 */
function isMultiScanJpeg(bytes: Buffer): boolean {
  let components = 0;
  for (let at = 2; at + 4 <= bytes.length;) {
    const marker = bytes[at + 1];
    if (bytes[at] !== 0xff) {
      return true;
    }
    // Fill bytes, and markers without content
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // A frame header (C0 to CF without the tables C4, C8 and CC): x2, x6, xA and xE are the progressive ones
    if ((marker >= 0xc0 && marker <= 0xcf && marker % 4 !== 0) || marker === 0xc0) {
      if (marker % 4 === 2) {
        return true;
      }
      components = bytes[at + 9];
    }
    if (marker === 0xda) {
      return bytes[at + 4] < components;
    }
    at += bytes.readUInt16BE(at + 2) + 2;
  }
  return true;
}

function bytesPerPixel(metadata: ImageMetadata): number {
  return metadata.channels * (metadata.depth === 'ushort' ? 2 : 1);
}

/** Memory an image needs that cannot be decoded line by line, 0 for all others */
function heldBytes(metadata: ImageMetadata, bytes: Buffer): number {
  const pixels = metadata.width * metadata.height;
  // Measured: a lossless WebP takes about twelve bytes per pixel while it is decoded
  if (metadata.format === 'webp' && bytes.includes('VP8L')) {
    return pixels * 12;
  }
  if (metadata.format === 'jpeg' && (metadata.isProgressive || isMultiScanJpeg(bytes))) {
    // All coefficients, two bytes each; 4:2:0 stores the colours at a quarter of the size
    return pixels * (metadata.chromaSubsampling === '4:2:0' ? 3 : metadata.channels * 2);
  }
  const rotated = (metadata.orientation ?? 1) > 1;
  if (metadata.format === 'webp' || metadata.isProgressive || rotated) {
    return pixels * bytesPerPixel(metadata);
  }
  return 0;
}

/** Pixels of the variant in the given width. An extreme ratio makes few source pixels a huge result. */
function variantPixels(size: CoreImageSize, width: number): number {
  const actual = Math.min(width, size.width);
  return (actual * actual * size.height) / size.width;
}

/** The result, or null when it takes longer. The work goes on, so a later request finds it. */
async function inTime<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<null | T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve(null);
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Add to an insertion-ordered map and drop the oldest entry beyond the limit */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > MAX_REMEMBERED_FILES) {
    map.delete(map.keys().next().value);
  }
}

/**
 * One image at a time in the whole process, conversions and lookups of dimensions alike: each holds a stored file in
 * memory, and a hundred lookups at once took more than 700 MB.
 */
const queue: { tail: Promise<unknown>; waiting: number } = { tail: Promise.resolve(), waiting: 0 };

/**
 * Delivers stored images as WebP in the width a page shows them in (`file.imageVariants`).
 *
 * `CoreFileService` creates and uses it; a project calls `getImageVariant()` / `getImageSizeInTime()` there, which check
 * the rights first. This class makes NO access decision: it trusts the source it is given.
 *
 * Variants live in the memory of the process only. Nothing is written to a file store, so deleting a file or changing
 * its rights needs no follow-up here.
 *
 * Every failure ends in `null`, and the caller then delivers the stored file. A conversion can make an image smaller,
 * it can never make one unavailable.
 */
export class CoreImageVariantService {
  protected readonly logger = new Logger(CoreImageVariantService.name);

  /** Finished variants, least recently used first */
  protected readonly variants = new Map<string, Buffer>();
  protected cachedBytes = 0;

  protected readonly running = new Map<string, Promise<Buffer | null>>();
  protected readonly sizes = new Map<string, CoreImageSize>();
  protected readonly runningSizes = new Map<string, Promise<CoreImageSize | null>>();
  protected readonly notConvertible = new Map<string, true>();

  /** `<id>:<width>` of variants that would not be smaller than the stored file, or need too much memory */
  protected readonly notPossible = new Map<string, true>();

  constructor(readonly config: ResolvedImageVariantsConfig) {}

  /**
   * The image as WebP, at most `width` pixels wide and never enlarged. Waits `maxWaitMs` at most, for its turn as well:
   * a store that hangs or a long queue must not keep a page waiting that could show the stored file.
   *
   * @returns null when the stored file has to be delivered instead, also for a width that is not in the list
   */
  async getVariant(source: ImageVariantSource, width: number): Promise<Buffer | null> {
    if (!this.config.widths.includes(width)) {
      return null;
    }
    const key = `${source.id}:${width}`;
    const cached = this.variants.get(key);
    if (cached) {
      this.variants.delete(key);
      this.variants.set(key, cached);
      return cached;
    }
    const running = this.running.get(key);
    if (running) {
      return inTime(running, this.config.maxWaitMs);
    }
    if (this.notConvertible.has(source.id) || this.notPossible.has(key) || this.isBusy()) {
      return null;
    }
    const conversion = this.enqueue(() => this.convert(source, width)).finally(() => this.running.delete(key));
    this.running.set(key, conversion);
    return inTime(conversion, this.config.maxWaitMs);
  }

  /**
   * Dimensions of the image as a browser shows it, so a page can reserve its space before it is loaded.
   *
   * @returns null when they are unknown
   */
  async getSize(source: ImageVariantSource): Promise<CoreImageSize | null> {
    const known = this.sizes.get(source.id);
    if (known) {
      return known;
    }
    const running = this.runningSizes.get(source.id);
    if (running) {
      return running;
    }
    if (this.notConvertible.has(source.id) || this.isBusy()) {
      return null;
    }
    const lookup = this.enqueue(async () => {
      const sharp = await loadSharp();
      const bytes = sharp ? await this.readSource(source) : null;
      return bytes ? this.attempt(source.id, () => this.readSize(sharp, source.id, bytes)) : null;
    }).finally(() => this.runningSizes.delete(source.id));
    this.runningSizes.set(source.id, lookup);
    return lookup;
  }

  /** Whether so many images wait already that the stored file is the faster answer */
  protected isBusy(): boolean {
    return queue.waiting >= this.config.maxWaiting;
  }

  protected async convert(source: ImageVariantSource, width: number): Promise<Buffer | null> {
    const sharp = await loadSharp();
    const bytes = sharp ? await this.readSource(source) : null;
    if (!bytes) {
      return null;
    }
    return this.attempt(source.id, async () => {
      const size = await this.readSize(sharp, source.id, bytes);
      if (!size || this.notConvertible.has(source.id)) {
        return null;
      }
      // This width only, a smaller one may still be fine
      if (variantPixels(size, width) > MAX_VARIANT_PIXELS) {
        remember(this.notPossible, `${source.id}:${width}`, true);
        return null;
      }
      const variant: Buffer = await sharp(bytes, { limitInputPixels: this.config.maxPixels, sequentialRead: true })
        .autoOrient()
        .resize({ width, withoutEnlargement: true })
        .webp({ alphaQuality: 90, quality: this.config.quality, smartSubsample: true })
        .timeout({ seconds: this.config.maxConversionSeconds })
        .toBuffer();
      // Already small and well compressed: the stored file is the better version
      if (variant.length >= bytes.length) {
        remember(this.notPossible, `${source.id}:${width}`, true);
        return null;
      }
      this.store(`${source.id}:${width}`, variant);
      return variant;
    });
  }

  /** A failure here is the image's own, so the file is not tried again */
  protected async attempt<T>(id: string, task: () => Promise<null | T>): Promise<null | T> {
    try {
      return await task();
    } catch (error) {
      remember(this.notConvertible, id, true);
      this.logger.warn(`Image ${id} cannot be converted, it is delivered as stored: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** The stored bytes, or null when this is no image to convert or the store does not answer */
  protected async readSource(source: ImageVariantSource): Promise<Buffer | null> {
    const refuse = (): null => {
      remember(this.notConvertible, source.id, true);
      return null;
    };
    if (!CONVERTIBLE_TYPES.has(source.contentType?.toLowerCase()) || source.length > this.config.maxSourceBytes) {
      return refuse();
    }
    let stream: null | Readable | undefined;
    let expired = false;
    const read = async (): Promise<Buffer | null> => {
      stream = await source.open();
      if (!stream || expired) {
        stream?.destroy();
        return null;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of stream) {
        length += chunk.length;
        // The recorded length may be missing or wrong. Leaving the loop destroys the stream.
        if (length > this.config.maxSourceBytes) {
          return refuse();
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    };
    try {
      // A store that hangs must not block the queue: the framework's streams end after an idle time, a project's own
      // may not
      const reading = read();
      const bytes = await inTime(reading, MAX_READ_MS, () => {
        expired = true;
        stream?.destroy();
        reading.catch(() => undefined);
      });
      if (expired) {
        this.logger.warn(`Image ${source.id} could not be read within ${MAX_READ_MS / 1000} seconds`);
      }
      if (!bytes) {
        return null;
      }
      // Before the decoder sees them: an SVG uploaded as "image/png" can keep it busy for minutes
      if (!hasConvertibleSignature(bytes)) {
        return refuse();
      }
      return bytes[0] === PNG_FIRST_BYTE ? (reducePng(bytes) ?? refuse()) : bytes;
    } catch (error) {
      // The store is busy or unreachable: temporary, so the file is tried again next time
      this.logger.warn(`Image ${source.id} could not be read: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** The dimensions from the header of the image, null for an animated one */
  protected async readSize(sharp: any, id: string, bytes: Buffer): Promise<CoreImageSize | null> {
    // Reads the header only, so the size of the image does not matter here
    const metadata: ImageMetadata = await sharp(bytes, { limitInputPixels: false }).metadata();
    if ((metadata.pages ?? 1) > 1) {
      remember(this.notConvertible, id, true);
      return null;
    }
    const size: CoreImageSize = { height: metadata.autoOrient.height, width: metadata.autoOrient.width };
    remember(this.sizes, id, size);
    // Decided before anything is decoded: running out of memory in native code ends the process, no `catch` sees it
    if (
      metadata.width * metadata.height > this.config.maxPixels ||
      metadata.width * bytesPerPixel(metadata) > MAX_ROW_BYTES ||
      heldBytes(metadata, bytes) > this.config.maxDecodeBytes
    ) {
      remember(this.notConvertible, id, true);
    }
    return size;
  }

  protected store(key: string, variant: Buffer): void {
    this.variants.set(key, variant);
    this.cachedBytes += variant.length;
    for (const [oldest, buffer] of this.variants) {
      if (this.cachedBytes <= this.config.maxCacheBytes) {
        break;
      }
      this.variants.delete(oldest);
      this.cachedBytes -= buffer.length;
    }
  }

  /** Run one task at a time, in the order they were asked for */
  protected enqueue<T>(task: () => Promise<T>): Promise<T> {
    queue.waiting++;
    const result = queue.tail.then(task).finally(() => queue.waiting--);
    queue.tail = result.catch(() => undefined);
    return result;
  }
}
