import type { ExecutionContext } from '@nestjs/common';

import { GqlExecutionContext } from '@nestjs/graphql';

import { RoleEnum } from '../enums/role.enum.js';
import { agentCallOf, isAgentCallContext } from './execution-context-request.helper.js';

/**
 * The id of the record a route call addresses, for a route-level `S_SELF` check:
 *
 * | Call | Target |
 * |------|--------|
 * | agent function / MCP tool | the call's `id` argument |
 * | GraphQL (HTTP and WebSocket) | the operation's `id` argument |
 * | HTTP | the route parameter `id` (`/users/:id`) |
 *
 * Only a non-empty string counts. Never the request body or the query string: the body is what the caller sends, the
 * route parameter is the record the handler acts on.
 */
export function routeTargetId(context: ExecutionContext): string | undefined {
  let target: unknown;
  if (isAgentCallContext(context)) {
    // An agent call's arguments are the target, as a resolver's args are on GraphQL — never the HTTP fallback below,
    // which would read the same arguments as if they were a request with `params`
    target = agentCallOf(context) ? context.getArgByIndex(0)?.id : undefined;
  } else if (context.getType<string>() === 'graphql') {
    target = GqlExecutionContext.create(context).getArgs()?.id;
  } else if (context.getType<string>() === 'http') {
    target = context.switchToHttp().getRequest()?.params?.id;
  }
  return typeof target === 'string' && target.length > 0 ? target : undefined;
}

/**
 * Whether `S_SELF` grants this call: the route lists it and addresses the caller's own record ({@link routeTargetId}
 * equals the user's id). One rule for `RolesGuard`, `BetterAuthRolesGuard` and `CoreTenantGuard` (12.17.0) — before,
 * only `BetterAuthRolesGuard` decided it, so the same `@Roles(S_SELF, ADMIN)` let a user reach their own record in an
 * IAM-only project and refused them in a legacy one and under multi-tenancy.
 */
export function grantsSelf(context: ExecutionContext, user: unknown, roles: readonly string[] | undefined): boolean {
  if (!roles?.includes(RoleEnum.S_SELF)) {
    return false;
  }
  const userId = idString((user as { id?: unknown } | null | undefined)?.id);
  if (!userId) {
    return false;
  }
  return routeTargetId(context) === userId;
}

/**
 * A user id as a string: a string as it is, an ObjectId through `toHexString()`. Anything else is no id — a plain
 * object would stringify to `[object Object]`, which a caller can put into a route parameter.
 */
function idString(id: unknown): string | undefined {
  if (typeof id === 'string') {
    return id.length > 0 ? id : undefined;
  }
  const hex = (id as { toHexString?: () => unknown } | null | undefined)?.toHexString?.();
  return typeof hex === 'string' && hex.length > 0 ? hex : undefined;
}
