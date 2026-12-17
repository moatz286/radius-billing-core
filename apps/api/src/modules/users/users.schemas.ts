import { z } from 'zod';

const password = z.string().min(12, 'Use at least 12 characters').max(1024);

export const createUserSchema = z.object({
  tenantId: z.uuid().optional(),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password,
  locale: z.enum(['ar', 'en']).default('ar'),
  /** Limits this administrator to what the role allows. Without one they can do everything. */
  staffRoleId: z.uuid().optional(),
});
export type CreateUser = z.infer<typeof createUserSchema>;

export const updateUserSchema = z
  .object({ isActive: z.boolean(), locale: z.enum(['ar', 'en']), staffRoleId: z.uuid().nullable() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateUser = z.infer<typeof updateUserSchema>;

export const resetPasswordSchema = z.object({ password });
export type ResetPassword = z.infer<typeof resetPasswordSchema>;

export const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: password });
export type ChangePassword = z.infer<typeof changePasswordSchema>;

export const listUsersSchema = z.object({ tenantId: z.uuid().optional() });
export type ListUsers = z.infer<typeof listUsersSchema>;
