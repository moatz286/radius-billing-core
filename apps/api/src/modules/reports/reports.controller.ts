import { Controller, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { DistributorsService, distributorLogSchema, distributorsQuerySchema, type DistributorLog, type DistributorsQuery } from './distributors.service.js';
import { ReportsService, rangeSchema, type Range } from './reports.service.js';
import { Staff } from '../../common/staff.decorator.js';

@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly distributors: DistributorsService,
  ) {}

  @Staff('reports.view')
  @Get('summary')
  summary(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.reports.summary(user, tenantId);
  }

  @Can(AccessPolicy, 'seller')
  @Get('sales')
  sales(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) query: Range) {
    return this.reports.sales(user, query);
  }

  /** Takings less expenses per day, with the expenses by category. For the provider's administrator. */
  @Staff('reports.view')
  @Get('financial')
  financial(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) query: Range) {
    return this.reports.financial(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get('usage')
  usage(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) query: Range) {
    return this.reports.usage(user, query);
  }

  /** Per distributor, for a period: sales at retail and at cost, margin, refunds, top-ups, balance. A reseller sees only their own row. */
  @Can(AccessPolicy, 'seller')
  @Get('distributors')
  distributorSummary(@CurrentUser() user: AuthUser, @Query({ schema: distributorsQuerySchema }) query: DistributorsQuery) {
    return this.distributors.summary(user, query);
  }

  /** One distributor's revenue log. */
  @Can(AccessPolicy, 'seller')
  @Get('distributors/:id/log')
  distributorLog(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Query({ schema: distributorLogSchema }) query: DistributorLog) {
    return this.distributors.log(user, id, query);
  }
}
