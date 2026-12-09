import { Logger } from '@nestjs/common';
import { BlockList, isIP } from 'node:net';

import { ConfigService } from '../../common/services/config.service.js';

import type { Request } from 'express';

/** The header Better-Auth reads the client IP from unless `advanced.ipAddress.ipAddressHeaders` names others */
export const BETTER_AUTH_CLIENT_IP_HEADER = 'x-forwarded-for';

/**
 * Whether this application has decided which proxy hops it trusts, so that `request.ip` is the client address.
 *
 * Decided when `trustProxy` is configured (any value, `false` included: "nothing proxies me" makes the socket address
 * the client), or when a project set Express' `trust proxy` itself (`app.set('trust proxy', fn)`, the documented escape
 * hatch for the predicate form). Unset, `request.ip` behind a reverse proxy is the proxy's address.
 */
export function isClientIpDecided(req: Request): boolean {
  if (ConfigService.getFastButReadOnly('trustProxy') !== undefined) {
    return true;
  }
  return Boolean(req.app?.get?.('trust proxy'));
}

/**
 * The `X-Forwarded-For` value a request handed to Better-Auth's handler carries (12.15.4).
 *
 * Better-Auth keys its own rate limit (on by default in production: 3 per 10 s on sign-in, two-factor, change-password
 * and change-email, 3 per 60 s on password-reset and verification mails, 100 per 10 s elsewhere) on the client IP it
 * reads from `X-Forwarded-For`, and only when that header holds exactly one address. A proxy that appends to the header,
 * or a request without it, puts every client into ONE shared counter per path (`no-trusted-ip|<path>`); a header the
 * client wrote itself picks its own counter. The framework's own limiters key on `request.ip`, which follows
 * `trustProxy`. So:
 *
 * - `trustProxy` decided ({@link isClientIpDecided}): exactly `request.ip`, whatever the client sent. Better-Auth counts
 *   the same address as the framework's limiters. No address (a socket already gone) leaves the header out, never the
 *   client's own value.
 * - not decided: the header as it arrived, as before 12.15.4 — Better-Auth applies its own rule to it.
 *
 * A project's `betterAuth.options.advanced.ipAddress.ipAddressHeaders` naming another header, and `disableIpTracking`,
 * still decide, since Better-Auth reads them first. Its `trustedProxies` apply only while nothing is decided: once it
 * is, the header holds the one address Express resolved. A decided value must therefore match the deployment:
 * `trustProxy: false` behind a reverse proxy makes `request.ip` the proxy's address, and every client shares its
 * counter, where the proxy's one-address header counted them apart before.
 */
export function betterAuthForwardedFor(req: Request): string | undefined {
  if (isClientIpDecided(req)) {
    return req.ip || undefined;
  }
  const raw = req.headers?.[BETTER_AUTH_CLIENT_IP_HEADER];
  return Array.isArray(raw) ? raw.join(', ') : raw || undefined;
}

/**
 * Write {@link betterAuthForwardedFor} into the headers of a request for Better-Auth's handler.
 *
 * With a decided proxy chain it also reports, once per application, a chain that does not fit the deployment
 * ({@link reportUnfittingProxyChain}).
 */
export function applyBetterAuthClientIp(headers: Headers, req: Request): void {
  if (isClientIpDecided(req)) {
    reportUnfittingProxyChain(req);
  }
  const forwardedFor = betterAuthForwardedFor(req);
  if (forwardedFor) {
    headers.set(BETTER_AUTH_CLIENT_IP_HEADER, forwardedFor);
  } else {
    headers.delete(BETTER_AUTH_CLIENT_IP_HEADER);
  }
}

/** Addresses no client on the internet connects from: unspecified, loopback, private, CGNAT, link-local, unique-local */
const NON_PUBLIC_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6');
}

/** Whether an address is a public one; an unreadable value counts as not public (nothing is reported for it) */
function isPublicAddress(address: string): boolean {
  const plain = address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
  const family = isIP(plain);
  return family !== 0 && !NON_PUBLIC_ADDRESSES.check(plain, family === 4 ? 'ipv4' : 'ipv6');
}

