/**
 * A response whose headers have left already cannot carry an error any more. What the framework's exception filters do
 * with it decides what the client receives:
 *
 * - ended, a chunked body that broke halfway reaches the client as a complete, shorter body (a truncated file that looks
 *   whole);
 * - destroyed, the client sees the connection end and knows the answer is incomplete.
 *
 * NestJS 12.7 destroys such a response in its own exception filter. `DatabaseUnavailableFilter` and
 * `MongooseCastErrorFilter` claim their errors before Nest's filter and ended it, and `HttpExceptionLogFilter` threw
 * ERR_HTTP_HEADERS_SENT from inside the filter. All three now go through `abortSentResponse()`. The helper is checked
 * against a real HTTP client, because "destroyed" only means something by what arrives on the other side.
 */
import { ArgumentsHost, Logger, NotFoundException } from '@nestjs/common';
import { MongoServerSelectionError } from 'mongodb';
import mongoose from 'mongoose';
import { createServer, get, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseUnavailableFilter } from '../../src/core/common/filters/database-unavailable.filter';
import { HttpExceptionLogFilter } from '../../src/core/common/filters/http-exception-log.filter';
import { MongooseCastErrorFilter } from '../../src/core/common/filters/mongoose-cast-error.filter';
import { abortSentResponse, REPLACED_END_GRACE_MS } from '../../src/core/common/helpers/client-gone.helper';

import type { AddressInfo } from 'node:net';

