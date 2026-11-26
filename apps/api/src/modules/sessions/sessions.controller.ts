import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { SessionsService, listSessionsSchema, type ListSessions } from './sessions.service.js';

@Controller('sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listSessionsSchema }) query: ListSessions) {
    return this.sessions.list(user, query);
  }
}
