import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { createTenantSchema, updateTenantSchema, type CreateTenant, type UpdateTenant } from './tenants.schemas.js';
import { TenantsService } from './tenants.service.js';

const idSchema = z.uuid();

@Controller('tenants')
export class TenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Can(AccessPolicy, 'superAdmin')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createTenantSchema }) body: CreateTenant) {
    return this.tenants.create(user, body);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.tenants.list(user);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Get('owners')
  owners() {
    return this.tenants.owners();
  }

  @Can(AccessPolicy, 'superAdmin')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.tenants.get(user, id);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateTenantSchema }) body: UpdateTenant) {
    return this.tenants.update(user, id, body);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.tenants.remove(user, id);
  }
}
