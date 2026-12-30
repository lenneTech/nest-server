/**
 * Errors reach the log without credentials and personal data (`security.maskErrorLogs`, 11.53.0).
 *
 * @regression   11.53.0 — an error nobody handled was logged as the driver threw it: a duplicate key with the e-mail
 *   address, a failed query with its parameters, a request with its Authorization header.
 * @seen-failing Mutations `error-log-quotes-duplicate-key`, `error-log-keeps-attached-data`,
 *   `error-log-nest-logger-unmasked`, `error-log-keeps-validation-values` and `jwt-redaction-quadratic` in
 *   tests/regression-mutations.json.
 */
import { BadRequestException, Controller, Get, Logger } from '@nestjs/common';
import { ExternalExceptionFilter } from '@nestjs/core/exceptions/external-exception-filter';
import { Test } from '@nestjs/testing';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorForLog, errorTextForLog, installErrorLogMasking } from '../../src/core/common/helpers/error-log.helper';

const EMAIL = 'john.doe@example.com';

/** What the driver throws for a second user with the same address */
function duplicateKeyError(): Error {
  const error = new Error(
    `E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "${EMAIL}" }`,
  );
  error.name = 'MongoServerError';
  return Object.assign(error, { code: 11000, keyPattern: { email: 1 }, keyValue: { email: EMAIL } });
}

beforeEach(() => installErrorLogMasking(true));
afterEach(() => {
  installErrorLogMasking(true);
  vi.restoreAllMocks();
});

