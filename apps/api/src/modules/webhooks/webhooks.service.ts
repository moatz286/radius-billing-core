import { randomBytes } from 'node:crypto';
import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { CryptoService } from '@app/crypto';
import { DatabaseService, Prisma } from '@app/database';
import { PaymentError, defaultProviders, ProviderParseError, type PaymentProviderAdapter } from '@app/payments';
import { isUniqueViolation } from '../../common/db-errors.js';
import { pageOf } from '../../common/pagination.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PaymentsApiService } from '../payments/payments.service.js';
import type { ListCallbacks, SetProvider } from './webhooks.schemas.js';

interface ProviderConfig {
  id: string;
  /** Encrypted (SecretBox). The plain secret is shown once, when it is created. */
  secretEnc: string;
}

/** Headers worth keeping with a callback for later debugging; never credentials. */
const KEPT_HEADERS = ['content-type', 'user-agent', 'x-request-id'];

export type CallbackResult = { received: true; duplicate: boolean; status: 'PROCESSED' | 'REJECTED'; detail: string };

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly providers: Map<string, PaymentProviderAdapter> = defaultProviders();

  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly payments: PaymentsApiService,
  ) {}

  // ---------------------------------------------------------------- the provider's side

  /**
   * A provider tells us a payment happened. Answers 404 for anything that is not a configured
   * provider of a real tenant (it says nothing about which part was wrong), 401 for a bad signature.
   * A callback that is genuine but cannot be applied (wrong amount, expired reference, unknown
   * reference) is kept, marked REJECTED for a person to read, and answered 200 so the provider stops
   * retrying. A genuine callback that fails for our own reasons is answered 5xx so they retry.
   */
  async receive(providerId: string, slug: string, headers: Record<string, string | undefined>, rawBody: Buffer): Promise<CallbackResult> {
    const adapter = this.providers.get(providerId);
    const tenant = await this.db.tenant.findFirst({ where: { slug, status: 'ACTIVE' } });
    const config = tenant ? this.configOf(tenant.settings) : null;
    if (!adapter || !tenant || !config || config.id !== providerId) throw new NotFoundException('Not found');

    if (!adapter.verify({ headers, rawBody, secret: this.crypto.decrypt(config.secretEnc) })) {
      this.logger.warn(`Callback with a bad signature: provider=${providerId} tenant=${tenant.id}`);
      throw new UnauthorizedException('Invalid signature');
    }
    let event;
    try {
      event = adapter.parse(rawBody);
    } catch (e) {
      if (e instanceof ProviderParseError) throw new BadRequestException(e.message);
      throw e;
    }

    // One row per provider event. A retry finds it: a finished one is answered again, an unfinished
    // one (we failed part-way) is processed again.
    let row;
    try {
      row = await this.db.paymentCallback.create({
        data: {
          tenantId: tenant.id,
          provider: providerId,
          providerEventId: event.eventId,
          signatureValid: true,
          rawBody: rawBody.toString('utf8'),
          headers: Object.fromEntries(KEPT_HEADERS.flatMap((h) => (headers[h] ? [[h, headers[h]]] : []))),
          status: 'VERIFIED',
        },
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      row = await this.db.paymentCallback.findUniqueOrThrow({ where: { provider_providerEventId: { provider: providerId, providerEventId: event.eventId } } });
      if (row.tenantId !== tenant.id) throw new NotFoundException('Not found'); // another tenant's event id
      if (row.status === 'PROCESSED' || row.status === 'REJECTED') {
        return { received: true, duplicate: true, status: row.status, detail: row.error ?? 'ok' };
      }
    }

    const outcome = await this.apply(tenant, providerId, event);
    await this.db.paymentCallback.update({
      where: { id: row.id },
      data: { status: outcome.ok ? 'PROCESSED' : 'REJECTED', error: outcome.ok ? null : outcome.detail, processedAt: new Date(), transactionId: outcome.transactionId ?? null },
    });
    if (!outcome.ok) this.logger.warn(`Callback ${event.eventId} refused: ${outcome.detail} (tenant ${tenant.id})`);
    return { received: true, duplicate: false, status: outcome.ok ? 'PROCESSED' : 'REJECTED', detail: outcome.detail };
  }

  private async apply(
    tenant: { id: string; currency: string },
    providerId: string,
    event: { kind: 'paid' | 'failed' | 'ignored'; reference: string; providerRef: string; amountMinor: number; currency: string },
  ): Promise<{ ok: boolean; detail: string; transactionId?: string }> {
    if (event.kind !== 'paid') return { ok: true, detail: `no action for a ${event.kind} event` };
    // The reference must be this tenant's own: one tenant's secret must never settle another's payment.
    const ref = await this.db.paymentReference.findFirst({ where: { id: event.reference, tenantId: tenant.id } });
    if (!ref) return { ok: false, detail: 'reference_not_found' };
    if (event.currency !== tenant.currency) return { ok: false, detail: 'currency_mismatch', transactionId: ref.transactionId };
    try {
      const r = await this.payments.payments.settleByProvider(ref.id, { provider: providerId, providerRef: event.providerRef, amountMinor: event.amountMinor });
      return { ok: true, detail: r.outcome, transactionId: ref.transactionId };
    } catch (e) {
      if (e instanceof PaymentError) return { ok: false, detail: e.code, transactionId: ref.transactionId };
      throw e;
    }
  }

  // ---------------------------------------------------------------- the admin's side

  async getProvider(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id } });
    const config = this.configOf(tenant.settings);
    return { provider: config?.id ?? null, configured: !!config, availableProviders: [...this.providers.keys()], webhookPath: config ? this.pathFor(config.id, tenant.slug) : null };
  }

  /** Turns a provider on, or rotates its secret. The secret is returned here and never again. */
  async setProvider(user: AuthUser, input: SetProvider) {
    if (!this.providers.has(input.provider)) throw new BadRequestException(`Unknown provider "${input.provider}"`);
    if (!this.crypto.isConfigured) throw new BadRequestException('Secret encryption is not configured on this server');
    const tenantId = tenantScope(user, input.tenantId);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const secret = randomBytes(32).toString('base64url');
    const onlineProvider: ProviderConfig = { id: input.provider, secretEnc: this.crypto.encrypt(secret) };
    await this.db.tenant.update({ where: { id: tenantId }, data: { settings: { ...(tenant.settings as object | null), onlineProvider } as unknown as Prisma.InputJsonValue } });
    await this.audit.record({ tenantId, actor: user.id, action: 'tenant.online-provider-set', entity: 'Tenant', entityId: tenantId, meta: { provider: input.provider } });
    return { provider: input.provider, secret, webhookPath: this.pathFor(input.provider, tenant.slug) };
  }

  async removeProvider(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id } });
    const { onlineProvider: _gone, ...rest } = (tenant.settings ?? {}) as Record<string, unknown>;
    await this.db.tenant.update({ where: { id }, data: { settings: rest as Prisma.InputJsonValue } });
    await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.online-provider-removed', entity: 'Tenant', entityId: id });
    return { provider: null, configured: false };
  }

  /** What providers have sent, newest first, so a refused payment can be found and settled by hand. */
  async listCallbacks(user: AuthUser, q: ListCallbacks) {
    const where: Prisma.PaymentCallbackWhereInput = {};
    if (user.role === 'SUPER_ADMIN') {
      if (q.tenantId) where.tenantId = q.tenantId;
    } else {
      where.tenantId = tenantScope(user, q.tenantId);
    }
    if (q.status) where.status = q.status;
    const rows = await this.db.paymentCallback.findMany({
      where,
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return {
      items: page.items.map((r) => ({ id: r.id, provider: r.provider, eventId: r.providerEventId, status: r.status, error: r.error, transactionId: r.transactionId, receivedAt: r.receivedAt, processedAt: r.processedAt, body: r.rawBody })),
      nextCursor: page.nextCursor,
    };
  }

  private pathFor(provider: string, slug: string): string {
    return `/webhooks/payments/${provider}/${slug}`;
  }

  private configOf(settings: unknown): ProviderConfig | null {
    const c = (settings as { onlineProvider?: Partial<ProviderConfig> } | null)?.onlineProvider;
    return c && typeof c.id === 'string' && typeof c.secretEnc === 'string' ? { id: c.id, secretEnc: c.secretEnc } : null;
  }
}
