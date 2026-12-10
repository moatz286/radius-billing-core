import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { LogsService, listLoginsSchema, summaryLoginsSchema, type ListLogins, type SummaryLogins } from './logs.service.js';

@Controller('logs')
export class LogsController {
  constructor(private readonly logs: LogsService) {}

  /** Login attempts: who tried to connect, from which device, and whether it was accepted. */
  @Can(AccessPolicy, 'seller')
  @Get('logins')
  logins(@CurrentUser() user: AuthUser, @Query({ schema: listLoginsSchema }) query: ListLogins) {
    return this.logs.logins(user, query);
  }

  /** The same log at a glance: accepted and rejected per day, the accounts and devices with the most rejections. */
  @Can(AccessPolicy, 'seller')
  @Get('logins/summary')
  summary(@CurrentUser() user: AuthUser, @Query({ schema: summaryLoginsSchema }) query: SummaryLogins) {
    return this.logs.summary(user, query);
  }
}
