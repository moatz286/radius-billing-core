import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { createNasSchema, listNasSchema, summaryNasSchema, updateNasSchema, type CreateNas, type ListNas, type SummaryNas, type UpdateNas } from './nas.schemas.js';
import { NasService } from './nas.service.js';
import { Staff } from '../../common/staff.decorator.js';

const idSchema = z.coerce.number().int().positive();

@Controller('nas')
export class NasController {
  constructor(private readonly nas: NasService) {}

  @Staff('devices.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createNasSchema }) body: CreateNas) {
    return this.nas.create(user, body);
  }

  @Staff('devices.manage')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listNasSchema }) query: ListNas) {
    return this.nas.list(user, query);
  }

  /** Devices with coordinates, for the map. Takes the list's filters. */
  @Staff('devices.manage')
  @Get('map')
  map(@CurrentUser() user: AuthUser, @Query({ schema: listNasSchema }) query: ListNas) {
    return this.nas.map(user, query);
  }

  /** Counts per health state, for the header of the device screen. */
  @Staff('devices.manage')
  @Get('summary')
  summary(@CurrentUser() user: AuthUser, @Query({ schema: summaryNasSchema }) query: SummaryNas) {
    return this.nas.summary(user, query);
  }

  /** The hub's WireGuard peers, as text to append to its interface config. Platform operator only. */
  @Can(AccessPolicy, 'superAdmin')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('Cache-Control', 'private, no-store')
  @Get('wireguard/hub-peers')
  hubPeers(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.nas.hubPeersText(user, tenantId);
  }

  @Staff('devices.manage')
  @Header('Cache-Control', 'private, no-store')
  @Get(':id/provision')
  provision(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.provision(user, id);
  }

  @Staff('devices.manage')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.get(user, id);
  }

  @Staff('devices.manage')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number, @Body({ schema: updateNasSchema }) body: UpdateNas) {
    return this.nas.update(user, id, body);
  }

  @Staff('devices.manage')
  @Post(':id/rotate-secret')
  rotate(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.rotateSecret(user, id);
  }

  @Staff('devices.manage')
  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.nas.remove(user, id);
  }
}
