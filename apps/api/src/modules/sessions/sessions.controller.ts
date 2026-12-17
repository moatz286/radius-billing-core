import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { z } from 'zod';
import { SessionsService, listCommandsSchema, listSessionsSchema, type ListCommands, type ListSessions } from './sessions.service.js';
import { Staff } from '../../common/staff.decorator.js';

@Controller('sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listSessionsSchema }) query: ListSessions) {
    return this.sessions.list(user, query);
  }

  @Staff('sessions.disconnect')
  @Get('commands')
  commands(@CurrentUser() user: AuthUser, @Query({ schema: listCommandsSchema }) query: ListCommands) {
    return this.sessions.commands(user, query);
  }

  @Staff('sessions.disconnect')
  @Post(':id/disconnect')
  disconnect(@CurrentUser() user: AuthUser, @Param('id', { schema: z.string().regex(/^\d{1,18}$/) }) id: string) {
    return this.sessions.disconnect(user, id);
  }
}
