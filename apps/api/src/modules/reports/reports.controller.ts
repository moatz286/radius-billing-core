import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { ReportsService, rangeSchema, type Range } from './reports.service.js';

@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('summary')
  summary(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.reports.summary(user, tenantId);
  }

  @Can(AccessPolicy, 'seller')
  @Get('sales')
  sales(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) query: Range) {
    return this.reports.sales(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get('usage')
  usage(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) query: Range) {
    return this.reports.usage(user, query);
  }
}
