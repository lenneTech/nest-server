/**
 * Better-Auth's own rate limit (on by default in production) keys on the client IP it reads from `X-Forwarded-For`,
 * and only when that header holds exactly one address (`getIPFromHeader()`, better-auth 1.7.16). Everything else lands in
 * one shared counter per path, `no-trusted-ip|<path>`: 3 per 10 s on sign-in and two-factor routes for ALL clients.
 *
 * Since 11.46.14 every request nest-server hands to Better-Auth's handler carries `request.ip` as that header once the
 * application decided its proxy chain (`trustProxy`), so Better-Auth counts the address the framework's own limiters
 * count; without a decision the header passes as it arrived. The 2FA branch of `POST /iam/sign-in/email` built its
 * handler request with no client IP at all, so every 2FA sign-in of every user shared one counter.
 *
 * The assertions run Better-Auth's own `getIPFromHeader()` on what nest-server produces, so a change of Better-Auth's
 * rule on an upgrade shows here.
 */
import { getIPFromHeader } from '@better-auth/core/utils/ip';
import { Logger } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import { TrustProxyUndecidedError } from '../../src/core/common/services/core-trust-proxy.initializer';
import {
  applyBetterAuthClientIp,
  betterAuthForwardedFor,
  isClientIpDecided,
} from '../../src/core/modules/better-auth/core-better-auth-client-ip.helper';
import { toWebRequest } from '../../src/core/modules/better-auth/core-better-auth-web.helper';
import {
  BETTER_AUTH_CONFIG,
  BETTER_AUTH_COOKIE_DOMAIN,
  BETTER_AUTH_INSTANCE,
} from '../../src/core/modules/better-auth/core-better-auth.constants';
import { CoreBetterAuthController } from '../../src/core/modules/better-auth/core-better-auth.controller';
import { CoreBetterAuthModule } from '../../src/core/modules/better-auth/core-better-auth.module';
import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';

import type { Request, Response } from 'express';

/** REPLACE the static config, so a trustProxy of one test never satisfies the next */
const useConfig = (config: Record<string, unknown>) =>
  ConfigService.setConfig(config as any, { reInit: true, warn: false });

/** An Express request as far as the helpers read it: `ip` is what Express resolved under the app's `trust proxy` */
function expressRequest(options: {
  forwardedFor?: string | string[];
  ip?: string;
  trustProxySetting?: unknown;
}): Request {
  const headers: Record<string, unknown> = { host: 'api.example.com' };
  if (options.forwardedFor !== undefined) {
    headers['x-forwarded-for'] = options.forwardedFor;
  }
  return {
    app: { get: (name: string) => (name === 'trust proxy' ? (options.trustProxySetting ?? false) : undefined) },
    headers,
    ip: options.ip,
    method: 'GET',
    originalUrl: '/iam/get-session',
    url: '/iam/get-session',
  } as unknown as Request;
}

