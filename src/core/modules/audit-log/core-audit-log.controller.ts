import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { Roles } from '../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import { SkipTenantCheck } from '../tenant/core-tenant.decorators.js';
import { CoreAuditLogService } from './core-audit-log.service.js';

/** A time from a query parameter, or `undefined`; an unreadable one is a 400, not a silently ignored filter */
function parseTime(value: string | undefined, name: string): Date | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const time = /^\d+$/.test(value) ? new Date(Number(value)) : new Date(value);
  if (Number.isNaN(time.getTime())) {
    throw new BadRequestException(`${name} must be an ISO date or a timestamp in milliseconds`);
  }
  return time;
}

/** A non-negative integer from a query parameter, or `undefined` */
function parseCount(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new BadRequestException(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

/**
 * Read endpoint of the audit log (`auditLog` config): `GET /audit-log` with the filters `model`, `recordId`, `userId`,
 * `action`, `from`, `to` and the paging `limit` (at most 500) / `offset`, newest first.
 *
 * ADMIN only by default; `auditLog.roles` adds roles (applied at boot onto this class — a subclass that re-declares
 * `@Roles()` keeps its own). The roles are GLOBAL roles (`@SkipTenantCheck()`): the log spans tenants.
 */
@ApiTags('audit-log')
@Controller('audit-log')
@Roles(RoleEnum.ADMIN)
@SkipTenantCheck()
export class CoreAuditLogController {
  constructor(protected readonly auditLogService: CoreAuditLogService) {}

  @ApiOperation({ summary: 'Audit log entries (who, when, what — field names only), newest first' })
  @ApiQuery({ name: 'model', required: false })
  @ApiQuery({ name: 'recordId', required: false })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ description: 'ISO date or timestamp (ms), inclusive', name: 'from', required: false })
  @ApiQuery({ description: 'ISO date or timestamp (ms), exclusive', name: 'to', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  @Get()
  async find(
    @Query('model') model?: string,
    @Query('recordId') recordId?: string,
    @Query('userId') userId?: string,
    @Query('action') action?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.auditLogService.find({
      action,
      from: parseTime(from, 'from'),
      limit: parseCount(limit, 'limit'),
      model,
      offset: parseCount(offset, 'offset'),
      recordId,
      to: parseTime(to, 'to'),
      userId,
    });
  }
}
