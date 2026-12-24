import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { firstValueFrom, isObservable } from 'rxjs';

import { ROLE_GUARD } from '../auth/guards/role-guard.token.js';
import { BetterAuthRolesGuard } from './better-auth-roles.guard.js';

/**
 * The roles guard the application provides itself under `ROLE_GUARD` — an auth module the project imports itself does,
 * and so may a project's own guard. `undefined` without one.
 */
export function applicationRolesGuard(moduleRef: ModuleRef): CanActivate | undefined {
  try {
    const guard = moduleRef.get<CanActivate>(ROLE_GUARD, { strict: false });
    // The stand-in itself is nobody's own guard: asking it would never end
    return guard instanceof NoAuthRolesGuard ? undefined : guard;
  } catch {
    return undefined;
  }
}

/**
 * `@Roles()` for an application without an auth module: Better-Auth off, no legacy Auth module (12.21.0,
 * `security.rolesGuardWithoutAuth`).
 *
 * Nobody signs in there, so `BetterAuthRolesGuard` refuses every route that asks for more than `S_EVERYONE`, and checks
 * the roles of a `request.user` the project set itself (a middleware or a guard that runs earlier). Before, nothing read
 * `@Roles()` and such routes were public.
 *
 * Where the application has a roles guard of its own, THAT one decides: it knows how the callers are authenticated, this
 * one would refuse all of them. It is called here, never assumed to run: a provider under `ROLE_GUARD` runs only where it
 * is registered as `APP_GUARD` too, and trusting it opened every route without that line. With both it runs twice per
 * request, as it does under `CoreTenantGuard`. Deliberately NOT provided under `ROLE_GUARD` itself.
 */
@Injectable()
export class NoAuthRolesGuard extends BetterAuthRolesGuard {
  private applicationGuard?: CanActivate | null;

  constructor(private readonly moduleRef: ModuleRef) {
    super();
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.applicationGuard === undefined) {
      this.applicationGuard = applicationRolesGuard(this.moduleRef) ?? null;
    }
    if (!this.applicationGuard) {
      return super.canActivate(context);
    }
    const result = this.applicationGuard.canActivate(context);
    return isObservable(result) ? firstValueFrom(result) : result;
  }
}
