import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signJwt } from '../src/engines/auth.engine';
import { type Api, ENDED, login, OPEN, startApp } from './support';

describe('Billing, stock and sign-in rules against real PostgreSQL', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hq: string;
  let partner1: string;
  let store1: string;

  const analysis = async (storeId: number, period: string) =>
    (await api(`/v1/stores/${storeId}/bom-variance?period=${period}`, { token: hq })).data;
  const sell = (body: Record<string, unknown>, token = hq) => api('/v1/pos-sales', { method: 'POST', token, body });

  beforeAll(async () => {
    ctx = await startApp('rules');
    ({ api } = ctx);
    hq = await login(api, 'hq');
    partner1 = await login(api, 'partner1');
    store1 = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('keeps delivered goods when a count is submitted afterwards', async () => {
    const pearls = async () => (await analysis(1, OPEN)).audits.find((a: any) => a.ingredientId === 3);
    expect((await pearls()).receivedQty).toBe(70_000);
    expect((await api('/v1/supply-orders/1/deliver', { method: 'POST', token: store1 })).status).toBe(200);

    const count = { ingredientId: 3, openingQty: 25_000, closingQty: 17_000 };
    const put = (body: unknown) => api('/v1/stores/1/inventory-audits', { method: 'PUT', token: store1, body });
    expect((await put(count)).status).toBe(200);
    expect(await pearls()).toMatchObject({ receivedQty: 75_000, closingQty: 17_000 });
    // An older client that still sends the received quantity is told so.
    const old = await put({ ...count, receivedQty: 70_000 });
    expect(old.status).toBe(400);
    expect(old.data.message).toContain('receivedQty');
  });

  it('settles only months that have ended, and closes them for sales and counts until HQ voids the invoice', async () => {
    const settle = (query: string) => api(`/v1/stores/2/royalties/settle${query}`, { method: 'POST', token: partner1 });
    for (const query of ['', `?period=${OPEN}`, '?period=2099-01', '?period=abc', '?period=']) {
      expect((await settle(query)).status, query).toBe(400);
    }
    const settled = await settle(`?period=${ENDED}`);
    expect(settled.status).toBe(201);

    const sale = { storeId: 2, periodYm: ENDED, menuItemId: 1, qtySold: 500 };
    const late = await sell(sale, partner1);
    expect(late.status).toBe(409);
    expect(late.data.message).toContain(settled.data.invoice.invoice_code);
    const count = await api('/v1/stores/2/inventory-audits', {
      method: 'PUT',
      token: partner1,
      body: { periodYm: ENDED, ingredientId: 1, openingQty: 1, closingQty: 1 },
    });
    expect(count.status).toBe(409);
    expect((await sell({ ...sale, periodYm: OPEN }, partner1)).status).toBe(201);
    expect((await sell({ ...sale, storeId: 3 })).status).toBe(201);

    const voided = await api(`/v1/royalties/${settled.data.invoice.id}/void`, { method: 'POST', token: hq });
    expect(voided.status).toBe(200);
    expect((await sell(sale, partner1)).status).toBe(201);
    const again = await settle(`?period=${ENDED}`);
    expect(Number(again.data.invoice.gross_sales_vnd)).toBe(Number(settled.data.invoice.gross_sales_vnd) + 500 * 62_000);
  });

  it('lets HQ reopen a running month that an earlier release settled, even when it was paid', async () => {
    const legacy = await ctx.admin.connect();
    let id: number;
    try {
      await legacy.query(`SELECT set_config('app.tenant_role', 'HQ', false)`);
      const res = await legacy.query(
        `INSERT INTO royalty_invoices (invoice_code, partner_id, store_id, period_ym, status, settled_by, gross_sales_vnd, approved_promo_vnd,
           net_sales_vnd, royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd, brand_compliant, max_shrinkage_pct)
         VALUES ('ROY-EARLY', 2, 3, $1, 'PAID', 'x', 0, 0, 0, 0, 0, 0, 0, true, 0) RETURNING id`,
        [OPEN],
      );
      id = res.rows[0].id;
    } finally {
      legacy.release(true);
    }
    const order = await api('/v1/supply-orders', {
      method: 'POST',
      token: hq,
      body: { storeId: 3, items: [{ ingredientId: 1, qtyOrdered: 300 }] },
    });
    const step = (name: string) => api(`/v1/supply-orders/${order.data.order.id}/${name}`, { method: 'POST', token: hq });
    expect((await step('dispatch')).status).toBe(200);
    expect((await step('deliver')).status).toBe(409);
    expect((await sell({ storeId: 3, menuItemId: 1, qtySold: 1 })).status).toBe(409);

    const listed = (await api('/v1/royalties', { token: hq })).data.invoices.find((i: any) => i.id === id);
    expect(listed.settled_early).toBe(true);
    const voided = await api(`/v1/royalties/${id}/void`, { method: 'POST', token: hq });
    expect(voided.status).toBe(200);
    expect((await sell({ storeId: 3, menuItemId: 1, qtySold: 1 })).status).toBe(201);
    expect((await step('deliver')).status).toBe(200);

    // A paid invoice of a month that was over stays final.
    const real = await api(`/v1/stores/3/royalties/settle?period=${ENDED}`, { method: 'POST', token: hq });
    expect((await api(`/v1/royalties/${real.data.invoice.id}/pay`, { method: 'POST', token: hq })).status).toBe(200);
    expect((await api(`/v1/royalties/${real.data.invoice.id}/void`, { method: 'POST', token: hq })).status).toBe(409);
  });

  it('leaves a counted month alone when its goods arrive later, although it is not settled yet', async () => {
    const created = await api('/v1/supply-orders', {
      method: 'POST',
      token: hq,
      body: { storeId: 1, periodYm: ENDED, items: [{ ingredientId: 1, qtyOrdered: 5000 }] },
    });
    const id = created.data.order.id;
    const before = (await analysis(1, ENDED)).explosion;
    await api(`/v1/supply-orders/${id}/dispatch`, { method: 'POST', token: hq });
    expect((await api(`/v1/supply-orders/${id}/deliver`, { method: 'POST', token: store1 })).status).toBe(200);
    expect((await analysis(1, ENDED)).explosion).toEqual(before);
  });

  it('survives losing a database connection in the middle of a request', async () => {
    const holder = await ctx.admin.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(77002)');
      const waiting = sell({ storeId: 2, menuItemId: 1, qtySold: 1 });
      let killed = 0;
      for (let i = 0; i < 50 && killed === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const res = await ctx.admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE usename = 'chaincore_app' AND datname = current_database() AND wait_event = 'advisory'`,
        );
        killed = res.rowCount ?? 0;
      }
      expect(killed).toBe(1);
      expect((await waiting).status).toBe(500);
    } finally {
      holder.release(true);
    }
    expect((await sell({ storeId: 2, menuItemId: 1, qtySold: 1 })).status).toBe(201);
  });

  it('books goods that arrive after the settlement into the month of arrival, still uncounted', async () => {
    const created = await api('/v1/supply-orders', {
      method: 'POST',
      token: partner1,
      body: { storeId: 2, periodYm: ENDED, items: [{ ingredientId: 1, qtyOrdered: 700 }] },
    });
    expect(created.status).toBe(201);
    const id = created.data.order.id;
    await ctx.admin.query(`DELETE FROM inventory_audits WHERE store_id = 2 AND period_ym = $1 AND ingredient_id = 1`, [OPEN]);
    await api(`/v1/supply-orders/${id}/dispatch`, { method: 'POST', token: hq });
    const delivered = await api(`/v1/supply-orders/${id}/deliver`, { method: 'POST', token: partner1 });
    expect(delivered.status).toBe(200);
    expect(delivered.data.order.period_ym).toBe(OPEN);

    const now = await analysis(2, OPEN);
    expect(now.audits.find((a: any) => a.ingredientId === 1)).toMatchObject({ receivedQty: 700, closingQty: null });
    expect(now.explosion.rows.find((r: any) => r.ingredientId === 1).status).toBe('MISSING_AUDIT');
    expect(now.explosion.brandCompliant).toBe(false);
    expect(now.royaltyPreview.complianceRebateVnd).toBe(0);
  });

  it('answers bad input with 4xx, never with 500', async () => {
    const sale = { storeId: 1, menuItemId: 1, qtySold: 1 };
    const cases: Array<[number, Promise<{ status: number }>]> = [
      [404, sell({ ...sale, storeId: 999 })],
      [404, sell({ ...sale, menuItemId: 999 })],
      [400, sell({ ...sale, qtySold: 1.5 })],
      [400, sell({ ...sale, qtySold: 'x' })],
      [400, sell({ ...sale, qtySold: 3e9 })],
      [400, sell({ ...sale, partnerId: 2 })],
      [400, sell({ ...sale, promoDiscountVnd: 0.5 })],
      [400, sell({ ...sale, periodYm: 'abc' })],
      [400, sell([] as any)],
      [404, api('/v1/stores/1/inventory-audits', { method: 'PUT', token: hq, body: { ingredientId: 999, openingQty: 1, closingQty: 1 } })],
      [400, api('/v1/supply-orders', { method: 'POST', token: hq, body: { storeId: 1, items: [null] } })],
      [400, api('/v1/supply-orders', { method: 'POST', token: hq, body: { storeId: 1, items: [{ ingredientId: 1, qtyOrdered: 1 }] } })],
      [400, api('/v1/stores/99999999999/bom-variance', { token: hq })],
      [400, api('/v1/stores/1/bom-variance/export.csv?period=%22%0d%0aX:1', { token: hq })],
      [400, api('/v1/catalog/bom', { method: 'PATCH', token: hq, body: { menuItemId: 1, ingredientId: 1, qtyPerUnit: 0 } })],
      [401, api('/v1/events/stream?token=a&token=b')],
      [400, api('/v1/auth/login', { method: 'POST', body: { email: 7, password: [] } })],
    ];
    for (const [i, [status, call]] of cases.entries()) expect((await call).status, `case ${i}`).toBe(status);
  });

  it('refuses tokens signed with the published secret, slows down guessing and upgrades old hashes', async () => {
    const forged = signJwt(
      { sub: 1, email: 'x', displayName: 'x', role: 'HQ', partnerId: null, storeId: null },
      'chaincore-v2-dev-jwt-secret-change-in-prod',
    );
    expect((await api('/v1/stores', { token: forged })).status).toBe(401);

    const old = `pbkdf2_sha256$10000$salt$${crypto.pbkdf2Sync('Store@2026', 'salt', 10_000, 32, 'sha256').toString('hex')}`;
    await ctx.admin.query(`UPDATE users SET password_hash = $1 WHERE email = 'han01@chaincore.dev'`, [old]);
    await login(api, 'store3');
    const stored = await ctx.admin.query(`SELECT password_hash FROM users WHERE email = 'han01@chaincore.dev'`);
    expect(stored.rows[0].password_hash).toMatch(/^pbkdf2_sha256\$600000\$/);
    await login(api, 'store3');

    const guess = (email: string) => api('/v1/auth/login', { method: 'POST', body: { email, password: 'wrong' } });
    const answers = await Promise.all(Array.from({ length: 8 }, () => guess('hq@chaincore.dev')));
    expect(answers.filter((a) => a.status === 401)).toHaveLength(5);
    const limited = answers.filter((a) => a.status === 429);
    expect(limited).toHaveLength(3);
    expect(Number(limited[0].headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await guess('nobody@chaincore.dev')).status).toBe(401);
  });
});
