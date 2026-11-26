import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/** The Idempotency-Key header: a retry with the same key must not charge twice. */
export const idempotencyKeySchema = z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9._:-]+$/, 'Letters, digits and . _ : - only');

/** The key, or a 400 that says what is wrong (never a 500). */
export function requireIdempotencyKey(value: string | undefined): string {
  const parsed = idempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException(`Idempotency-Key header: ${value === undefined ? 'required' : parsed.error.issues[0].message}`);
  }
  return parsed.data;
}
