import { afterEach, describe, expect, it, vi } from 'vitest';

import { IServerOptions } from '../../src/core/common/interfaces/server-options.interface';
import { ConfigService } from '../../src/core/common/services/config.service';
import { RequestContext } from '../../src/core/common/services/request-context.service';
import { CoreFileService, FileInputCheckType } from '../../src/core/modules/file/core-file.service';
import { FileServiceOptions } from '../../src/core/modules/file/interfaces/file-service-options.interface';

/**
 * The WIRING of `file.access`: that the preset is actually reached, that it reads the metadata it
 * claims to read, and that it costs a lookup only where the decision uses one.
 *
 * `file-access-presets.spec.ts` states the four project classes against a pure function. That cannot
 * see whether `CoreFileService` consults it, hands it the RAW document (the public `getFileInfo()`
 * runs `prepareOutput()`, which strips `metadata` — the very field the decision rests on), or asks it
 * about the right input type. Those are exactly the mistakes this module has already made: a rule fed
 * a document it cannot authorize against, and a rule asked two different questions about one request.
 *
 * A subclass exposes the protected seam and counts the lookups, because "it returned false" and "it
 * returned false without ever looking at the file" are different answers, and only one of them is the
 * rule working.
 *
 * @regression   NOT a shipped defect — a NEW feature, tagged because both mutations below are
 *   reachable and therefore worth registering: they are what make these cases demonstrably
 *   non-vacuous. A preset the service never consults, or one that decides on metadata nothing writes,
 *   would leave every assertion here green for the wrong reason.
 * @seen-failing Make the `preset === 'custom'` early return in `checkRights()` fire for every preset,
 *   and make `accessMetadata()` return the caller's metadata unchanged — registered as mutations
 *   `file-access-preset-not-reached` and `file-access-stamps-no-metadata` in
 *   `tests/regression-mutations.json`.
 */

/** Test double: no database, no store — just the two raw lookups the presets need. */
class WiredFileService extends CoreFileService {
  lookupsById = 0;
  lookupsByName = 0;
  stored: Record<string, any> | null = null;

  constructor() {
    // The base constructor reaches for a Mongo connection; a stub is enough because every read path
    // under test goes through the two overridden raw lookups below.
    super({ db: { collection: () => ({}) } } as any, 'fs');
  }

  ask(input: any, options: { checkInputType: FileInputCheckType } & FileServiceOptions) {
    return this.checkRights(input, options);
  }

  stampFor(options?: FileServiceOptions) {
    return this.accessMetadata(options);
  }

  assertFor(metadata?: Record<string, any>, options?: FileServiceOptions) {
    return this.assertWriteTenant(metadata, options);
  }

  protected override async getRawFileInfo(): Promise<null | Record<string, any>> {
    this.lookupsById++;
    return this.stored;
  }

  protected override async getRawFileInfoByName(): Promise<null | Record<string, any>> {
    this.lookupsByName++;
    return this.stored;
  }
}

const configure = (access?: string) =>
  ConfigService.setConfig(
    { env: 'test', file: access ? { access } : {}, mongoose: { uri: 'mongodb://localhost/x' } } as unknown as IServerOptions,
    { reInit: true },
  );

const ALICE = { hasRole: () => false, id: 'alice' };
const BOB = { hasRole: () => false, id: 'bob' };

