import { DynamicModule, Module, Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';

import { RoleEnum } from '../../common/enums/role.enum.js';
import { CorePersistenceModule } from '../../common/persistence/core-persistence.module.js';
import { AUDIT_LOG_DEFAULTS, AUDIT_LOG_MODEL } from './core-audit-log.constants.js';
import { CoreAuditLogController } from './core-audit-log.controller.js';
import { AuditLogEntrySchema } from './core-audit-log.models.js';
import { CoreAuditLogService } from './core-audit-log.service.js';

/** Options of `CoreAuditLogModule.forRoot()` */
export interface CoreAuditLogModuleOptions {
  /** Custom controller (must extend CoreAuditLogController) */
  controller?: Type<CoreAuditLogController>;
  /** Route prefix (`auditLog.path`) @default 'audit-log' */
  path?: string;
  /** Roles that may read, in addition to ADMIN (`auditLog.roles`) */
  roles?: unknown;
  /** Custom service (must extend CoreAuditLogService) */
  service?: Type<CoreAuditLogService>;
}

/** ADMIN and the configured roles; anything that is not a list of strings leaves ADMIN alone */
export function resolveAuditLogRoles(roles: unknown): string[] {
  const extra = Array.isArray(roles) ? roles.filter((role): role is string => typeof role === 'string' && !!role) : [];
  return [...new Set([RoleEnum.ADMIN as string, ...extra])];
}

/**
 * Audit log (`auditLog` config, DEV-4432). Registered automatically by `CoreModule.forRoot()` when `auditLog` is
 * configured — without it there is no model, no collection or table, no route and no listener `CrudService` reports
 * to. Provides the service (global, so a project's service can inject it to log its own actions), the read endpoint
 * and the entry model, which follows `database` like every other model.
 */
@Module({})
export class CoreAuditLogModule {
  static forRoot(options: CoreAuditLogModuleOptions = {}): DynamicModule {
    const controller = options.controller ?? CoreAuditLogController;
    // The configured prefix and roles win over the class's declaration, as for the sync and TUS routes
    Reflect.defineMetadata(PATH_METADATA, options.path || AUDIT_LOG_DEFAULTS.path, controller);
    // A project controller that declares @Roles() itself keeps them: that is how a policy is pinned in code
    if (controller === CoreAuditLogController || !Reflect.hasOwnMetadata('roles', controller)) {
      Reflect.defineMetadata('roles', resolveAuditLogRoles(options.roles), controller);
    }
    return {
      controllers: [controller],
      exports: [CoreAuditLogService],
      global: true,
      imports: [CorePersistenceModule.forFeature([{ name: AUDIT_LOG_MODEL, schema: AuditLogEntrySchema }])],
      module: CoreAuditLogModule,
      providers: [options.service ? { provide: CoreAuditLogService, useClass: options.service } : CoreAuditLogService],
    };
  }
}
