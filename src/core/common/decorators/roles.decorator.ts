import { SetMetadata } from '@nestjs/common';

/**
 * How `@Roles()` on a route handler combines with `@Roles()` on its class (12.17.0):
 * `'extend'` adds the handler's roles to the class's, `'override'` replaces them.
 * See `security.routeRoles.combine`.
 */
export type RolesCombine = 'extend' | 'override';

/** Options of {@link Roles}, passed as an object among the roles: `@Roles(RoleEnum.ADMIN, { combine: 'override' })` */
export interface IRolesOptions {
  /**
   * On a handler: how its roles combine with the class's, for this handler. On a class: the same for every handler of
   * the class that does not set it itself. Overrides `security.routeRoles.combine`.
   */
  combine?: RolesCombine;
}

/** Metadata key of the options passed to {@link Roles} */
export const ROLES_OPTIONS_METADATA = 'roles:options';

/**
 * Roles checked by the role guards, on a route handler or on its controller / resolver.
 *
 * Several roles are alternatives (OR). How the handler's roles combine with the class's is
 * `security.routeRoles.combine`; an options object among the roles decides it for one handler or class:
 *
 * ```typescript
 * @Roles(RoleEnum.ADMIN)
 * @Controller('invoices')
 * export class InvoiceController {
 *   @Roles(RoleEnum.S_USER)                            // admins or any signed-in user ('extend')
 *   list() {}
 *
 *   @Roles('accounting', { combine: 'override' })      // accounting only, whatever the class says
 *   approve() {}
 * }
 * ```
 */
export function Roles(...roles: (IRolesOptions | string)[]): ClassDecorator & MethodDecorator {
  const names = roles.filter((role): role is string => typeof role === 'string');
  const options = roles.find((role): role is IRolesOptions => !!role && typeof role === 'object');
  const setRoles = SetMetadata('roles', names);
  const setOptions = options ? SetMetadata(ROLES_OPTIONS_METADATA, { ...options }) : undefined;
  return ((target: object, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    for (const decorate of setOptions ? [setRoles, setOptions] : [setRoles]) {
      if (propertyKey === undefined) {
        decorate(target as Function);
      } else {
        decorate(target, propertyKey, descriptor as PropertyDescriptor);
      }
    }
  }) as ClassDecorator & MethodDecorator;
}
