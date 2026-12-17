import { describe, expect, it } from 'vitest';
import type { AuthUser } from '../../modules/auth/auth-user.js';
import { resellerScope, tenantScope, tenantWhere } from './tenant-scope.js';

const user = (o: Partial<AuthUser>): AuthUser => ({
  id: 'u', tenantId: 't1', resellerId: null, role: 'TENANT_ADMIN', email: 'a@b.c', locale: 'ar', ...o,
});

describe('tenantScope', () => {
  it('uses the caller’s own tenant', () => {
    expect(tenantScope(user({}))).toBe('t1');
    expect(tenantScope(user({}), 't1')).toBe('t1');
  });
  it('refuses another tenant instead of replacing it', () => {
    expect(() => tenantScope(user({}), 't2')).toThrow('Not your tenant');
    expect(() => tenantScope(user({ role: 'RESELLER' }), 't2')).toThrow('Not your tenant');
  });
  it('makes a super admin name the tenant', () => {
    const sa = user({ role: 'SUPER_ADMIN', tenantId: null, tenantIds: ['t9'] });
    expect(() => tenantScope(sa)).toThrow('tenantId is required');
    expect(tenantScope(sa, 't9')).toBe('t9');
  });
  it('refuses a tenant a super admin may not act on', () => {
    const sa = user({ role: 'SUPER_ADMIN', tenantId: null, tenantIds: ['t9'] });
    expect(() => tenantScope(sa, 't8')).toThrow('Not your tenant');
    expect(() => tenantScope(user({ role: 'SUPER_ADMIN', tenantId: null }), 't9')).toThrow('Not your tenant');
  });
  it('refuses an account with no tenant', () => {
    expect(() => tenantScope(user({ tenantId: null }))).toThrow('no tenant');
  });
});

describe('tenantWhere', () => {
  it('limits a super admin to their own providers, never to all of them', () => {
    const sa = user({ role: 'SUPER_ADMIN', tenantId: null, tenantIds: ['t9', 't7'] });
    expect(tenantWhere(sa)).toEqual({ tenantId: { in: ['t9', 't7'] } });
    expect(tenantWhere(sa, 't7')).toEqual({ tenantId: 't7' });
    expect(() => tenantWhere(sa, 't1')).toThrow('Not your tenant');
    expect(tenantWhere(user({ role: 'SUPER_ADMIN', tenantId: null }))).toEqual({ tenantId: { in: [] } });
  });
  it('keeps everyone else on their own tenant', () => {
    expect(tenantWhere(user({}))).toEqual({ tenantId: 't1' });
  });
});

describe('resellerScope', () => {
  it('restricts only resellers', () => {
    expect(resellerScope(user({}))).toBeNull();
    expect(resellerScope(user({ role: 'RESELLER', resellerId: 'r1' }))).toBe('r1');
  });
  it('refuses a reseller account with no reseller', () => {
    expect(() => resellerScope(user({ role: 'RESELLER' }))).toThrow('not linked');
  });
});
