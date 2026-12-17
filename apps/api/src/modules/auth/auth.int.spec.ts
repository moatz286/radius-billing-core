import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BOOTSTRAP_TOKEN, TEST_DB_URL, TEST_PASSWORD, startTestApp, type TestApp } from '../../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('API foundation: health, sign-in, roles', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp('radius_api_auth_test');
  }, 180_000);
  afterAll(() => t?.close());

  describe('health', () => {
    it('is public, and readiness proves the database', async () => {
      expect((await t.call('GET', '/health')).body).toEqual({ status: 'ok' });
      expect((await t.call('GET', '/ready')).body).toEqual({ status: 'ok', database: 'up' });
    });
  });

  describe('everything else is closed by default', () => {
    it('answers 401 with no credentials and with a bad token', async () => {
      expect((await t.call('GET', '/auth/me')).status).toBe(401);
      expect((await t.call('GET', '/auth/me', { token: 'not.a.jwt' })).status).toBe(401);
    });
  });

  describe('POST /auth/login', () => {
    it('signs in and returns the user without a password hash', async () => {
      const ten = await t.tenant();
      const u = await t.user({ role: 'TENANT_ADMIN', tenantId: ten.id });
      const res = await t.call('POST', '/auth/login', { body: { email: u.email.toUpperCase(), password: TEST_PASSWORD } });
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ id: u.id, role: 'TENANT_ADMIN', tenantId: ten.id });
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt/i);
      const me = await t.call('GET', '/auth/me', { token: res.body.accessToken });
      expect(me.body).toMatchObject({ id: u.id, email: u.email });
    });

    it('says when the token expires: expiresIn is seconds, expiresAt the same moment', async () => {
      const u = await t.user({ role: 'SUPER_ADMIN' });
      const before = Date.now();
      const res = await t.call('POST', '/auth/login', { body: { email: u.email, password: TEST_PASSWORD } });
      expect(res.body.tokenType).toBe('Bearer');
      expect(Number.isInteger(res.body.expiresIn)).toBe(true);
      // The token itself says how long it lives: exp - iat is expiresIn, in seconds.
      const claims = JSON.parse(Buffer.from(res.body.accessToken.split('.')[1], 'base64url').toString());
      expect(res.body.expiresIn).toBe(claims.exp - claims.iat);
      expect(Date.parse(res.body.expiresAt)).toBeGreaterThanOrEqual(before + res.body.expiresIn * 1000);
      expect(Date.parse(res.body.expiresAt)).toBeLessThanOrEqual(Date.now() + res.body.expiresIn * 1000);
    });

    it('gives the same answer for a wrong password and an unknown email', async () => {
      const u = await t.user({ role: 'SUPER_ADMIN' });
      const wrong = await t.call('POST', '/auth/login', { body: { email: u.email, password: 'wrong-password' } });
      const unknown = await t.call('POST', '/auth/login', { body: { email: 'nobody@example.test', password: 'wrong-password' } });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
    });

    it('rejects a malformed body with 400 naming the field', async () => {
      const res = await t.call('POST', '/auth/login', { body: { email: 'not-an-email', password: '' } });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('email');
    });

    it('stops a deactivated account at once, even with a valid token', async () => {
      const u = await t.user({ role: 'SUPER_ADMIN' });
      expect((await t.call('GET', '/auth/me', { token: u.token })).status).toBe(200);
      await t.db.user.update({ where: { id: u.id }, data: { isActive: false } });
      expect((await t.call('GET', '/auth/me', { token: u.token })).status).toBe(401);
      expect((await t.call('POST', '/auth/login', { body: { email: u.email, password: TEST_PASSWORD } })).status).toBe(401);
    });

  });

  describe('POST /auth/bootstrap', () => {
    const body = { email: 'first@example.test', password: 'a-long-enough-password' };
    // Earlier tests created super admins; bootstrap only works on a platform with none.
    beforeAll(async () => {
      await t.db.user.deleteMany({ where: { role: 'SUPER_ADMIN' } });
    });

    it('needs the bootstrap token', async () => {
      expect((await t.call('POST', '/auth/bootstrap', { body })).status).toBe(401);
      expect((await t.call('POST', '/auth/bootstrap', { body, headers: { 'x-bootstrap-token': 'wrong' } })).status).toBe(401);
    });

    it('creates the first super admin once, and can then sign in as them', async () => {
      const ok = await t.call('POST', '/auth/bootstrap', { body, headers: { 'x-bootstrap-token': BOOTSTRAP_TOKEN } });
      expect(ok.status).toBe(201);
      const again = await t.call('POST', '/auth/bootstrap', { body: { ...body, email: 'second@example.test' }, headers: { 'x-bootstrap-token': BOOTSTRAP_TOKEN } });
      expect(again.status).toBe(409);
      const login = await t.call('POST', '/auth/login', { body });
      expect(login.status).toBe(200);
      expect(login.body.user.role).toBe('SUPER_ADMIN');
      expect(await t.db.auditLog.count({ where: { action: 'bootstrap.super-admin' } })).toBe(1);
    });

    it('rejects a weak password', async () => {
      const res = await t.call('POST', '/auth/bootstrap', { body: { ...body, password: 'short' }, headers: { 'x-bootstrap-token': BOOTSTRAP_TOKEN } });
      expect(res.status).toBe(400);
    });
  });

  // Last: it uses up the sign-in limit for this client address.
  describe('rate limiting', () => {
    it('rate-limits repeated sign-in attempts', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 14; i++) {
        statuses.push((await t.call('POST', '/auth/login', { headers: { 'x-forwarded-for': '203.0.113.9' }, body: { email: 'x@example.test', password: 'nope' } })).status);
      }
      expect(statuses).toContain(429);
    });
  });

  describe('POST /auth/logout', () => {
    const login = async (u: { email: string }) => (await t.call('POST', '/auth/login', { body: { email: u.email, password: TEST_PASSWORD } })).body.accessToken as string;

    it('revokes the presented token at once, and only that one', async () => {
      const u = await t.user({ role: 'SUPER_ADMIN' });
      const phone = await login(u);
      const laptop = await login(u);
      expect((await t.call('GET', '/auth/me', { token: phone })).status).toBe(200);
      const out = await t.call('POST', '/auth/logout', { token: phone });
      expect(out.status).toBe(200);
      expect(out.body).toEqual({ revoked: true });
      expect((await t.call('GET', '/auth/me', { token: phone })).status).toBe(401); // signed out
      expect((await t.call('GET', '/auth/me', { token: laptop })).status).toBe(200); // the other session lives on
      expect((await t.call('POST', '/auth/logout', { token: phone })).status).toBe(401); // already signed out
      // And the user can sign in again.
      expect((await t.call('GET', '/auth/me', { token: await login(u) })).status).toBe(200);
    });

    it('needs a valid token, remembers the revocation only until the token expires, and is audited', async () => {
      expect((await t.call('POST', '/auth/logout')).status).toBe(401);
      expect((await t.call('POST', '/auth/logout', { token: 'not.a.jwt' })).status).toBe(401);
      const u = await t.user({ role: 'SUPER_ADMIN' });
      const token = await login(u);
      const jti = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).jti;
      await t.call('POST', '/auth/logout', { token });
      const row = await t.db.revokedToken.findUniqueOrThrow({ where: { jti } });
      expect(row.userId).toBe(u.id);
      expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(await t.db.auditLog.count({ where: { actor: u.id, action: 'auth.logout' } })).toBe(1);
      // Rows for tokens that have expired anyway are forgotten the next time anyone signs out.
      await t.db.revokedToken.create({ data: { jti: 'long-expired', userId: u.id, expiresAt: new Date(Date.now() - 60_000) } });
      await t.call('POST', '/auth/logout', { token: await login(u) });
      expect(await t.db.revokedToken.count({ where: { jti: 'long-expired' } })).toBe(0);
    });

    it('does not let one user sign out another', async () => {
      const a = await t.user({ role: 'SUPER_ADMIN' });
      const b = await t.user({ role: 'SUPER_ADMIN' });
      const tokenA = await login(a);
      const tokenB = await login(b);
      await t.call('POST', '/auth/logout', { token: tokenA });
      expect((await t.call('GET', '/auth/me', { token: tokenB })).status).toBe(200);
    });
  });
});
