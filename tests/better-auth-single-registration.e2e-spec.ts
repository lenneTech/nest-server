/**
 * The Better-Auth middlewares run once per request in IAM-only mode with GraphQL on.
 *
 * `CoreBetterAuthModule` is `@Global()`. The IAM-only GraphQL driver imported the module CLASS as well
 * (`imports: [CoreBetterAuthModule]` in `buildIamOnlyGraphQlDriver()`), which made Nest create a second instance of
 * it. That instance received the global `CoreBetterAuthService`, so its `configure()` registered every middleware under
 * the base path again: session middleware, path guard, rate limiter, API forwarding — each ran twice per request, and
 * `betterAuth.rateLimit` counted every request twice (20 per minute became 10). With `graphQl: false` the driver is
 * not built and the numbers were right, which is how it went unnoticed.
 */
import { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule } from '../src';
import { ConfigService } from '../src/core/common/services/config.service';
import { apiTokenIamConfig, bootApiTokenIamApp } from './helpers/api-token-e2e.helpers';

describe('Better-Auth middlewares run once per request with GraphQL on (e2e)', () => {
  let app: NestExpressApplication;
  let previousConfig: any;

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const base = apiTokenIamConfig('iam-single-registration', {});
    expect(base.graphQl, 'this case needs GraphQL on').not.toBe(false);
    app = await bootApiTokenIamApp({
      ...base,
      betterAuth: { ...base.betterAuth, rateLimit: { max: 10, windowSeconds: 60 } },
    });
  });

  afterAll(async () => {
    await app?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  /**
   * @regression   12.20.1 — the IAM-only GraphQL driver imported the `@Global()` `CoreBetterAuthModule` a second time, so
   *   every middleware under the base path ran twice and the rate limiter counted each request twice.
   * @seen-failing Import `CoreBetterAuthModule` again in `buildIamOnlyGraphQlDriver()` (src/core.module.ts) —
   *   registered as mutation `iam-graphql-driver-registers-better-auth-twice` in tests/regression-mutations.json.
   */
  it('counts one request as one against betterAuth.rateLimit on a route the controller answers', async () => {
    // A route Better-Auth answers itself ends in the first chain's API middleware, so the second chain never ran
    // there; the controller's routes (sign-in, sign-up, sign-out) and every route outside the base path went through
    // both. Sign-in is a strict endpoint: half of `max`.
    const signIn = () =>
      request(app.getHttpServer())
        .post('/iam/sign-in/email')
        .send({ email: `single-registration-${Date.now()}@test.com`, password: 'NoSuchUser123!' });

    const first = await signIn();
    expect(first.headers['x-ratelimit-limit']).toBe('5');
    expect(first.headers['x-ratelimit-remaining'], 'one request, one hit').toBe('4');

    const second = await signIn();
    expect(second.headers['x-ratelimit-remaining']).toBe('3');
  });
});
