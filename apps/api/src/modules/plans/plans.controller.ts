import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  createPlanSchema,
  listPlansSchema,
  updatePlanSchema,
  type CreatePlan,
  type ListPlans,
  type UpdatePlan,
} from './plans.schemas.js';
import { PlansService } from './plans.service.js';
import { Staff } from '../../common/staff.decorator.js';

const idSchema = z.uuid();

@Controller('plans')
export class PlansController {
  constructor(private readonly plans: PlansService) {}

  @Staff('plans.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createPlanSchema }) body: CreatePlan) {
    return this.plans.create(user, body);
  }

  /** Sellers need the plan list too; the service shows them only sellable plans. */
  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listPlansSchema }) query: ListPlans) {
    return this.plans.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.plans.get(user, id);
  }

  @Staff('plans.manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: updatePlanSchema }) body: UpdatePlan,
  ) {
    return this.plans.update(user, id, body);
  }
}
