import { Injectable, Logger, OnApplicationBootstrap, OnModuleInit, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { isDeployedEnv } from '../helpers/cookies.helper.js';
import { IServerOptions } from '../interfaces/server-options.interface.js';
import { ConfigService } from './config.service.js';

/**
 * The refusal of a deployment that limits by client IP without having decided its proxy chain (12.25.0). Shared with
 * Better-Auth's own limiter, which resolves only after the instance is built.
 */
export class TrustProxyUndecidedError extends Error {
  constructor(limiters: string[]) {
    super(
      `Refusing to start: ${limiters.join(', ')} limits by client IP, but \`trustProxy\` is not set. Behind a reverse ` +
        'proxy every request then carries the PROXY address, so all clients share one limit: one attacker locks ' +
        'everybody out of sign-in. Decide it in the server options: `trustProxy: 1` (or NSC__TRUST_PROXY=1) for one ' +
        'reverse proxy in front of this app, the number of hops for more, `trustProxy: false` if nothing proxies it. ' +
        "Express' own `app.set('trust proxy', …)` in main.ts counts as well.",
    );
    this.name = TrustProxyUndecidedError.name;
  }
}

/** Express setting name — the string Express itself keys the compiled trust function off */
const TRUST_PROXY = 'trust proxy';

/** The Express application behind the adapter, or `undefined` for a non-Express adapter or without an HTTP server */
export function expressAppOf(
  host: HttpAdapterHost | undefined,
): undefined | { get: (name: string) => any; set: (name: string, value: any) => void } {
  const instance = host?.httpAdapter?.getInstance?.();
  return typeof instance?.set === 'function' && typeof instance?.get === 'function' ? instance : undefined;
}

/**
 * Applies `ServerOptions.trustProxy` to the underlying Express app, and warns when an IP-keyed
 * rate limiter runs without it.
 *
 * This lives in a CoreModule provider rather than in `main.ts` so a consumer inherits it by
 * upgrading, without editing its bootstrap. It works because `HttpAdapterHost` already holds the
 * adapter by the time providers are instantiated — `NestFactory` calls `container.setHttpAdapter()`
 * before the dependency scan — and `req.ip` is computed per request, so setting it any time before
 * `listen()` is early enough.
 *
 * Registered as a CoreModule provider; consumers never interact with it.
 */
@Injectable()
export class CoreTrustProxyInitializer implements OnApplicationBootstrap, OnModuleInit {
  protected readonly logger = new Logger(CoreTrustProxyInitializer.name);

  constructor(@Optional() protected readonly httpAdapterHost?: HttpAdapterHost) {}

  /**
   * Apply the configured value, if there is one.
   *
   * Only when configured: module init runs inside `app.init()`, i.e. AFTER `main.ts`, so applying
   * an unset value would silently overwrite a consumer's own `app.set('trust proxy', fn)` — which
   * is the documented escape hatch for the predicate form this option does not accept.
   */
  onModuleInit(): void {
    const configured = this.getConfigured();
    if (configured === undefined) {
      return;
    }

    const app = this.getExpressApp();
    if (!app) {
      // Fastify and non-HTTP contexts have no equivalent setting; there is nothing to apply and
      // nothing the consumer can do about it, so this stays silent rather than warning per boot.
      return;
    }

    app.set(TRUST_PROXY, configured);
    this.logger.log(
      `Express "trust proxy" set to ${JSON.stringify(configured)} — request.ip follows X-Forwarded-For accordingly`,
    );
  }

  /**
   * Report at boot that a rate limiter is keyed on an IP the app cannot actually determine: a deployment refuses to
   * start (12.25.0), a local environment gets a warning.
   *
   * Runs in `onApplicationBootstrap` so every `onModuleInit` — including the limiters' own
   * auto-configuration — has completed, and reads the LIVE Express setting rather than the config
   * so a consumer who set it by hand in `main.ts` is not nagged.
   *
   * The failure this names is silent by construction: nothing in the request path can tell that
   * every caller resolved to the same address, so without this line the first symptom is users
   * being locked out of sign-in with no matching attack in the logs.
   */
  onApplicationBootstrap(): void {
    const limiters = this.enabledIpRateLimiters();
    if (this.getConfigured() !== undefined || !limiters.length) {
      return;
    }

    const app = this.getExpressApp();
    if (!app || app.get(TRUST_PROXY)) {
      return;
    }

    if (isDeployedEnv(ConfigService.getFastButReadOnly<string>('env'))) {
      throw new TrustProxyUndecidedError(limiters);
    }

    this.logger.warn(
      `Rate limiting is enabled (${limiters.join(', ')}) but Express "trust proxy" is not set. ` +
        'Behind a reverse proxy (Caddy, nginx, a Kubernetes ingress) request.ip is then the PROXY address for every ' +
        'request, so every client behind a reverse proxy shares one bucket and the limit throttles all of them at ' +
        'once. Set `trustProxy` in your server options to the number of proxy hops in front of this app ' +
        '(e.g. `trustProxy: 1`), or `trustProxy: false` if nothing proxies it — which also silences this warning.',
    );
  }

  /**
   * Which IP-keyed limiters are on.
   *
   * Read from config rather than injected, so this provider stays free of import edges to the auth,
   * better-auth and throttler modules. All three follow "presence implies enabled" (`throttler` also
   * takes `true`). The AI limiter is deliberately absent: it keys on the user id, so `trust proxy`
   * does not affect it.
   */
  protected enabledIpRateLimiters(): string[] {
    return (['auth.rateLimit', 'betterAuth.rateLimit', 'throttler'] as const).filter((path) => {
      const config = ConfigService.getFastButReadOnly<{ enabled?: boolean } | boolean>(path);
      if (config === undefined || config === null || config === false) {
        return false;
      }
      return typeof config === 'boolean' ? config : config.enabled !== false;
    });
  }

  /** The configured value, or `undefined` when the consumer did not set one */
  protected getConfigured(): IServerOptions['trustProxy'] {
    return ConfigService.getFastButReadOnly<IServerOptions['trustProxy']>('trustProxy');
  }

  /** The Express application, or `undefined` for a non-Express adapter */
  protected getExpressApp(): undefined | { get: (name: string) => any; set: (name: string, value: any) => void } {
    return expressAppOf(this.httpAdapterHost);
  }
}
