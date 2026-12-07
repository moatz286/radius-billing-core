import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  createResellerSchema,
  listResellersSchema,
  updateResellerSchema,
  type CreateReseller,
  type ListResellers,
  type UpdateReseller,
} from './resellers.schemas.js';
import { ResellersService } from './resellers.service.js';
import { Staff } from '../../common/staff.decorator.js';

const idSchema = z.uuid();

@Controller('resellers')
export class ResellersController {
  constructor(private readonly resellers: ResellersService) {}

  @Staff('resellers.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createResellerSchema }) body: CreateReseller) {
    return this.resellers.create(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listResellersSchema }) query: ListResellers) {
    return this.resellers.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.resellers.get(user, id);
  }

  @Staff('resellers.manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: updateResellerSchema }) body: UpdateReseller,
  ) {
    return this.resellers.update(user, id, body);
  }
}
