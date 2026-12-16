import { DynamicModule, Module, Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';

import { CorePersistenceModule } from '../../common/persistence/core-persistence.module.js';
import {
  DOWNLOAD_TICKET_DEFAULTS,
  DOWNLOAD_TICKET_MODEL,
  DOWNLOAD_TICKET_OPTIONS,
} from './core-download-ticket.constants.js';
import { CoreDownloadTicketController } from './core-download-ticket.controller.js';
import { DownloadTicketSchema } from './core-download-ticket.models.js';
import { CoreDownloadTicketService } from './core-download-ticket.service.js';

/** Options of `CoreDownloadTicketModule.forRoot()` */
export interface CoreDownloadTicketModuleOptions {
  /** Custom controller (must extend CoreDownloadTicketController) */
  controller?: Type<CoreDownloadTicketController>;
  /** Route prefix (`downloadTickets.path`) @default 'downloads' */
  path?: string;
  /** Custom service (must extend CoreDownloadTicketService) */
  service?: Type<CoreDownloadTicketService>;
}

/**
 * One-time download links (`downloadTickets` config). Registered automatically by `CoreModule.forRoot()` when
 * `downloadTickets` is configured — without it there is no model, no table and no route. Provides the service
 * (inject it to register producers and issue links), the public redeem route and the ticket model, which follows
 * `database` like every other model.
 */
@Module({})
export class CoreDownloadTicketModule {
  static forRoot(options: CoreDownloadTicketModuleOptions = {}): DynamicModule {
    const controller = options.controller ?? CoreDownloadTicketController;
    const path = typeof options.path === 'string' && options.path.trim() ? options.path.trim() : undefined;
    // A project controller that declares its own route keeps it; the configured path wins over both
    if (path || controller === CoreDownloadTicketController || !Reflect.hasOwnMetadata(PATH_METADATA, controller)) {
      Reflect.defineMetadata(PATH_METADATA, path ?? DOWNLOAD_TICKET_DEFAULTS.path, controller);
    }
    return {
      controllers: [controller],
      exports: [CoreDownloadTicketService],
      global: true,
      imports: [CorePersistenceModule.forFeature([{ name: DOWNLOAD_TICKET_MODEL, schema: DownloadTicketSchema }])],
      module: CoreDownloadTicketModule,
      providers: [
        { provide: DOWNLOAD_TICKET_OPTIONS, useValue: { controller } },
        options.service ? { provide: CoreDownloadTicketService, useClass: options.service } : CoreDownloadTicketService,
      ],
    };
  }
}
