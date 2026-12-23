/**
 * Enum names in the OpenAPI document for enums registered with `registerEnumType()` (12.20.0).
 *
 * `@nestjs/graphql` 14 records `registerEnumType()` lazily: the name reaches `TypeMetadataStorage` only when the
 * GraphQL schema is built, after every `@UnifiedField()` ran. From 12.0.0 to 12.19.x such an enum therefore became an
 * inline enum in the document, and a client generated from it (hey-api) lost its `export const XEnum` — also for the
 * framework's own `SortOrderEnum`. The decorator now looks the name up again when the document is built.
 *
 * The app here has no GraphQL module, so no schema build loads the lazy registrations: the case `graphQl: false`. With
 * GraphQL the schema build loads them before `createDocument()`, and the name is found on the first look.
 */
import 'reflect-metadata';

import { Body, Controller, INestApplication, Module, Post } from '@nestjs/common';
import { registerEnumType } from '@nestjs/graphql';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { UnifiedField } from '../../src/core/common/decorators/unified-field.decorator';
import { SortOrderEnum } from '../../src/core/common/enums/sort-order.emum';

enum LateStatusEnum {
  CLOSED = 'closed',
  OPEN = 'open',
}
registerEnumType(LateStatusEnum, { name: 'LateStatusEnum' });

enum LateUnregisteredEnum {
  X = 'x',
  Y = 'y',
}

class LateEnumInput {
  @UnifiedField({ description: 'Status', enum: LateStatusEnum, isOptional: true })
  status?: LateStatusEnum;

  @UnifiedField({ description: 'Statuses', enum: LateStatusEnum, isArray: true, isOptional: true, type: () => String })
  statuses?: LateStatusEnum[];

  @UnifiedField({ description: 'Order', enum: SortOrderEnum, isOptional: true })
  order?: SortOrderEnum;

  @UnifiedField({ description: 'Opt-out', enum: LateStatusEnum, enumName: null, isOptional: true })
  inline?: LateStatusEnum;

  @UnifiedField({ description: 'Unregistered', enum: LateUnregisteredEnum, isOptional: true })
  unregistered?: LateUnregisteredEnum;
}

@Controller('late-enum')
class LateEnumController {
  @Post()
  create(@Body() body: LateEnumInput) {
    return body;
  }
}

@Module({ controllers: [LateEnumController] })
class LateEnumModule {}

function refOf(prop: any): string | undefined {
  const ref: string | undefined =
    prop?.$ref ?? prop?.allOf?.[0]?.$ref ?? prop?.items?.$ref ?? prop?.items?.allOf?.[0]?.$ref;
  return ref?.replace('#/components/schemas/', '');
}

describe('UnifiedField: names of lazily registered enums in the OpenAPI document', () => {
  let app: INestApplication;
  let document: any;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [LateEnumModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('late-enum').build());
  });

  afterAll(async () => {
    await app?.close();
  });

  /**
   * @regression   12.20.0 — registerEnumType() of @nestjs/graphql 14 registers lazily, so the name was unknown when the
   *   decorator ran and the enum became inline; generated clients lost their enum objects.
   * @seen-failing Drop the deferEnumName() call in UnifiedField in src/core/common/decorators/unified-field.decorator.ts
   *   — registered as mutation `enum-name-not-deferred` in tests/regression-mutations.json.
   * @seen-failing Leave out the load of the waiting GraphQL registrations in lateEnumName() in the same file —
   *   registered as mutation `enum-name-lazy-registrations-not-loaded` in tests/regression-mutations.json.
   */
  it('names an enum registered with registerEnumType(), also in a list and for the framework enums', () => {
    const props = document.components.schemas.LateEnumInput.properties;
    expect(refOf(props.status)).toBe('LateStatusEnum');
    expect(refOf(props.statuses)).toBe('LateStatusEnum');
    expect(refOf(props.order)).toBe('SortOrderEnum');
    expect(document.components.schemas.LateStatusEnum.enum.sort()).toEqual(['closed', 'open']);
    expect(document.components.schemas.SortOrderEnum).toBeDefined();
  });

  it('keeps the opt-out and an enum nothing names inline, without an empty reference', () => {
    const props = document.components.schemas.LateEnumInput.properties;
    expect(refOf(props.inline)).toBeUndefined();
    expect(props.inline.enum.sort()).toEqual(['closed', 'open']);
    expect(refOf(props.unregistered)).toBeUndefined();
    expect(props.unregistered.enum.sort()).toEqual(['x', 'y']);
    expect(JSON.stringify(document)).not.toContain('"#/components/schemas/"');
  });
});