describe('file.access wiring in CoreFileService', () => {
  afterEach(() => ConfigService.setConfig({ env: 'test' } as unknown as IServerOptions, { reInit: true }));

  it('is inert by default — the base rule still answers true for everything', async () => {
    configure(undefined);
    const service = new WiredFileService();
    service.stored = { metadata: { ownerId: 'alice' } };

    expect(await service.ask('id', { checkInputType: 'id', currentUser: BOB })).toBe(true);
    expect(service.lookupsById, 'and it costs no lookup either').toBe(0);
  });

  it('reaches the owner preset and decides from the RAW metadata', async () => {
    configure('owner');
    const service = new WiredFileService();
    service.stored = { metadata: { ownerId: 'alice' } };

    expect(await service.ask('id', { checkInputType: 'id', currentUser: ALICE })).toBe(true);
    expect(await service.ask('id', { checkInputType: 'id', currentUser: BOB })).toBe(false);
    expect(service.lookupsById, 'the decision must actually read the document').toBe(2);
  });

  it('covers the by-NAME branch, which is a different lookup', async () => {
    configure('owner');
    const service = new WiredFileService();
    service.stored = { metadata: { ownerId: 'alice' } };

    expect(await service.ask('name.txt', { checkInputType: 'filename', currentUser: BOB })).toBe(false);
    expect(service.lookupsByName).toBe(1);
  });

  it('spends no lookup on a write or a listing', async () => {
    configure('owner');
    const service = new WiredFileService();

    expect(await service.ask({}, { checkInputType: 'file', currentUser: ALICE })).toBe(true);
    expect(await service.ask(undefined, { checkInputType: 'filterArgs', currentUser: ALICE })).toBe(false);
    expect(service.lookupsById + service.lookupsByName).toBe(0);
  });

  it('honours force without consulting anything', async () => {
    configure('owner');
    const service = new WiredFileService();

    expect(await service.ask('id', { checkInputType: 'id', force: true })).toBe(true);
    expect(service.lookupsById).toBe(0);
  });

  /**
   * The tenant preset must read the VALIDATED tenant from `RequestContext`, not a header and not
   * `serviceOptions`. That is the same source `mongooseTenantPlugin` filters by, so a file decision
   * and a database decision cannot disagree about which tenant the request is in.
   */
  it('reads the tenant from RequestContext, and fails closed without one', async () => {
    configure('tenant');
    const service = new WiredFileService();
    service.stored = { metadata: { tenantId: 't1' } };

    expect(await service.ask('id', { checkInputType: 'id', currentUser: ALICE })).toBe(false);

    const inTenant = (tenantId: string) =>
      RequestContext.run({ currentUser: ALICE, tenantId } as any, () =>
        service.ask('id', { checkInputType: 'id', currentUser: ALICE }),
      );
    expect(await inTenant('t1')).toBe(true);
    expect(await inTenant('t2')).toBe(false);
  });

  /**
   * @regression   12.13.0 — `multiTenancy.adminBypass: false` did not reach the 'tenant' preset, so
   *   an administrator read every tenant's files through the file routes.
   * @seen-failing Drop the `adminBypass` argument from the decideFileAccess() call in
   *   src/core/modules/file/core-file.service.ts — registered as mutation
   *   `file-service-drops-admin-bypass` in tests/regression-mutations.json.
   */
  it('hands multiTenancy.adminBypass to the tenant preset', async () => {
    const ADMIN = { hasRole: (roles: string[]) => roles.includes('admin'), id: 'root' };
    const ask = async (adminBypass: boolean | undefined) => {
      ConfigService.setConfig(
        {
          env: 'test',
          file: { access: 'tenant' },
          mongoose: { uri: 'mongodb://localhost/x' },
          multiTenancy: adminBypass === undefined ? {} : { adminBypass },
        } as unknown as IServerOptions,
        { reInit: true },
      );
      const service = new WiredFileService();
      service.stored = { metadata: { tenantId: 't2' } };
      return RequestContext.run({ currentUser: ADMIN, tenantId: 't1' } as any, () =>
        service.ask('id', { checkInputType: 'id', currentUser: ADMIN }),
      );
    };
    expect(await ask(false)).toBe(false);
    expect(await ask(undefined)).toBe(true);
  });
});

/**
 * The other half of a usable preset: the metadata it decides on has to GET there.
 *
 * `'owner'` reads `metadata.ownerId` and `'tenant'` reads `metadata.tenantId`. If the framework only
 * READ those and left the writing to the project, the preset would be a rule about data that does not
 * exist — every file ADMIN-only, which is exactly the shape TUS uploads had before 11.35.0 and exactly
 * the report that came back from downstream.
 *
 * Stamped only when a preset needs it, so a `'custom'` project's metadata is untouched. And never
 * overriding a value the caller supplied, so a project that records ownership itself keeps winning.
 */
describe('file.access metadata stamping', () => {
  afterEach(() => ConfigService.setConfig({ env: 'test' } as unknown as IServerOptions, { reInit: true }));

  const stamp = (service: WiredFileService, options?: FileServiceOptions) => service.stampFor(options);

  it('stamps nothing under the default preset', () => {
    configure(undefined);
    expect(stamp(new WiredFileService(), { currentUser: ALICE })).toBeUndefined();
  });

  it('stamps the uploader under the owner preset', () => {
    configure('owner');
    expect(stamp(new WiredFileService(), { currentUser: ALICE })).toEqual({ ownerId: 'alice' });
  });

  it('stamps the validated tenant under the tenant preset', () => {
    configure('tenant');
    const service = new WiredFileService();
    const stamped = RequestContext.run({ currentUser: ALICE, tenantId: 't1' } as any, () =>
      stamp(service, { currentUser: ALICE }),
    );
    expect(stamped).toEqual({ ownerId: 'alice', tenantId: 't1' });
  });

  it('never overrides what the caller supplied', () => {
    configure('owner');
    expect(stamp(new WiredFileService(), { currentUser: ALICE, metadata: { ownerId: 'explicit' } })).toEqual({
      ownerId: 'explicit',
    });
  });

  it('keeps the caller\'s other metadata', () => {
    configure('owner');
    expect(stamp(new WiredFileService(), { currentUser: ALICE, metadata: { kind: 'avatar' } })).toEqual({
      kind: 'avatar',
      ownerId: 'alice',
    });
  });

  it('stamps nothing it cannot know — an anonymous upload gets no owner', () => {
    configure('owner');
    expect(stamp(new WiredFileService(), {})).toBeUndefined();
  });
});