describe('the client IP nest-server hands to Better-Auth (11.46.14)', () => {
  afterEach(() => {
    useConfig({});
    vi.restoreAllMocks();
  });

  it('is request.ip once trustProxy is configured, whatever the client wrote into X-Forwarded-For', () => {
    useConfig({ trustProxy: 1 });
    // Express resolved 203.0.113.7 from the proxy's entry; the client prepended its own choice
    const req = expressRequest({ forwardedFor: '6.6.6.6, 203.0.113.7', ip: '203.0.113.7' });

    expect(isClientIpDecided(req)).toBe(true);
    expect(betterAuthForwardedFor(req)).toBe('203.0.113.7');
    expect(getIPFromHeader(betterAuthForwardedFor(req)!)).toBe('203.0.113.7');
  });

  it('is the socket address with trustProxy false, and request.ip when main.ts set Express trust proxy itself', () => {
    useConfig({ trustProxy: false });
    expect(betterAuthForwardedFor(expressRequest({ forwardedFor: '6.6.6.6', ip: '198.51.100.4' }))).toBe(
      '198.51.100.4',
    );

    useConfig({});
    const viaMainTs = expressRequest({
      forwardedFor: '6.6.6.6, 198.51.100.9',
      ip: '198.51.100.9',
      trustProxySetting: 1,
    });
    expect(betterAuthForwardedFor(viaMainTs)).toBe('198.51.100.9');
  });

  it('passes the header unchanged while no proxy chain is decided, so Better-Auth applies its own rule', () => {
    useConfig({});
    expect(isClientIpDecided(expressRequest({}))).toBe(false);
    expect(betterAuthForwardedFor(expressRequest({ forwardedFor: '203.0.113.7', ip: '10.0.0.1' }))).toBe('203.0.113.7');
    expect(betterAuthForwardedFor(expressRequest({ forwardedFor: ['203.0.113.7', '10.0.0.2'], ip: '10.0.0.1' }))).toBe(
      '203.0.113.7, 10.0.0.2',
    );
    expect(betterAuthForwardedFor(expressRequest({ ip: '10.0.0.1' }))).toBeUndefined();
    // Better-Auth's rule for such a header: no client IP, i.e. the shared counter
    expect(getIPFromHeader('203.0.113.7, 10.0.0.2')).toBeNull();
  });

  it('never falls back to the client-written header when the decided address is missing', () => {
    useConfig({ trustProxy: 1 });
    const headers = new Headers({ 'x-forwarded-for': '6.6.6.6' });

    applyBetterAuthClientIp(headers, expressRequest({ forwardedFor: '6.6.6.6', ip: undefined }));

    expect(headers.has('x-forwarded-for')).toBe(false);
  });

  /**
   * @regression   11.46.14 — every request nest-server forwarded to Better-Auth's handler carried X-Forwarded-For as the
   *   client sent it. Behind a proxy that appends to the header, or for a server-side call without it, Better-Auth
   *   found no client IP and counted every client in one bucket per path (3 per 10 s on two-factor routes for all).
   * @seen-failing Drop the applyBetterAuthClientIp() call from toWebRequest()
   *   (src/core/modules/better-auth/core-better-auth-web.helper.ts) — registered as mutation
   *   `better-auth-forward-raw-client-ip` in tests/regression-mutations.json.
   */
  it('reaches the request toWebRequest() builds for the handler', async () => {
    useConfig({ trustProxy: 1 });
    const req = expressRequest({ forwardedFor: '6.6.6.6, 203.0.113.7', ip: '203.0.113.7' });

    const webRequest = await toWebRequest(req, { baseUrl: 'https://api.example.com' });

    expect(webRequest.headers.get('x-forwarded-for')).toBe('203.0.113.7');
    expect(getIPFromHeader(webRequest.headers.get('x-forwarded-for')!)).toBe('203.0.113.7');
  });

  /**
   * @regression   11.46.14 — the 2FA branch of POST /iam/sign-in/email built its request for Better-Auth's handler with
   *   Content-Type and Origin only. In production every 2FA sign-in of every user then counted against ONE counter,
   *   `no-trusted-ip|/sign-in/email`, 3 per 10 s.
   * @seen-failing Drop the applyBetterAuthClientIp() call from the 2FA branch of CoreBetterAuthController.signIn()
   *   (src/core/modules/better-auth/core-better-auth.controller.ts) — registered as mutation
   *   `two-factor-sign-in-without-client-ip` in tests/regression-mutations.json.
   */
  it('reaches the handler request of a sign-in that needs a second factor', async () => {
    useConfig({ trustProxy: 1 });
    let handlerRequest: globalThis.Request | undefined;
    const betterAuthService = {
      getApi: () => ({ signInEmail: async () => ({ twoFactorRedirect: true }) }),
      isEnabled: () => true,
      getBasePath: () => '/iam',
      getBaseUrl: () => 'https://api.example.com',
      getInstance: () => ({
        handler: async (request: globalThis.Request) => {
          handlerRequest = request;
          return new globalThis.Response(null, { status: 200 });
        },
      }),
    };
    const controller = Object.create(CoreBetterAuthController.prototype, {
      betterAuthService: { value: betterAuthService },
      checkEmailVerificationByEmail: { value: async () => undefined },
      logger: { value: { debug: () => undefined, error: () => undefined, warn: () => undefined } },
      userMapper: {
        value: { migrateAccountToIam: async () => false, normalizePasswordForIam: (password: string) => password },
      },
    }) as CoreBetterAuthController;
    const req = {
      ...expressRequest({ forwardedFor: '6.6.6.6, 203.0.113.7', ip: '203.0.113.7' }),
      method: 'POST',
      originalUrl: '/iam/sign-in/email',
    } as unknown as Request;
    const res = { setHeader: () => undefined } as unknown as Response;

    const result = await controller.signIn(req, res, { email: 'user@example.com', password: 'secret' } as any);

    expect(result.requiresTwoFactor).toBe(true);
    expect(handlerRequest?.headers.get('x-forwarded-for')).toBe('203.0.113.7');
  });

  describe('boot warning', () => {
    /** A CoreBetterAuthService whose Better-Auth context resolved the given rate limit and ipAddress options */
    function serviceWith(context: { ipAddress?: Record<string, unknown>; rateLimitEnabled: boolean }) {
      const warnings: string[] = [];
      const service = Object.create(CoreBetterAuthService.prototype, {
        getInstance: {
          value: () => ({
            $context: Promise.resolve({
              options: { advanced: { ipAddress: context.ipAddress } },
              rateLimit: { enabled: context.rateLimitEnabled },
            }),
          }),
        },
        isEnabled: { value: () => true },
        logger: { value: { warn: (message: string) => warnings.push(message) } },
      }) as CoreBetterAuthService;
      return { service, warnings };
    }

    const warn = async (service: CoreBetterAuthService) =>
      (service as unknown as { warnUndecidedClientIp(): Promise<void> }).warnUndecidedClientIp();

    it('warns when Better-Auth limits by IP and trustProxy is not set', async () => {
      useConfig({});
      const { service, warnings } = serviceWith({ rateLimitEnabled: true });

      await warn(service);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('trustProxy');
      expect(warnings[0]).toContain('ONE counter per path');
    });

    /**
     * @regression   11.53.0 — Better-Auth's own limiter counted all clients of an undecided deployment together, and the
     *   application only warned.
     * @seen-failing Drop the refusal in warnUndecidedClientIp() of
     *   src/core/modules/better-auth/core-better-auth.service.ts — registered as mutation
     *   `better-auth-client-ip-undecided-deployment-starts` in tests/regression-mutations.json.
     */
    it('refuses to start a deployment that has not decided it', async () => {
      const behindExpress = (trustProxy: unknown) => {
        const { service, warnings } = serviceWith({ rateLimitEnabled: true });
        const express = { get: () => trustProxy, set: () => undefined };
        Object.defineProperty(service, 'httpAdapterHost', { value: { httpAdapter: { getInstance: () => express } } });
        return { service, warnings };
      };

      useConfig({ env: 'production' });
      await expect(warn(behindExpress(false).service)).rejects.toThrow('trustProxy');

      const setInMain = behindExpress(1);
      await warn(setInMain.service);
      expect(setInMain.warnings).toEqual([]);
    });

    /**
     * @regression   11.53.0 — CoreBetterAuthModule builds the service in a factory, and Nest injects no properties into
     *   what a factory returns: the service never saw Express, so no real application was refused.
     * @seen-failing Drop the assignment of the host in serviceProvider() of
     *   src/core/modules/better-auth/core-better-auth.module.ts — registered as mutation
     *   `better-auth-service-without-http-adapter` in tests/regression-mutations.json.
     */
    it('refuses it in an application Nest assembled', async () => {
      useConfig({ env: 'production' });
      const instance = {
        $context: Promise.resolve({ options: {}, rateLimit: { enabled: true } }),
        options: { emailAndPassword: { enabled: true } },
      };
      const boot = async (trustProxy?: number) => {
        // The provider the module registers itself
        const service = (CoreBetterAuthModule as any).serviceProvider();
        const fixture = await Test.createTestingModule({
          providers: [
            service,
            { provide: BETTER_AUTH_INSTANCE, useValue: instance },
            { provide: BETTER_AUTH_CONFIG, useValue: { jwt: false } },
            { provide: BETTER_AUTH_COOKIE_DOMAIN, useValue: 'example.com' },
            { provide: getConnectionToken(), useValue: {} },
          ],
        }).compile();
        const app = fixture.createNestApplication<NestExpressApplication>();
        if (trustProxy) {
          app.set('trust proxy', trustProxy);
        }
        await app.init();
        await app.close();
      };

      await expect(boot()).rejects.toThrow(TrustProxyUndecidedError);
      await expect(boot(1)).resolves.toBeUndefined();
    });

    it('stays quiet with trustProxy, with the project’s own ipAddress settings, and without the limit', async () => {
      useConfig({ trustProxy: false });
      const decided = serviceWith({ rateLimitEnabled: true });
      await warn(decided.service);

      useConfig({});
      const ownHeaders = serviceWith({ ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] }, rateLimitEnabled: true });
      await warn(ownHeaders.service);
      const ownProxies = serviceWith({ ipAddress: { trustedProxies: ['10.0.0.0/8'] }, rateLimitEnabled: true });
      await warn(ownProxies.service);
      const off = serviceWith({ rateLimitEnabled: false });
      await warn(off.service);

      expect([...decided.warnings, ...ownHeaders.warnings, ...ownProxies.warnings, ...off.warnings]).toEqual([]);
    });
  });

  /**
   * Only the operator knows how many proxies sit in front of a deployment, but a request shows when the decided value
   * does not fit it. Runs Express' own trust compiler: a real application with `trust proxy` set as
   * CoreTrustProxyInitializer sets it.
   */
  describe('report of a proxy chain that does not fit the deployment', () => {
    function trustingApp(trust: unknown) {
      const app = express();
      app.set('trust proxy', trust);
      return app;
    }

    function chainRequest(app: ReturnType<typeof express>, peer: string, forwardedFor?: string): Request {
      return { ...expressRequest({ forwardedFor }), app, socket: { remoteAddress: peer } } as unknown as Request;
    }

    const handOver = (req: Request) => applyBetterAuthClientIp(new Headers(), req);

    it('reports an API reachable without a proxy once, never a health check from a private address', () => {
      const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      useConfig({ trustProxy: 1 });
      const app = trustingApp(1);

      handOver(chainRequest(app, '10.0.0.7'));
      expect(warnings).not.toHaveBeenCalled();

      handOver(chainRequest(app, '::ffff:203.0.113.7'));
      handOver(chainRequest(app, '198.51.100.4'));

      expect(warnings).toHaveBeenCalledTimes(1);
      expect(String(warnings.mock.calls[0][0])).toContain('reachable without a reverse proxy');
      expect(String(warnings.mock.calls[0][0])).toContain('NSC__TRUST_PROXY=false');
      expect(String(warnings.mock.calls[0][0])).not.toContain('203.0.113.7');
    });

    it('stays quiet where the chain fits, also for a client that writes its own header', () => {
      const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      useConfig({ trustProxy: 1 });
      const app = trustingApp(1);

      handOver(chainRequest(app, '10.0.1.5', '203.0.113.7')); // one reverse proxy
      handOver(chainRequest(app, '10.0.1.5', '10.9.9.9, 203.0.113.7')); // a client's own private entry, appended to
      handOver(chainRequest(app, '198.51.100.20', '203.0.113.7')); // a CDN connecting directly
      handOver(chainRequest(app, '100.64.3.9', '203.0.113.7')); // Kubernetes pod network (CGNAT range)

      useConfig({ trustProxy: 'loopback, uniquelocal' });
      handOver(chainRequest(trustingApp('loopback, uniquelocal'), '10.0.1.5', '203.0.113.7'));

      expect(warnings).not.toHaveBeenCalled();
    });

    it('reports a private hop it does not trust: false behind a proxy, one hop too few behind a load balancer', () => {
      const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      useConfig({ trustProxy: false });
      handOver(chainRequest(trustingApp(false), '127.0.0.1', '203.0.113.7'));
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(String(warnings.mock.calls[0][0])).toContain('does not trust');

      useConfig({ trustProxy: 1 });
      handOver(chainRequest(trustingApp(1), '10.0.2.9', '203.0.113.7, 10.0.0.5'));
      expect(warnings).toHaveBeenCalledTimes(2);

      useConfig({ trustProxy: 2 });
      handOver(chainRequest(trustingApp(2), '10.0.2.9', '203.0.113.7, 10.0.0.5'));
      expect(warnings).toHaveBeenCalledTimes(2);
    });
  });
});