type ProxyChainFinding = 'reachable-without-proxy' | 'untrusted-private-hop';
const reportedProxyChainFindings = new WeakMap<object, Set<ProxyChainFinding>>();
const proxyChainLogger = new Logger('TrustProxy');

/**
 * Report, once per application and finding, a decided proxy chain that does not fit the deployment (12.15.4).
 *
 * Only the operator knows how many proxies sit in front, but two requests show it when the value is wrong:
 *
 * - `reachable-without-proxy`: the connecting address is trusted as a proxy, yet a request from a PUBLIC address
 *   arrives without `X-Forwarded-For`. Every reverse proxy, CDN and platform router sets the header; a client
 *   connecting directly does not. Then a client that writes the header itself picks the address every IP-keyed rate
 *   limit counts it under. Health checks come from private addresses and are not reported.
 * - `untrusted-private-hop`: `request.ip` resolved to a private address while `X-Forwarded-For` names further addresses
 *   before it, i.e. a proxy or load balancer in a private network is not trusted (`trustProxy: false` behind a reverse
 *   proxy, one hop too few behind a cloud load balancer). Every client behind it shares one counter. In a chain that
 *   fits, the entry `request.ip` comes from was written by the trusted proxy, so a client cannot provoke this report.
 *
 * Addresses are never logged. A failure here never reaches the request.
 */
function reportUnfittingProxyChain(req: Request): void {
  try {
    const app = req.app;
    const trust = app?.get?.('trust proxy fn');
    const peer = req.socket?.remoteAddress;
    if (!app || typeof trust !== 'function' || !peer) {
      return;
    }
    let reported = reportedProxyChainFindings.get(app);
    if (reported?.size === 2) {
      return;
    }
    const raw = req.headers?.[BETTER_AUTH_CLIENT_IP_HEADER];
    const forwarded = (Array.isArray(raw) ? raw.join(',') : raw || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .reverse();
    const chain = [peer, ...forwarded];
    let resolved = chain.length - 1;
    for (let hop = 0; hop < chain.length - 1; hop++) {
      if (!trust(chain[hop], hop)) {
        resolved = hop;
        break;
      }
    }
    const setting = JSON.stringify(app.get('trust proxy'));
    let finding: ProxyChainFinding | undefined;
    let message = '';
    if (!forwarded.length && trust(peer, 0) && isPublicAddress(peer)) {
      finding = 'reachable-without-proxy';
      message =
        `trustProxy (${setting}) trusts the connecting address as a proxy, but a request from a public address ` +
        'arrived without X-Forwarded-For: the API is reachable without a reverse proxy in front. A client that sends ' +
        'its own X-Forwarded-For then picks the address every IP-keyed rate limit counts it under (Better-Auth, ' +
        'betterAuth.rateLimit, auth.rateLimit, throttler). Set trustProxy: false (NSC__TRUST_PROXY=false) when ' +
        'nothing proxies this deployment, or make the API reachable through the proxy only.';
    } else if (resolved < chain.length - 1 && !isPublicAddress(chain[resolved])) {
      finding = 'untrusted-private-hop';
      message =
        `request.ip resolved to a private address, and X-Forwarded-For names further addresses that trustProxy ` +
        `(${setting}) does not trust: a proxy or load balancer in a private network sits in front of the trusted ` +
        'hops. Every client behind it shares one counter in every IP-keyed rate limit (Better-Auth, ' +
        'betterAuth.rateLimit, auth.rateLimit, throttler). Trust one hop per proxy in front of the API ' +
        '(NSC__TRUST_PROXY=1 behind one reverse proxy, 2 behind a load balancer or CDN in front of it).';
    }
    if (!finding || reported?.has(finding)) {
      return;
    }
    if (!reported) {
      reported = new Set();
      reportedProxyChainFindings.set(app, reported);
    }
    reported.add(finding);
    proxyChainLogger.warn(message);
  } catch {
    // A report must never break the request it observes
  }
}
