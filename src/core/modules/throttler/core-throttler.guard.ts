import { ExecutionContext, Injectable } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { normalizeIp, ThrottlerGuard } from '@nestjs/throttler';

import { resolveGuardRequest } from '../../common/helpers/execution-context-request.helper.js';
import { THROTTLER_LIMIT_METADATA } from './core-throttler.constants.js';

/**
 * Whether `@Throttle()` names the throttler `name` on the route's method or controller — what `routes: 'decorated'`
 * limits. `@Throttle()` writes its metadata for every key it names, also for `@Throttle({ default: {} })` (the
 * throttler's own limits), so presence is the test, not a value.
 */
export function isThrottleDecorated(context: ExecutionContext, name: string): boolean {
  const key = THROTTLER_LIMIT_METADATA + name;
  const handler = context.getHandler?.();
  const controller = context.getClass?.();
  return (!!handler && Reflect.hasMetadata(key, handler)) || (!!controller && Reflect.hasMetadata(key, controller));
}

/**
 * The rate limit guard of the `throttler` configuration (DEV-4431): `@nestjs/throttler`'s `ThrottlerGuard`, adapted to
 * the framework.
 *
 * - **Every transport resolves its request like the role guards do** (`resolveGuardRequest()`): REST, GraphQL over
 *   HTTP, and agent function / MCP calls that run inside a request. `ThrottlerGuard` itself reads
 *   `switchToHttp()`, which on a GraphQL context yields the resolver root.
 * - **Counted per client IP** as `request.ip` reports it, which follows `trustProxy`; an IPv6 address by its subnet
 *   (`ipv6SubnetPrefix`, default /64), so a client cannot rotate through its own network.
 * - **Every request is counted, also one without an address** (`trackerOf()`). A GraphQL operation over the WebSocket
 *   carries no `request.ip`: it is counted per signed-in user, else by the address of the WebSocket's upgrade request.
 *   An HTTP request whose client already closed the connection has lost its address (Node forgets it with the
 *   socket): it is counted by its user, else in one shared bucket. Letting such a request through would let a client
 *   that closes every connection right after sending call a limited route without limit.
 * - **Only a call without any request is not counted** — a request-less agent call (a durable run, stdio). The role
 *   guards still decide whether it is allowed at all. GraphQL subscription events run no guards.
 *
 * Registered as the first global guard of the application when `throttler` is configured, so an over-limit client is
 * refused before authentication runs — also on a route that would answer it with 401.
 *
 * Extend it and register the subclass with `CoreModule.forRoot(env, { throttler: { guard } })` to count differently,
 * e.g. a signed-in user by id (`getTracker()`).
 */
@Injectable()
export class CoreThrottlerGuard extends ThrottlerGuard {
  /** The request-like object of the context, or `undefined` when it carries none */
  protected requestOf(context: ExecutionContext): any {
    return resolveGuardRequest(context, (ctx) => GqlExecutionContext.create(ctx).getContext());
  }

  /** The address the request is counted by, or `undefined` when there is none */
  protected addressOf(req: any): string | undefined {
    const address = req?.ip ?? req?.socket?.remoteAddress;
    return typeof address === 'string' && address ? address : undefined;
  }

  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    // Only a call without any request has nothing to count by; a request without an address is counted (trackerOf)
    return !this.requestOf(context);
  }

  /**
   * What a request is counted by — never nothing:
   *
   * 1. its client address (`request.ip`, following `trustProxy`), the subnet for IPv6;
   * 2. without one, its signed-in user — a GraphQL operation over the WebSocket, whose handshake authenticated it, or
   *    an HTTP request whose client closed the connection;
   * 3. the address of the WebSocket's upgrade request (subscription auth switched off);
   * 4. one bucket shared by every request left: a client that closes its connections right after sending counts
   *    against that bucket instead of passing uncounted.
   */
  protected trackerOf(req: any): string {
    const address = this.addressOf(req);
    if (address) {
      return normalizeIp(address, this.ipv6SubnetPrefix);
    }
    const userId = req?.user?.id;
    if ((typeof userId === 'string' && userId) || typeof userId === 'number') {
      return `user:${userId}`;
    }
    const upgradeAddress = this.addressOf(req?.request);
    if (upgradeAddress) {
      return normalizeIp(upgradeAddress, this.ipv6SubnetPrefix);
    }
    return 'unknown';
  }

  protected override getRequestResponse(context: ExecutionContext): {
    req: Record<string, any>;
    res: Record<string, any>;
  } {
    const req = this.requestOf(context);
    let res = req?.res;
    if (!res && context.getType() === 'http') {
      res = context.switchToHttp().getResponse();
    }
    return { req, res };
  }

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    return this.trackerOf(req);
  }

  /** A context without a response (an agent call) gets no headers, instead of a crash */
  protected override setResponseHeader(res: any, name: string, value: number | string): void {
    if (res) {
      super.setResponseHeader(res, name, value);
    }
  }
}
