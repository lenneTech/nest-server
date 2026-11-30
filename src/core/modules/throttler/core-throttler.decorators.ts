/**
 * `@nestjs/throttler`'s route decorators, re-exported so a project marks its routes from `@lenne.tech/nest-server`:
 * in a pnpm project a package that is only a dependency of the framework cannot be imported directly, and the
 * re-export guarantees the decorators write the metadata of the very copy the framework's guard reads.
 *
 * @example
 * ```typescript
 * import { SkipThrottle, Throttle } from '@lenne.tech/nest-server';
 *
 * @Throttle({ default: { limit: 5, ttl: 60_000 } })
 * @Post('contact')
 * ```
 */
export { SkipThrottle, Throttle } from '@nestjs/throttler';
