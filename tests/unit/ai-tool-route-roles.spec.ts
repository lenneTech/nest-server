/**
 * Unit Tests: an AI tool takes its roles from the REST route of the same action (12.17.0).
 *
 * A tool used to carry its own `roles` next to the route's `@Roles()`. In a consumer project three tools allowed more
 * than their route that way. `rolesOfRoute()` reads the route's roles as strictly as the guards decide them, so they are
 * declared once; `listRoutesWithoutAiTool()` lists the routes no tool covers, for a project test.
 *
 * @regression   12.17.0 — a route's roles must reach the tool merged like the guards merge them (handler and
 *   controller); reading the handler alone would drop a controller-level `@Roles()` and widen the tool.
 * @seen-failing Read the handler's roles only in rolesOfRoute()
 *   (src/core/modules/ai/helpers/ai-tool-route.helper.ts) — registered as mutation `ai-tool-route-roles-drop-class`
 *   in tests/regression-mutations.json.
 *
 * @regression   12.17.0 (release review) — merging handler and controller roles kept a controller-level `S_USER` next to
 *   a method's `manager`. Under multi-tenancy `CoreTenantGuard` checks the method's system roles only, so the route
 *   needs `manager` while the tool, holding `s_user`, was open to every signed-in member.
 * @seen-failing Keep every system role in rolesOfRoute() — registered as mutation
 *   `ai-tool-route-keeps-class-system-role` in tests/regression-mutations.json.
 */
import { Controller, Get, Module, Post } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { Roles } from '../../src/core/common/decorators/roles.decorator';
import {
  listRoutesWithoutAiTool,
  rolesOfRoute,
  routeOfAiTool,
} from '../../src/core/modules/ai/helpers/ai-tool-route.helper';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

@Controller('offers')
@Roles(RoleEnum.ADMIN)
class OfferController {
  @Get(':id')
  @Roles(RoleEnum.S_USER)
  findOne(): string {
    return 'offer';
  }

  @Post()
  create(): string {
    return 'created';
  }

  helper(): string {
    return 'not a route';
  }
}

@Controller('invoices')
@Roles(RoleEnum.S_USER)
class InvoiceController {
  @Get()
  list(): string {
    return 'invoices';
  }

  @Post(':id/approve')
  @Roles('manager')
  approve(): string {
    return 'approved';
  }

  @Post(':id/purge')
  @Roles(RoleEnum.ADMIN)
  purge(): string {
    return 'purged';
  }
}

@Controller('locked')
@Roles(RoleEnum.S_NO_ONE)
class LockedController {
  @Get()
  @Roles(RoleEnum.S_USER)
  read(): string {
    return 'locked';
  }
}

@Controller('open')
class OpenController {
  @Get()
  list(): string {
    return 'open';
  }
}

describe('rolesOfRoute()', () => {
  it('merges the real roles of handler and controller', () => {
    expect(rolesOfRoute(OfferController, 'findOne')).toEqual([RoleEnum.S_USER, RoleEnum.ADMIN]);
    expect(rolesOfRoute(OfferController, 'create')).toEqual([RoleEnum.ADMIN]);
  });

  it('remembers its route, and the registry decides with exactly these roles', () => {
    const roles = rolesOfRoute(OfferController, 'create');
    expect(routeOfAiTool({ roles })).toEqual([OfferController, 'create']);
    expect(Object.keys(roles)).toEqual(['0']);

    const registry = new AiToolRegistry();
    const tool = { description: 'x', execute: async () => null, name: 'create_offer', parameters: {}, roles };
    expect(registry.userCanAccess(tool as any, { id: 'u1', roles: [] })).toBe(false);
    expect(registry.userCanAccess(tool as any, { id: 'u1', roles: [RoleEnum.ADMIN] })).toBe(true);
  });

  it('drops a controller system role where the method declares its own roles, as the tenant guard decides', () => {
    // The tenant guard: a method's own roles replace the class's system roles, the real roles stay merged
    expect(rolesOfRoute(InvoiceController, 'approve')).toEqual(['manager']);
    expect(rolesOfRoute(InvoiceController, 'purge')).toEqual([RoleEnum.ADMIN]);
    // Without roles of its own the method takes the controller's, system roles included
    expect(rolesOfRoute(InvoiceController, 'list')).toEqual([RoleEnum.S_USER]);
    // S_NO_ONE on the controller still locks the tool
    expect(rolesOfRoute(LockedController, 'read')).toContain(RoleEnum.S_NO_ONE);

    const registry = new AiToolRegistry();
    const tool = (name: string, roles: string[]) =>
      ({ description: 'x', execute: async () => null, name, parameters: {}, roles }) as any;
    const member = { id: 'u1', roles: [] as string[] };
    expect(registry.userCanAccess(tool('approve_invoice', rolesOfRoute(InvoiceController, 'approve')), member)).toBe(
      false,
    );
    expect(registry.userCanAccess(tool('purge_invoices', rolesOfRoute(InvoiceController, 'purge')), member)).toBe(false);
    expect(registry.userCanAccess(tool('read_locked', rolesOfRoute(LockedController, 'read')), member)).toBe(false);
    expect(registry.userCanAccess(tool('list_invoices', rolesOfRoute(InvoiceController, 'list')), member)).toBe(true);
  });

  it('refuses a route without roles, and a method that does not exist', () => {
    expect(() => rolesOfRoute(OpenController, 'list')).toThrow(/declares no @Roles\(\)/);
    expect(() => rolesOfRoute(OfferController, 'missing')).toThrow(/is no method/);
  });
});

describe('listRoutesWithoutAiTool()', () => {
  async function app() {
    @Module({ controllers: [OfferController, OpenController], imports: [DiscoveryModule] })
    class RoutesModule {}
    const fixture = await Test.createTestingModule({ imports: [RoutesModule] }).compile();
    return fixture.createNestApplication();
  }

  it('lists every route that no tool covers and no exception names', async () => {
    const instance = await app();
    const tools = [{ roles: rolesOfRoute(OfferController, 'findOne') }];
    expect(listRoutesWithoutAiTool(instance, tools)).toEqual([
      { controller: 'OfferController', method: 'create', route: 'POST /offers' },
      { controller: 'OpenController', method: 'list', route: 'GET /open' },
    ]);
    expect(
      listRoutesWithoutAiTool(instance, tools, { except: [[OfferController, 'create'], 'OpenController.*'] }),
    ).toEqual([]);
    await instance.close();
  });
});