/**
 * A write under the 'tenant' preset must belong to a tenant (12.15.1). The preset lets nobody but an
 * administrator read a file without `metadata.tenantId`, so storing one produced an upload that answered
 * 404 for good — for a member with several memberships and no selection, without any error.
 */
describe('file.access tenant on a write', () => {
  afterEach(() => ConfigService.setConfig({ env: 'test' } as unknown as IServerOptions, { reInit: true }));

  const configureTenant = (multiTenancy?: Record<string, unknown>, access = 'tenant') =>
    ConfigService.setConfig(
      {
        env: 'test',
        file: { access },
        mongoose: { uri: 'mongodb://localhost/x' },
        ...(multiTenancy ? { multiTenancy } : {}),
      } as unknown as IServerOptions,
      { reInit: true },
    );

  /**
   * @regression   12.15.1 — under file.access 'tenant' an upload through the file routes that resolved no tenant
   *   (several memberships, no selection) was stored without one, readable by nobody but an administrator.
   * @seen-failing Remove the assertWriteTenant() call from createFile() in
   *   src/core/modules/file/core-file.service.ts — registered as mutation `file-write-tenantless-accepted` in
   *   tests/regression-mutations.json.
   */
  it('refuses an upload without a tenant inside a request, before the stream is opened', async () => {
    configureTenant({});
    const service = new WiredFileService();
    const createReadStream = vi.fn();
    const upload = Promise.resolve({ createReadStream, filename: 'a.txt', mimetype: 'text/plain' } as any);
    await expect(
      RequestContext.run({ currentUser: ALICE, fromRequest: true } as any, () =>
        service.createFile(upload, { currentUser: ALICE }),
      ),
    ).rejects.toThrow(/LTNS_0108/);
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('lets a write with a tenant, a named tenant, force and system work through', () => {
    configureTenant({});
    const service = new WiredFileService();
    const inContext = (context: Record<string, unknown>, run: () => void) => RequestContext.run(context as any, run);
    const member = { currentUser: ALICE, fromRequest: true };
    expect(() => inContext(member, () => service.assertFor({ tenantId: 't1' }))).not.toThrow();
    expect(() => inContext(member, () => service.assertFor(undefined, { force: true }))).not.toThrow();
    expect(() => inContext({ currentUser: ALICE }, () => service.assertFor(undefined))).not.toThrow();
    expect(() => service.assertFor(undefined, { currentUser: ALICE })).not.toThrow();
    expect(() => inContext(member, () => service.assertFor({ ownerId: 'alice' }))).toThrow(/LTNS_0108/);
    // The user handed in serviceOptions counts like the one of the request
    expect(() => inContext({ fromRequest: true }, () => service.assertFor(undefined, { currentUser: ALICE }))).toThrow(
      /LTNS_0108/,
    );
  });

  /**
   * @regression   12.15.1 — the first cut of the tenant requirement refused EVERY upload without a tenant under
   *   file.access 'tenant': an administrator under adminBypass and an anonymous public form too, although their files
   *   stay readable by administrators and both were accepted in 12.15.0.
   * @seen-failing Make writeNeedsTenant() in src/core/modules/file/file-access.helper.ts ignore the administrator, or
   *   the missing user — registered as mutations `write-tenant-refuses-admin` and `write-tenant-refuses-anonymous`
   *   in tests/regression-mutations.json.
   */
  it('accepts an administrator under adminBypass and an anonymous upload, refuses the administrator without it', () => {
    const ADMIN = { hasRole: (roles: string[]) => roles.includes('admin'), id: 'root' };
    const write = (currentUser?: Record<string, unknown>) =>
      RequestContext.run({ currentUser, fromRequest: true } as any, () => new WiredFileService().assertFor(undefined));
    configureTenant({});
    expect(() => write(ADMIN)).not.toThrow();
    expect(() => write(undefined)).not.toThrow();
    // A user object without hasRole (a plain request user) is read through its roles
    expect(() => write({ id: 'root', roles: ['admin'] })).not.toThrow();
    configureTenant({ adminBypass: false });
    expect(() => write(ADMIN)).toThrow(/LTNS_0108/);
    expect(() => write(undefined)).not.toThrow();
  });

  it('changes nothing without multi-tenancy, with it switched off, or under another preset', () => {
    const write = () =>
      RequestContext.run({ currentUser: ALICE, fromRequest: true } as any, () =>
        new WiredFileService().assertFor(undefined),
      );
    configureTenant(undefined);
    expect(write).not.toThrow();
    configureTenant({ enabled: false });
    expect(write).not.toThrow();
    configureTenant({}, 'owner');
    expect(write).not.toThrow();
  });
});
