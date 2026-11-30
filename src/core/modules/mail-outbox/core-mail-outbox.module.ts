import { DynamicModule, Module, Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';

import { RoleEnum } from '../../common/enums/role.enum.js';
import { CorePersistenceModule } from '../../common/persistence/core-persistence.module.js';
import { MAIL_OUTBOX_DEFAULTS, MAIL_OUTBOX_MODEL } from './core-mail-outbox.constants.js';
import { CoreMailOutboxController } from './core-mail-outbox.controller.js';
import { MailOutboxEntrySchema } from './core-mail-outbox.models.js';
import { CoreMailOutboxService } from './core-mail-outbox.service.js';

/** Options of `CoreMailOutboxModule.forRoot()` */
export interface CoreMailOutboxModuleOptions {
  /** Custom controller (must extend CoreMailOutboxController) */
  controller?: Type<CoreMailOutboxController>;
  /** Route prefix (`mailOutbox.path`) @default 'mail-outbox' */
  path?: string;
  /** Roles that may use the admin endpoints, in addition to ADMIN (`mailOutbox.roles`) */
  roles?: unknown;
  /** Custom service (must extend CoreMailOutboxService) */
  service?: Type<CoreMailOutboxService>;
}

/**
 * Mail outbox (`mailOutbox` config, DEV-4433). Registered automatically by `CoreModule.forRoot()` when `mailOutbox`
 * is configured — without it `EmailService` sends directly, as before, and there is no model, no table and no route.
 * Provides the service (it registers itself with `EmailService` at module init), the admin endpoints and the entry
 * model, which follows `database` like every other model.
 */
@Module({})
export class CoreMailOutboxModule {
  static forRoot(options: CoreMailOutboxModuleOptions = {}): DynamicModule {
    const controller = options.controller ?? CoreMailOutboxController;
    Reflect.defineMetadata(PATH_METADATA, options.path || MAIL_OUTBOX_DEFAULTS.path, controller);
    // A project controller that declares @Roles() itself keeps them: that is how a policy is pinned in code
    if (controller === CoreMailOutboxController || !Reflect.hasOwnMetadata('roles', controller)) {
      const extra = Array.isArray(options.roles)
        ? options.roles.filter((role): role is string => typeof role === 'string' && !!role)
        : [];
      Reflect.defineMetadata('roles', [...new Set([RoleEnum.ADMIN as string, ...extra])], controller);
    }
    return {
      controllers: [controller],
      exports: [CoreMailOutboxService],
      global: true,
      imports: [CorePersistenceModule.forFeature([{ name: MAIL_OUTBOX_MODEL, schema: MailOutboxEntrySchema }])],
      module: CoreMailOutboxModule,
      providers: [
        options.service ? { provide: CoreMailOutboxService, useClass: options.service } : CoreMailOutboxService,
      ],
    };
  }
}