/** What a real HTTP client received: the body, and whether the response ended as a complete message. */
async function receive(handler: (res: ServerResponse) => void): Promise<{ body: string; complete: boolean }> {
  const server = createServer((_req, res) => handler(res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const request = get({ agent: false, host: '127.0.0.1', path: '/', port }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        // An aborted response emits "error" (ECONNRESET) before "close"; the verdict is `complete` either way
        res.on('error', () => undefined);
        res.on('close', () => resolve({ body, complete: res.complete }));
      });
      request.on('error', reject);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A Node-like response whose headers have left: its methods sit on the prototype, as on a real `ServerResponse`. */
function sentResponse() {
  const methods = { destroy: vi.fn(), end: vi.fn(), json: vi.fn(), setHeader: vi.fn(), status: vi.fn() };
  const response = Object.assign(Object.create(methods), { headersSent: true, writableEnded: false });
  return { methods, response };
}

function httpHost(response: unknown, request: Record<string, unknown>): ArgumentsHost {
  return {
    getArgByIndex: (index: number) => [request, response][index],
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
}

const probeSchema = new mongoose.Schema({ owner: { type: mongoose.Schema.Types.ObjectId } });
const ProbeModel: mongoose.Model<mongoose.InferSchemaType<typeof probeSchema>> =
  mongoose.models.AbortSentResponseProbe || mongoose.model('AbortSentResponseProbe', probeSchema);

/** A real CastError from Mongoose's own query casting */
function castErrorFor(filter: Record<string, unknown>): mongoose.Error.CastError {
  try {
    // Query#cast() runs the cast a query would run before it is sent; its typings do not declare a plain filter
    (ProbeModel.find() as unknown as { cast(model: unknown, filter: Record<string, unknown>): unknown }).cast(
      ProbeModel,
      filter,
    );
  } catch (error) {
    if (error instanceof mongoose.Error.CastError) {
      return error;
    }
    throw error;
  }
  throw new Error(`Filter ${JSON.stringify(filter)} did not fail to cast`);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('abortSentResponse()', () => {
  /**
   * @regression   12.19.3 — the framework's exception filters ENDED a response whose headers had left, so a chunked
   *   body that broke halfway reached the client as a complete, shorter body.
   * @seen-failing End instead of destroy the open response in abortSentResponse() in
   *   src/core/common/helpers/client-gone.helper.ts — registered as mutation `sent-response-ended-not-destroyed` in
   *   tests/regression-mutations.json.
   */
  it('destroys an open response, so the client does not receive a broken body as complete', async () => {
    const received = await receive((res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('first half', () => abortSentResponse(res as never));
    });

    expect(received.body).toBe('first half');
    expect(received.complete).toBe(false);
  });

  /**
   * @regression   12.19.3 — a middleware that replaces end() (compression, express-session) holds back the end of a
   *   COMPLETE response; destroying it at once cut that response off.
   * @seen-failing Destroy a response with a replaced end() at once in abortSentResponse() in
   *   src/core/common/helpers/client-gone.helper.ts — registered as mutation `sent-response-replaced-end-cut-off` in
   *   tests/regression-mutations.json.
   */
  it('lets a response whose end() a middleware replaced finish within the grace period', async () => {
    const received = await receive((res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('part-', () => {
        const originalEnd = res.end.bind(res);
        // What compression does: the end is held back until the body is compressed
        Object.assign(res, {
          end: (chunk: string) => {
            setTimeout(() => originalEnd(chunk), 50);
            return res;
          },
        });
        res.end('done');
        abortSentResponse(res as never);
      });
    });

    expect(received).toEqual({ body: 'part-done', complete: true });
  });

  it('destroys a response with a replaced end() that does not end within the grace period', () => {
    vi.useFakeTimers();
    const response = { destroy: vi.fn(), end: vi.fn(), once: vi.fn(), writableEnded: false };

    abortSentResponse(response as never);
    vi.advanceTimersByTime(REPLACED_END_GRACE_MS - 1);
    expect(response.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(response.destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps a response that closed within the grace period', () => {
    vi.useFakeTimers();
    const response = { destroy: vi.fn(), end: vi.fn(), once: vi.fn(), writableEnded: false };

    abortSentResponse(response as never);
    const [event, onClose] = response.once.mock.calls[0];
    expect(event).toBe('close');
    onClose();
    vi.advanceTimersByTime(REPLACED_END_GRACE_MS);

    expect(response.destroy).not.toHaveBeenCalled();
  });

  it('leaves a response its writer has ended', () => {
    const { methods, response } = sentResponse();
    response.writableEnded = true;

    abortSentResponse(response);

    expect(methods.destroy).not.toHaveBeenCalled();
    expect(methods.end).not.toHaveBeenCalled();
  });

  it('ends a response that is no Node response, as Nest does', () => {
    const response = { end: vi.fn() };

    abortSentResponse(response as never);

    expect(response.end).toHaveBeenCalledTimes(1);
  });
});

describe('exception filters on a response whose headers have left', () => {
  /**
   * @regression   12.19.3 — DatabaseUnavailableFilter ended a streamed answer that broke on a database outage, so the
   *   client received the truncated body as complete.
   * @seen-failing End the response instead of abortSentResponse() in DatabaseUnavailableFilter.catch() in
   *   src/core/common/filters/database-unavailable.filter.ts — registered as mutation `database-outage-sent-response-ended`
   *   in tests/regression-mutations.json.
   */
  it('DatabaseUnavailableFilter destroys the response and sets no header', () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { methods, response } = sentResponse();
    const outage = new MongoServerSelectionError('connect ECONNREFUSED 192.0.2.10:27017', {
      servers: new Map(),
      type: 'Unknown',
    } as unknown as ConstructorParameters<typeof MongoServerSelectionError>[1]);

    new DatabaseUnavailableFilter().catch(outage, httpHost(response, { method: 'GET', originalUrl: '/files/x' }));

    expect(methods.destroy).toHaveBeenCalledTimes(1);
    expect(methods.end).not.toHaveBeenCalled();
    expect(methods.setHeader).not.toHaveBeenCalled();
    expect(methods.status).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.19.3 — MongooseCastErrorFilter ended a response whose headers had left, passing a partial body
   *   off as complete.
   * @seen-failing End the response instead of abortSentResponse() in MongooseCastErrorFilter.catchHttp() in
   *   src/core/common/filters/mongoose-cast-error.filter.ts — registered as mutation `cast-error-sent-response-ended`
   *   in tests/regression-mutations.json.
   */
  it('MongooseCastErrorFilter destroys the response for a client value', () => {
    const { methods, response } = sentResponse();

    new MongooseCastErrorFilter().catch(castErrorFor({ _id: 'bad' }), httpHost(response, { params: { id: 'bad' } }));

    expect(methods.destroy).toHaveBeenCalledTimes(1);
    expect(methods.end).not.toHaveBeenCalled();
    expect(methods.status).not.toHaveBeenCalled();
  });

  it('MongooseCastErrorFilter destroys the response for a server value too', () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { methods, response } = sentResponse();

    new MongooseCastErrorFilter().catch(castErrorFor({ _id: 'stored-broken-id' }), httpHost(response, { params: {} }));

    expect(methods.destroy).toHaveBeenCalledTimes(1);
    expect(methods.status).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.19.3 — HttpExceptionLogFilter wrote a status and a body onto a response whose headers had left and
   *   threw ERR_HTTP_HEADERS_SENT from inside the filter.
   * @seen-failing Drop the headersSent branch from HttpExceptionLogFilter.catch() in
   *   src/core/common/filters/http-exception-log.filter.ts — registered as mutation
   *   `http-exception-sent-response-rewritten` in tests/regression-mutations.json.
   */
  it('HttpExceptionLogFilter destroys the response instead of writing a second one', () => {
    const { methods, response } = sentResponse();

    expect(() =>
      new HttpExceptionLogFilter().catch(
        new NotFoundException(),
        httpHost(response, { method: 'GET', originalUrl: '/x' }),
      ),
    ).not.toThrow();

    expect(methods.destroy).toHaveBeenCalledTimes(1);
    expect(methods.status).not.toHaveBeenCalled();
    expect(methods.json).not.toHaveBeenCalled();
  });
});
