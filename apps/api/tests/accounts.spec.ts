import { execFile } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/engines/auth.engine';
import { SseEventService } from '../src/events/sse.service';
import { type Api, ENDED, login, OPEN, startApp, waitFor } from './support';

describe('Accounts, sessions and administration', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hq: string;
  let partner1: string;

  const post = (token: string | undefined, url: string, body: unknown = {}) => api(url, { method: 'POST', token, body });
  const patch = (token: string | undefined, url: string, body: unknown) => api(url, { method: 'PATCH', token, body });
  const signIn = (email: string, password: string) => post(undefined, '/v1/auth/login', { email, password });
  const me = async (token: string) => (await api('/v1/auth/me', { token })).status;
  const idOf = async (email: string) => (await ctx.admin.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0].id;

  /** Until a request waits for a lock that the test holds. */
  const waitsForLock = (query: string) =>
    waitFor(async () => {
      const res = await ctx.admin.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
        [`%${query}%`],
      );
      return res.rows.length > 0;
    });

  /** An account that has replaced its temporary password. */
  async function account(body: { email: string; role: string; partnerId?: number; storeId?: number }) {
    const made = await post(hq, '/v1/admin/users', { displayName: 'Test Account', ...body });
    expect(made.status).toBe(201);
    const password = 'violet harbour 42';
    const { token } = (await signIn(body.email, made.data.temporaryPassword)).data;
    const changed = await post(token, '/v1/auth/password', { currentPassword: made.data.temporaryPassword, newPassword: password });
    expect(changed.status).toBe(204);
    return { id: made.data.user.id as number, token: token as string, password };
  }

  beforeAll(async () => {
    ctx = await startApp('accounts');
    ({ api } = ctx);
    hq = await login(api, 'hq');
    partner1 = await login(api, 'partner1');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('takes a new partner from nothing to its first sale without SQL', async () => {
    const partner = await post(hq, '/v1/admin/partners', {
      code: 'ptn-dad',
      name: 'Da Nang Tea',
      region: 'Central',
      royaltyRate: 0.055,
      marketingRate: 0.02,
      minRoyaltyFloorVnd: 3_000_000,
    });
    expect(partner.status).toBe(201);
    expect(partner.data.partner.code).toBe('PTN-DAD');
    const store = await post(hq, '/v1/admin/stores', {
      partnerId: partner.data.partner.id,
      code: 'STR-DAD-01',
      name: 'Dragon Bridge',
      city: 'Da Nang',
      managerName: 'Lan',
    });
    expect(store.status).toBe(201);
    const storeId = store.data.store.id;

    const made = await post(hq, '/v1/admin/users', { email: 'Dad01@Example.com', displayName: 'Lan', role: 'STORE', storeId });
    expect(made.status).toBe(201);
    expect(made.data.user).toMatchObject({ email: 'dad01@example.com', partner_id: partner.data.partner.id, store_id: storeId });
    const { temporaryPassword } = made.data;

    // The temporary password opens nothing but the change of itself.
    const first = await signIn('dad01@example.com', temporaryPassword);
    expect(first.data.user.mustChangePassword).toBe(true);
    const { token } = first.data;
    for (const url of ['/v1/stores', '/v1/royalties', '/v1/events', '/v1/events/stream']) {
      expect((await api(url, { token })).status, url).toBe(403);
    }
    expect(await me(token)).toBe(200);
    const change = (currentPassword: string, newPassword: string) =>
      post(token, '/v1/auth/password', { currentPassword, newPassword });
    expect((await change('wrong', 'violet harbour 42')).status).toBe(403);
    expect((await change(temporaryPassword, 'short')).status).toBe(400);
    expect((await change(temporaryPassword, temporaryPassword)).status).toBe(400);
    expect((await change(temporaryPassword, 'violet harbour 42')).status).toBe(204);

    const stores = await api('/v1/stores', { token });
    expect(stores.data.stores.map((s: any) => s.code)).toEqual(['STR-DAD-01']);
    const sale = await post(token, '/v1/pos-sales', { storeId, periodYm: OPEN, menuItemId: 1, qtySold: 2 });
    expect(sale.status).toBe(201);
    expect((await signIn('dad01@example.com', temporaryPassword)).status).toBe(401);

    // New rates count for what is not settled yet.
    const rates = await patch(hq, `/v1/admin/partners/${partner.data.partner.id}`, { royaltyRate: 0 });
    expect(rates.data.partner).toMatchObject({ name: 'Da Nang Tea', region: 'Central' });
    expect(Number(rates.data.partner.royalty_rate)).toBe(0);
    expect(Number(rates.data.partner.marketing_rate)).toBe(0.02);
    expect((await patch(hq, `/v1/admin/stores/${storeId}`, { city: 'Hoi An' })).data.store).toMatchObject({
      city: 'Hoi An',
      name: 'Dragon Bridge',
    });
  });

  it('is closed to everyone but HQ', async () => {
    const calls: Array<[string, string, unknown?]> = [
      ['GET', '/v1/admin'],
      ['POST', '/v1/admin/partners', {}],
      ['PATCH', '/v1/admin/partners/1', { royaltyRate: 0 }],
      ['POST', '/v1/admin/stores', {}],
      ['PATCH', '/v1/admin/stores/1', { name: 'Mine' }],
      ['POST', '/v1/admin/users', { email: 'x@example.com', displayName: 'xx', role: 'HQ' }],
      ['PATCH', '/v1/admin/users/2', { role: 'HQ' }],
      ['POST', '/v1/admin/users/1/reset-password'],
    ];
    const store1 = await login(api, 'store1');
    for (const [method, url, body] of calls) {
      for (const token of [partner1, store1]) expect((await api(url, { method, token, body })).status, url).toBe(403);
      expect((await api(url, { method, body })).status, url).toBe(401);
    }
    const all = await api('/v1/admin', { token: hq });
    expect(all.data.users.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(all.data)).not.toMatch(/pbkdf2|password_hash/);
  });

  it('answers wrong input and clashes with 4xx', async () => {
    const user = { email: 'new@example.com', displayName: 'New', role: 'PARTNER', partnerId: 1 };
    const store = { partnerId: 1, code: 'STR-X', name: 'Name', city: 'City', managerName: 'Man' };
    const own = await idOf('hq@chaincore.dev');
    const cases: Array<[number, Promise<{ status: number }>]> = [
      [409, post(hq, '/v1/admin/users', { ...user, email: 'SAIGON@chaincore.dev' })],
      [404, post(hq, '/v1/admin/users', { ...user, partnerId: 999 })],
      [400, post(hq, '/v1/admin/users', { ...user, partnerId: undefined })],
      [400, post(hq, '/v1/admin/users', { ...user, storeId: 1 })],
      [400, post(hq, '/v1/admin/users', { ...user, role: 'HQ' })],
      [400, post(hq, '/v1/admin/users', { ...user, role: 'STORE', partnerId: 2, storeId: 1 })],
      [404, post(hq, '/v1/admin/users', { ...user, role: 'STORE', partnerId: undefined, storeId: 999 })],
      [400, post(hq, '/v1/admin/users', { ...user, role: 'ROOT' })],
      [400, post(hq, '/v1/admin/users', { ...user, password: 'x' })],
      [409, post(hq, '/v1/admin/stores', { ...store, code: 'str-sgn-01' })],
      [404, post(hq, '/v1/admin/stores', { ...store, partnerId: 999 })],
      [400, patch(hq, '/v1/admin/stores/1', { partnerId: 2 })],
      [404, patch(hq, '/v1/admin/stores/999', { name: 'Name' })],
      [400, patch(hq, '/v1/admin/partners/1', { royaltyRate: 6 })],
      [400, patch(hq, '/v1/admin/partners/1', { name: null })],
      [404, patch(hq, '/v1/admin/partners/999', { name: 'Name' })],
      [400, patch(hq, '/v1/admin/users/2', { disabled: 'yes' })],
      [404, patch(hq, '/v1/admin/users/999', { disabled: true })],
      [404, post(hq, '/v1/admin/users/999/reset-password')],
      [409, patch(hq, `/v1/admin/users/${own}`, { disabled: true })],
      [409, patch(hq, `/v1/admin/users/${own}`, { role: 'PARTNER', partnerId: 1 })],
      [409, post(hq, `/v1/admin/users/${own}/reset-password`)],
    ];
    for (const [i, [status, call]] of cases.entries()) expect((await call).status, `case ${i}`).toBe(status);
    expect(await me(hq)).toBe(200);
  });

  it('ends sessions with a sign-out, a new password, a reset, a change of role and a disabled or deleted account', async () => {
    const email = 'moving@example.com';
    const { id, token, password } = await account({ email, role: 'PARTNER', partnerId: 1 });
    const open = async (pw = password) => (await signIn(email, pw)).data.token as string;

    const second = await open();
    expect((await post(second, '/v1/auth/logout')).status).toBe(204);
    expect([await me(second), await me(token)]).toEqual([401, 200]);

    const third = await open();
    const newer = 'copper lantern 77';
    expect((await post(third, '/v1/auth/password', { currentPassword: password, newPassword: newer })).status).toBe(204);
    expect([await me(third), await me(token)]).toEqual([200, 401]);

    // A new name keeps the session, a new scope does not.
    expect((await patch(hq, `/v1/admin/users/${id}`, { displayName: 'Renamed' })).status).toBe(200);
    expect((await api('/v1/auth/me', { token: third })).data.user.displayName).toBe('Renamed');
    expect((await patch(hq, `/v1/admin/users/${id}`, { role: 'STORE', storeId: 3 })).data.user.partner_id).toBe(2);
    expect(await me(third)).toBe(401);
    const fourth = await open(newer);
    expect((await api('/v1/stores', { token: fourth })).data.stores.map((s: any) => s.id)).toEqual([3]);

    expect((await patch(hq, `/v1/admin/users/${id}`, { disabled: true })).status).toBe(200);
    expect(await me(fourth)).toBe(401);
    expect((await signIn(email, newer)).status).toBe(401);
    expect((await patch(hq, `/v1/admin/users/${id}`, { disabled: false })).data.user.disabled_at).toBeNull();
    expect(await me(fourth)).toBe(401);
    const fifth = await open(newer);

    const reset = await post(hq, `/v1/admin/users/${id}/reset-password`);
    expect(await me(fifth)).toBe(401);
    expect((await signIn(email, newer)).status).toBe(401);
    const sixth = await open(reset.data.temporaryPassword);
    expect(await me(sixth)).toBe(200);

    await ctx.admin.query(`DELETE FROM users WHERE id = $1`, [id]);
    expect(await me(sixth)).toBe(401);
  });

  it('closes the live stream of an ended session and leaves the others open', async () => {
    const { id, token } = await account({ email: 'watching@example.com', role: 'STORE', storeId: 1 });
    const stop = new AbortController();
    const watch = async (t: string) => {
      const res = await fetch(`${ctx.baseUrl}/v1/events/stream`, { headers: { Authorization: `Bearer ${t}` }, signal: stop.signal });
      expect(res.status).toBe(200);
      const state = { open: true };
      void (async () => {
        for await (const _ of res.body as any);
      })()
        .catch(() => {})
        .finally(() => (state.open = false));
      return state;
    };
    try {
      const [watched, other] = await Promise.all([watch(token), watch(partner1)]);
      await patch(hq, `/v1/admin/users/${id}`, { disabled: true });
      await waitFor(async () => !watched.open);
      expect(other.open).toBe(true);
    } finally {
      stop.abort();
    }
  });

  it('survives a client that stopped reading when its session ends', async () => {
    const { token } = await account({ email: 'stalled@example.com', role: 'STORE', storeId: 1 });
    const sse: any = ctx.app.get(SseEventService);
    const before = new Set(sse.clients.keys());
    const socket = net.connect(Number(new URL(ctx.baseUrl).port), '127.0.0.1');
    socket.on('error', () => {});
    socket.pause();
    socket.write(`GET /v1/events/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`);
    const [id, client] = await waitFor<any>(async () => [...sse.clients].find(([key]: any) => !before.has(key)));
    const filler = { text: 'x'.repeat(64_000) };
    for (let i = 0; i < 500; i++) sse.publishToTenant('filler', 1, 1, filler);
    expect(client.res.writableNeedDrain).toBe(true);

    expect((await post(token, '/v1/auth/logout')).status).toBe(204);
    await sse.dropEndedSessions();
    expect(sse.clients.has(id)).toBe(false);
    sse.publishToTenant('after the end', 1, 1, {});
    await waitFor(async () => client.res.destroyed);
    expect((await api('/health')).status).toBe(200);
    socket.destroy();
  });

  it('refuses what a just disabled HQ account had already sent', async () => {
    const { id, token } = await account({ email: 'leaving-hq@example.com', role: 'HQ' });
    const own = await idOf('hq@chaincore.dev');
    const c = await ctx.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(76998)');
      const sent = [
        post(token, `/v1/admin/users/${own}/reset-password`),
        post(token, '/v1/admin/users', { email: 'backdoor@example.com', displayName: 'xx', role: 'HQ' }),
      ];
      await waitsForLock('pg_advisory_xact_lock');
      await c.query(`UPDATE users SET disabled_at = NOW() WHERE id = $1`, [id]);
      await c.query('COMMIT');
      expect((await Promise.all(sent)).map((a) => a.status)).toEqual([401, 401]);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    expect(await me(hq)).toBe(200);
  });

  it('opens no session with a password that is being replaced at that moment', async () => {
    const id = await idOf('hanoi@chaincore.dev');
    const { password_hash: old } = (await ctx.admin.query(`SELECT password_hash FROM users WHERE id = $1`, [id])).rows[0];
    // An expired session of the account must not make the two wait for each other.
    await ctx.admin.query(`INSERT INTO sessions (user_id, expires_at) VALUES ($1, NOW() - interval '1 day')`, [id]);
    const c = await ctx.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE users SET password_hash = 'other' WHERE id = $1`, [id]);
      const opening = ctx.db.appPool.query(`SELECT auth_open_session($1, $2, 60) AS sid`, [id, old]);
      await waitsForLock('auth_open_session');
      await c.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
      await c.query('COMMIT');
      expect((await opening).rows[0].sid).toBeNull();
    } finally {
      await c.query('ROLLBACK');
      c.release();
      await ctx.admin.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [old, id]);
    }
  });

  it('always leaves an HQ account, even when two disable each other at once', async () => {
    const own = await idOf('hq@chaincore.dev');
    const { id, token } = await account({ email: 'second-hq@example.com', role: 'HQ' });
    const answers = await Promise.all([
      patch(hq, `/v1/admin/users/${id}`, { disabled: true }),
      patch(token, `/v1/admin/users/${own}`, { disabled: true }),
    ]);
    expect(answers.map((a) => a.status).filter((s) => s === 200)).toHaveLength(1);
    const left = await ctx.admin.query(`SELECT id FROM users WHERE role = 'HQ' AND disabled_at IS NULL`);
    expect(left.rows).toHaveLength(1);
    await ctx.admin.query(`UPDATE users SET disabled_at = NULL WHERE role = 'HQ'`);
    hq = await login(api, 'hq');
  });

  it('asks for a scope before an account without one is enabled', async () => {
    const email = 'unscoped@example.com';
    await ctx.admin.query(
      `INSERT INTO users (email, display_name, password_hash, role, disabled_at) VALUES ($1, 'Old', $2, 'PARTNER', NOW())`,
      [email, await hashPassword('x')],
    );
    const id = await idOf(email);
    expect((await patch(hq, `/v1/admin/users/${id}`, { disabled: false })).status).toBe(409);
    expect((await patch(hq, `/v1/admin/users/${id}`, { role: 'PARTNER', partnerId: 1, disabled: false })).status).toBe(200);
  });

  it('creates the first HQ account from the command line and lets a locked out one back in', async () => {
    const root = path.join(__dirname, '..');
    const run = async (email: string) => {
      const { stdout } = await promisify(execFile)('node_modules/.bin/vite-node', ['src/create-admin.ts', email], {
        cwd: root,
        env: { ...process.env, ADMIN_DATABASE_URL: ctx.adminUrl },
      });
      return stdout.trim().split(' ').at(-1)!;
    };
    const email = 'owner@example.com';
    const first = await run(email);
    const opened = await signIn(email, first);
    expect(opened.data.user).toMatchObject({ role: 'HQ', mustChangePassword: true });

    await ctx.admin.query(`UPDATE users SET disabled_at = NOW() WHERE email = $1`, [email]);
    const second = await run(email.toUpperCase());
    expect(await me(opened.data.token)).toBe(401);
    expect((await signIn(email, first)).status).toBe(401);
    expect((await signIn(email, second)).status).toBe(200);
    await expect(run('sgn01@chaincore.dev')).rejects.toThrow(/belongs to a partner or a store/);
  });

  it('keeps settled months as they are when the rates change', async () => {
    const settled = await post(hq, `/v1/stores/3/royalties/settle?period=${ENDED}`);
    expect(settled.status).toBe(201);
    const fee = settled.data.invoice.royalty_fee_vnd;
    expect((await patch(hq, '/v1/admin/partners/2', { royaltyRate: 0.2 })).status).toBe(200);
    const list = await api('/v1/royalties', { token: hq });
    expect(list.data.invoices.find((i: any) => i.id === settled.data.invoice.id).royalty_fee_vnd).toBe(fee);
  });
});
