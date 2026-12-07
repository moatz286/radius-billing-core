import { z } from 'zod';
import { windowMinutes } from '@app/radius';

/** Money in SDG with at most two decimals, as a string so nothing rounds on the way. */
export const moneySchema = z
  .union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use a non-negative amount with at most 2 decimals'));

const planFields = {
  code: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, - and _ only'),
  name: z.string().trim().min(1).max(120),
  price: moneySchema,
  /** Wall-clock life, starting at first login. */
  validitySeconds: z.number().int().min(60).max(5 * 365 * 86_400),
  /** Total online time. Null: unlimited. */
  uptimeSeconds: z.number().int().min(60).nullable(),
  /** Total data in MiB. Null: unlimited. */
  dataMiB: z.number().int().min(1).max(100_000_000).nullable(),
  downKbps: z.number().int().min(8).max(10_000_000),
  upKbps: z.number().int().min(8).max(10_000_000),
  simultaneousUse: z.number().int().min(1).max(10),
  macBind: z.boolean(),
  idleTimeout: z.number().int().min(30).max(86_400).nullable(),
  interimInterval: z.number().int().min(60).max(3600),
  isActive: z.boolean(),
};

/** MikroTik burst: the plan may go faster than its speed for `timeSeconds` while the average stays under the threshold. */
export const burstSchema = z.object({
  downKbps: z.number().int().min(8).max(10_000_000),
  upKbps: z.number().int().min(8).max(10_000_000),
  thresholdDownKbps: z.number().int().min(8).max(10_000_000),
  thresholdUpKbps: z.number().int().min(8).max(10_000_000),
  timeSeconds: z.number().int().min(1).max(3600),
});
export type Burst = z.infer<typeof burstSchema>;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24 hours, Khartoum time');
const kbps = z.number().int().min(8).max(10_000_000);

/** A stretch of the day (Khartoum time) with its own speed, such as a night boost. `to` earlier than `from` runs past midnight. */
export const speedWindowSchema = z.object({ from: hhmm, to: hhmm, downKbps: kbps, upKbps: kbps }).refine((w) => w.from !== w.to, { path: ['to'], message: 'A window cannot start and end at the same time' });
export const speedWindowsSchema = z
  .array(speedWindowSchema)
  .max(4, 'At most four windows')
  .superRefine((windows, ctx) => {
    const seen = new Set<number>();
    windows.forEach((w, i) => {
      for (const m of windowMinutes(w)) {
        if (seen.has(m)) {
          ctx.addIssue({ code: 'custom', path: [i], message: 'Windows cannot overlap' });
          return;
        }
      }
      for (const m of windowMinutes(w)) seen.add(m);
    });
  });
export type SpeedWindowInput = z.infer<typeof speedWindowSchema>;

/** Fair use: after `afterMiB` of data in the period the subscriber slows to this speed until the next renewal. */
export const fairUseSchema = z.object({ afterMiB: z.number().int().min(1).max(100_000_000), downKbps: kbps, upKbps: kbps });
export type FairUse = z.infer<typeof fairUseSchema>;

export const createPlanSchema = z.object({
  tenantId: z.uuid().optional(), // a super admin names the tenant; everyone else gets their own
  code: planFields.code,
  name: planFields.name,
  price: planFields.price,
  validitySeconds: planFields.validitySeconds,
  uptimeSeconds: planFields.uptimeSeconds.default(null),
  dataMiB: planFields.dataMiB.default(null),
  downKbps: planFields.downKbps,
  upKbps: planFields.upKbps,
  simultaneousUse: planFields.simultaneousUse.default(1),
  macBind: planFields.macBind.default(false),
  idleTimeout: planFields.idleTimeout.default(null),
  interimInterval: planFields.interimInterval.default(300),
  burst: burstSchema.nullable().default(null),
  fairUse: fairUseSchema.nullable().default(null),
  speedWindows: speedWindowsSchema.default([]),
});
export type CreatePlan = z.infer<typeof createPlanSchema>;

/** The plan code is fixed: it is how plans are referred to on printed material. */
export const updatePlanSchema = z
  .object({ ...planFields, burst: burstSchema.nullable(), fairUse: fairUseSchema.nullable(), speedWindows: speedWindowsSchema, code: z.never().optional() })
  .omit({ code: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdatePlan = z.infer<typeof updatePlanSchema>;

export const listPlansSchema = z.object({
  tenantId: z.uuid().optional(),
  active: z.stringbool().optional(),
});
export type ListPlans = z.infer<typeof listPlansSchema>;
