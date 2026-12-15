import { provisionVouchers, type Tx } from './provision.js';
import { generateCodes, type CodeOptions } from './voucher-code.js';

/** Cards are numbers only: the character set is not a choice here. */
export interface BatchSpec extends Omit<CodeOptions, 'charset'> {
  tenantId: string;
  planId: string;
  /** The plan's FreeRADIUS group. */
  radiusGroup: string;
  /** Null for a single voucher that belongs to no printed batch (an online sale). */
  batchId?: string | null;
  resellerId?: string | null;
  quantity: number;
  /** When set, the vouchers are created as sold at this time. */
  soldAt?: Date | null;
}

/**
 * Creates `quantity` UNUSED vouchers with unique codes and makes each loginable,
 * in the caller's transaction. A code that already exists (rare, but codes are
 * globally unique) is replaced by a fresh one until the batch is complete.
 * Returns the new codes.
 */
export async function createVoucherBatch(tx: Tx, spec: BatchSpec): Promise<string[]> {
  const created: string[] = [];
  for (let attempt = 0; created.length < spec.quantity; attempt++) {
    if (attempt > 20) throw new Error('Could not find enough unused voucher codes; use a longer code length');
    const want = spec.quantity - created.length;
    const rows = await tx.voucher.createManyAndReturn({
      data: generateCodes(want, { length: spec.length, prefix: spec.prefix, charset: 'numeric' }).map((username) => ({
        tenantId: spec.tenantId,
        planId: spec.planId,
        batchId: spec.batchId ?? null,
        resellerId: spec.resellerId ?? null,
        username,
        soldAt: spec.soldAt ?? null,
      })),
      skipDuplicates: true,
      select: { username: true },
    });
    created.push(...rows.map((r) => r.username));
  }
  await provisionVouchers(tx, created, spec.radiusGroup);
  return created;
}
