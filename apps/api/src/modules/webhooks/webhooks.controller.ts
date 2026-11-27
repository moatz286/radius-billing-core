import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { listCallbacksSchema, providerIdSchema, setProviderSchema, type ListCallbacks, type SetProvider } from './webhooks.schemas.js';
import { WebhooksService } from './webhooks.service.js';

const slugSchema = z.string().trim().min(1).max(60).toLowerCase();

@Controller()
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  /** Called by the payment provider, not by a person: authenticated by its signature, not a token. */
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('webhooks/payments/:provider/:slug')
  receive(
    @Param('provider', { schema: providerIdSchema }) provider: string,
    @Param('slug', { schema: slugSchema }) slug: string,
    @Req() req: Request & { rawBody?: Buffer },
  ) {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
    return this.webhooks.receive(provider, slug, headers, req.rawBody ?? Buffer.alloc(0));
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('payments/provider')
  get(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.webhooks.getProvider(user, tenantId);
  }

  /** Turns a provider on or rotates its secret. The secret appears in this response only. */
  @Can(AccessPolicy, 'tenantAdmin')
  @Put('payments/provider')
  set(@CurrentUser() user: AuthUser, @Body({ schema: setProviderSchema }) body: SetProvider) {
    return this.webhooks.setProvider(user, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Delete('payments/provider')
  remove(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.webhooks.removeProvider(user, tenantId);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('payments/callbacks')
  callbacks(@CurrentUser() user: AuthUser, @Query({ schema: listCallbacksSchema }) query: ListCallbacks) {
    return this.webhooks.listCallbacks(user, query);
  }
}
