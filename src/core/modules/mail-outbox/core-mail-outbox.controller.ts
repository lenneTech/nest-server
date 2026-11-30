import { BadRequestException, Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { Roles } from '../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import { SkipTenantCheck } from '../tenant/core-tenant.decorators.js';
import { CoreMailOutboxService } from './core-mail-outbox.service.js';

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
 * Admin endpoints of the mail outbox (`mailOutbox` config): `GET /mail-outbox` lists the stored mails WITHOUT their
 * content (filter `status`: `pending`, `sending`, `sent`, `failed`; paging `limit` / `offset`), and
 * `POST /mail-outbox/:id/retry` gives a failed mail a new round of attempts.
 *
 * ADMIN only by default; `mailOutbox.roles` adds roles (applied at boot onto this class — a subclass that re-declares
 * `@Roles()` keeps its own). Global roles (`@SkipTenantCheck()`): the outbox spans tenants.
 */
@ApiTags('mail-outbox')
@Controller('mail-outbox')
@Roles(RoleEnum.ADMIN)
@SkipTenantCheck()
export class CoreMailOutboxController {
  constructor(protected readonly mailOutboxService: CoreMailOutboxService) {}

  @ApiOperation({ summary: 'Stored mails without their content, newest first' })
  @ApiQuery({ enum: ['pending', 'sending', 'sent', 'failed'], name: 'status', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  @Get()
  async list(@Query('status') status?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    if (status !== undefined && status !== '' && !['failed', 'pending', 'sending', 'sent'].includes(status)) {
      throw new BadRequestException('status must be one of pending, sending, sent, failed');
    }
    return this.mailOutboxService.list({
      limit: parseCount(limit, 'limit'),
      offset: parseCount(offset, 'offset'),
      status: (status || undefined) as any,
    });
  }

  @ApiOperation({ summary: 'Give a failed mail a new round of attempts' })
  @Post(':id/retry')
  async retry(@Param('id') id: string) {
    const entry = await this.mailOutboxService.retry(id);
    if (!entry) {
      throw new NotFoundException('No failed mail with this id');
    }
    return entry;
  }
}
