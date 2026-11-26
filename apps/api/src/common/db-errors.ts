/** True for a Prisma unique-constraint violation (optionally on a given field). */
export function isUniqueViolation(e: unknown, field?: string): boolean {
  if (typeof e !== 'object' || e === null || (e as { code?: string }).code !== 'P2002') return false;
  if (!field) return true;
  const target = (e as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) ? target.includes(field) : typeof target === 'string' && target.includes(field);
}
