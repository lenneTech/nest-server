/**
 * Compile-only checks: `TestHelper.rest()` and `graphQl()` type their result through a type parameter, and calls without
 * one keep compiling as before (the default is `any`). Type-checked by `pnpm run typecheck:tests` (part of `check`);
 * never executed. The `@ts-expect-error` lines fail the type check the moment the result falls back to `any`.
 */
import type { TestGraphQLConfig, TestGraphQLOptions, TestRestOptions } from '../../src/test/test.helper.js';
import { TestHelper } from '../../src/test/test.helper.js';

declare const testHelper: TestHelper;

interface UserShape {
  email: string;
  id: string;
}

export async function testHelperGenericChecks(): Promise<unknown[]> {
  const user = await testHelper.rest<UserShape>('/users/me');
  const email: string = user.email;
  // @ts-expect-error — the REST result is typed: a property the type does not declare is refused
  const unknownProperty = user.unknownProperty;

  const users = await testHelper.graphQl<UserShape[]>('query { findUsers { id email } }');
  const firstId: string = users[0].id;
  // @ts-expect-error — the GraphQL result is typed: an id is no number
  const wrongType: number = users[0].id;

  // Without a type parameter the result stays `any`, as before
  const legacy = await testHelper.rest('/users');
  const anything: number = legacy.whatever;

  return [email, unknownProperty, firstId, wrongType, anything];
}

// A project subclass written against the pre-12.16.2 signatures (no type parameter, `Promise<any>`) still compiles; its
// results stay `any`. Typed calls through a subclass need the type parameter on the override itself (`ModernOverride`).
export class LegacyOverrideHelper extends TestHelper {
  override async rest(url: string, options: TestRestOptions = {}): Promise<any> {
    return super.rest(url, options);
  }

  override async graphQl(graphql: string | TestGraphQLConfig, options: TestGraphQLOptions = {}): Promise<any> {
    return super.graphQl(graphql, options);
  }
}

export class ModernOverrideHelper extends TestHelper {
  override async rest<T = any>(url: string, options: TestRestOptions = {}): Promise<T> {
    return super.rest<T>(url, options);
  }
}

export async function overrideChecks(legacy: LegacyOverrideHelper, modern: ModernOverrideHelper): Promise<unknown[]> {
  const untyped = await legacy.rest('/users');
  const legacyAnything: number = untyped.whatever;
  const typed = await modern.rest<UserShape>('/users/me');
  // @ts-expect-error — typed through the override that declares the type parameter
  const typedUnknown = typed.unknownProperty;
  return [legacyAnything, typedUnknown];
}
