import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string().min(1).max(1024),
});
export type Login = z.infer<typeof loginSchema>;

export const bootstrapSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  // Strength rules apply when a password is set, not at sign-in.
  password: z.string().min(12, 'Use at least 12 characters').max(1024),
});
export type Bootstrap = z.infer<typeof bootstrapSchema>;