describe('errorTextForLog', () => {
  it.each([
    [
      'E11000 duplicate key error index: phone_1 dup key: { phone: "0170 {1}" }',
      'E11000 duplicate key error index: phone_1 dup key: { *** }',
    ],
    [
      'Cast to ObjectId failed for value "geheim" (type string) at path "_id"',
      'Cast to ObjectId failed for value "***" (type string) at path "_id"',
    ],
    ["Duplicate entry 'O'Neil' for key 'users.name'", "Duplicate entry '***' for key 'users.name'"],
    ['Key (phone)=(0170 (1)) already exists.', 'Key (phone)=(***) already exists.'],
    ['invalid input syntax for type uuid: "geheim"', 'invalid input syntax for type uuid: "***"'],
    [
      'Failed query: insert into "users" values ($1)\nparams: John,0170',
      'Failed query: insert into "users" values ($1)\nparams: ***',
    ],
    [
      'User validation failed: age: Path `age` (7) is less than minimum allowed value (18).',
      'User validation failed: age: Path `age` (***) is less than minimum allowed value (18).',
    ],
    [
      'Path `code` (`ge) heim`, length 8) is longer than the maximum allowed length (3).',
      'Path `code` (***) is longer than the maximum allowed length (3).',
    ],
    ['Path `phone` is invalid (0170 (1)).', 'Path `phone` is invalid (***).'],
    [
      'User validation failed: status: `geheim` is not a valid enum value for path `status`.',
      'User validation failed: status: `***` is not a valid enum value for path `status`.',
    ],
    ['Validator failed for path `iban` with value `DE12`', 'Validator failed for path `iban` with value `***`'],
    ['connect failed: mongodb://admin:hunter22@db.internal/app', 'connect failed: mongodb://***@db.internal/app'],
  ])('masks the value in %s', (text, expected) => {
    expect(errorTextForLog(text)).toBe(expected);
  });

  it('leaves a message without values as it is', () => {
    const text = "Cannot read properties of undefined (reading 'id')";
    expect(errorTextForLog(text)).toBe(text);
  });

  it.each(['eyJ', 'dup key: {', ': `', 'Path `a` (', 'Key (a)=(', 'cookie=', 'password', '/reset/', 'a@', 'a_', "'"])(
    'stays fast on a request path made of %s',
    (part) => {
      const start = performance.now();
      errorTextForLog(part.repeat(16_000 / part.length));
      expect(performance.now() - start).toBeLessThan(60);
    },
  );

  it('still masks a JWT, also directly behind other characters', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(20)}.${'b'.repeat(20)}`;
    expect(errorTextForLog(`token ${jwt} and x-${jwt}.`)).toBe('token eyJh...bbbb and x-eyJh...bbbb.');
  });

  it('stays fast and bounded on a huge message', () => {
    const start = performance.now();
    const text = errorTextForLog('Duplicate entry \'dup key: { "'.repeat(20_000));
    expect(text.length).toBeLessThan(20_000);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe('errorForLog', () => {
  it('keeps name, code and stack frames and drops the values, without touching the original', () => {
    const original = duplicateKeyError();
    const logged = errorForLog(original) as any;

    expect(logged).toBeInstanceOf(Error);
    expect(logged).toMatchObject({ code: 11000, name: 'MongoServerError' });
    expect(logged.message).toContain('index: email_1');
    expect(logged.stack).toContain('error-log.spec.ts');
    expect(JSON.stringify({ ...logged, message: logged.message, stack: logged.stack })).not.toContain('john');
    expect(logged.keyValue).toBeUndefined();
    expect((original as any).keyValue).toEqual({ email: EMAIL });
    expect(original.message).toContain(EMAIL);
  });

  it('names path and kind of a Mongoose validation error, never the value', async () => {
    const schema = new mongoose.Schema({
      age: { min: 18, type: Number },
      email: { match: [/^x$/, 'We do not know {VALUE}'], type: String },
      home: { type: mongoose.Schema.Types.ObjectId },
      status: { enum: ['a'], type: String },
    });
    const Model = mongoose.model('ErrorLogProbe', schema);
    const error: any = await new Model({ age: 7331, email: 'geheim', home: 'daheim', status: 'verborgen' })
      .validate()
      .catch((failure) => failure);
    mongoose.deleteModel('ErrorLogProbe');
    expect(error.message).toContain('geheim');
    for (const item of [error, error.errors.email]) {
      const logged = errorForLog(item) as Error;
      expect(logged.message).toContain('email (regexp)');
      expect(`${logged.message}${logged.stack}${JSON.stringify(logged)}`).not.toMatch(/7331|geheim|daheim|verborgen/);
    }
  });

  it('cleans causes and the errors of an AggregateError, also in a cycle', () => {
    const outer = new Error('Import failed', { cause: duplicateKeyError() });
    expect((errorForLog(outer) as any).cause.message).not.toContain(EMAIL);

    const all = new AggregateError([duplicateKeyError(), new Error('other')], 'several');
    expect((errorForLog(all) as any).errors[0].message).not.toContain(EMAIL);
    expect((errorForLog(all) as any).errors[1].message).toBe('other');

    const cyclic: any = duplicateKeyError();
    cyclic.cause = cyclic;
    expect((errorForLog(cyclic) as any).message).not.toContain(EMAIL);
  });

  it('drops an attached request, query parameters and secret-named properties', () => {
    const error = Object.assign(new Error('Request failed with status 401'), {
      apiKey: 'k3Jx9vQm2LpT',
      config: { headers: { Authorization: 'Bearer abc' } },
      parameters: ['John'],
      query: 'insert into users',
      status: 401,
    });
    const logged = errorForLog(error) as any;
    expect(Object.keys(logged).sort()).toEqual(['apiKey', 'status']);
    expect(logged.apiKey).toBe('***');
  });

  it('returns an error without such data, and anything that is no error, as it is', () => {
    const plain = Object.assign(new TypeError('boom'), { code: 'ERR_X', orderNumber: 7 });
    expect(errorForLog(plain)).toBe(plain);
    expect(errorForLog('text')).toBe('text');
  });

  it('returns everything as it is while masking is switched off', () => {
    installErrorLogMasking(false);
    const error = duplicateKeyError();
    expect(errorForLog(error)).toBe(error);
    expect(errorTextForLog(EMAIL)).toBe(EMAIL);
  });
});

describe('what Nest logs for an error nobody handled', () => {
  @Controller()
  class ProbeController {
    @Get('duplicate')
    duplicate() {
      throw duplicateKeyError();
    }

    @Get('bad')
    bad() {
      throw new BadRequestException('no');
    }
  }

  function captureErrors(): any[] {
    const logged: any[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: any) => void logged.push(message));
    return logged;
  }

  it('REST: the cleaned error; the response stays Nest’s own', async () => {
    const app = (await Test.createTestingModule({ controllers: [ProbeController] }).compile()).createNestApplication();
    await app.init();
    const logged = captureErrors();
    try {
      const response = await request(app.getHttpServer()).get('/duplicate').expect(500);
      expect(response.body).toEqual({ message: 'Internal server error', statusCode: 500 });
      expect(logged).toHaveLength(1);
      expect(logged[0]).toBeInstanceOf(Error);
      expect(logged[0].stack).not.toContain(EMAIL);
      expect(logged[0].message).toContain('E11000');
      await request(app.getHttpServer()).get('/bad').expect(400);
    } finally {
      await app.close();
    }
  });

  it('GraphQL: the cleaned error, while the original is thrown on', () => {
    const logged = captureErrors();
    const error = duplicateKeyError();
    expect(() => new ExternalExceptionFilter().catch(error, undefined as any)).toThrow(error);
    expect(logged[0].message).not.toContain(EMAIL);
  });
});
