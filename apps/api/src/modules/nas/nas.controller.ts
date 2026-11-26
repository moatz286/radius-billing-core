import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { createNasSchema, listNasSchema, updateNasSchema, type CreateNas, type ListNas, type UpdateNas } from './nas.schemas.js';
import { NasService } from './nas.service.js';

const idSchema = z.coerce.number().int().positive();

@Controller('nas')
export class NasController {
  constructor(private readonly nas: NasService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createNasSchema }) body: CreateNas) {
    return this.nas.create(user, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listNasSchema }) query: ListNas) {
    return this.nas.list(user, query);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.get(user, id);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number, @Body({ schema: updateNasSchema }) body: UpdateNas) {
    return this.nas.update(user, id, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post(':id/rotate-secret')
  rotate(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.rotateSecret(user, id);
  }
}
