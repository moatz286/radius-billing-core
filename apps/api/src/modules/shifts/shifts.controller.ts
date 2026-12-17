import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { closeShiftSchema, listShiftsSchema, openShiftSchema, type CloseShift, type ListShifts, type OpenShift } from './shifts.schemas.js';
import { ShiftsService } from './shifts.service.js';

const idSchema = z.uuid();

@Controller('pos/shifts')
export class ShiftsController {
  constructor(private readonly shifts: ShiftsService) {}

  @Can(AccessPolicy, 'seller')
  @Post('open')
  open(@CurrentUser() user: AuthUser, @Body({ schema: openShiftSchema }) body: OpenShift) {
    return this.shifts.open(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get('current')
  current(@CurrentUser() user: AuthUser) {
    return this.shifts.current(user);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listShiftsSchema }) query: ListShifts) {
    return this.shifts.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.shifts.get(user, id);
  }

  @Can(AccessPolicy, 'seller')
  @Post(':id/close')
  close(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: closeShiftSchema }) body: CloseShift) {
    return this.shifts.close(user, id, body);
  }
}
