import { Prisma } from '@app/database';
import { z } from 'zod';

export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;

/** A non-negative amount with at most two decimals, as a string so nothing rounds on the way in. */
export const moneySchema = z
  .union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use a non-negative amount with at most 2 decimals'));

/** A signed, non-zero amount: credit positive, debit negative. */
export const signedMoneySchema = z
  .union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'Use an amount with at most 2 decimals'))
  .refine((s) => Number(s) !== 0, 'The amount cannot be zero');

/** price × quantity less the reseller's discount, rounded half up to 2 decimals. */
export function saleTotal(unitPrice: Decimal, quantity: number, discountPct: Decimal): Decimal {
  return unitPrice
    .mul(quantity)
    .mul(new Decimal(100).minus(discountPct))
    .div(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

export const fmt = (d: Decimal | null): string | null => (d === null ? null : d.toFixed(2));
