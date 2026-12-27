import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RlsDbService } from '../src/db/rls.service';
import { signJwt } from '../src/engines/auth.engine';
import { type Api, ENDED, login, OPEN, startApp } from './support';

describe('Billing, stock and sign-in rules against real PostgreSQL', () => {
  let app: INestApplication;
  let db: RlsDbService;
  let api: Api;
  let hq: string;
  let partner1: string;
  let store1: string;

  const analysis = async (storeId: number, period: string) =>
    (await api(`/v1/stores/${storeId}/bom-variance?period=${period}`, { token: hq })).data;
  const sell = (body: Record<string, unknown>, token = hq) => api('/v1/pos-sales', { method: 'POST', token, body });

  beforeAll(async () => {
    ({ app, db, api } = await startApp('rules'));
    hq = await login(api, 'hq');
    partner1 = await login(api, 'partner1');
    store1 = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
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
    const legacy = await db.adminPool.connect();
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
    expect(voided.data.eventTransport).toBe('redpanda');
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
    const holder = await db.adminPool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(77002)');
      const waiting = sell({ storeId: 2, menuItemId: 1, qtySold: 1 });
      let killed = 0;
      for (let i = 0; i < 50 && killed === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const res = await db.adminPool.query(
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
    await db.adminPool.query(`DELETE FROM inventory_audits WHERE store_id = 2 AND period_ym = $1 AND ingredient_id = 1`, [OPEN]);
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
    await db.adminPool.query(`UPDATE users SET password_hash = $1 WHERE email = 'han01@chaincore.dev'`, [old]);
    await login(api, 'store3');
    const stored = await db.adminPool.query(`SELECT password_hash FROM users WHERE email = 'han01@chaincore.dev'`);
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

  it('starts empty without demo mode, and repairs a database whose rows name the wrong partner', async () => {
    const name = `cc_rules_${Date.now()}`;
    await db.adminPool.query(`CREATE DATABASE ${name}`);
    const urls = [process.env.ADMIN_DATABASE_URL!, process.env.APP_DATABASE_URL!];
    const swap = (url: string) => Object.assign(new URL(url), { pathname: `/${name}` }).toString();
    const start = async (seed: 'true' | 'false') => {
      process.env.AUTO_SEED = seed;
      const service = new RlsDbService();
      await service.onModuleInit();
      return service;
    };
    const admin = new Pool({ connectionString: swap(urls[0]) });
    try {
      [process.env.ADMIN_DATABASE_URL, process.env.APP_DATABASE_URL] = urls.map(swap);
      await (await start('false')).onApplicationShutdown();
      expect((await admin.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n).toBe(0);
      // Several instances of a release may start together.
      const together = await Promise.all([start('true'), start('true'), start('true')]);
      expect((await admin.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n).toBe(5);
      await Promise.all(together.map((s) => s.onApplicationShutdown()));

      // Back to the schema of the earlier release, with what it let through.
      for (const t of ['pos_sales', 'inventory_audits', 'royalty_invoices', 'supply_orders']) {
        await admin.query(`ALTER TABLE ${t} DROP CONSTRAINT ${t}_store_partner_fkey, DROP CONSTRAINT ${t}_period_check`);
      }
      await admin.query(`ALTER TABLE stores DROP CONSTRAINT stores_id_partner_key`);
      await admin.query(`COMMENT ON TABLE stores IS NULL`);
      await admin.query(
        `UPDATE inventory_audits SET opening_qty = 0, closing_qty = 0 WHERE store_id = 1 AND ingredient_id = 1 AND period_ym = $1`,
        [OPEN],
      );
      const sale = await admin.query(
        `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd)
         VALUES (1, 3, 'abc', 1, 1, 62000) RETURNING id`,
      );
      await admin.query(
        `INSERT INTO royalty_invoices (invoice_code, partner_id, store_id, period_ym, settled_by, gross_sales_vnd, approved_promo_vnd,
           net_sales_vnd, royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd, brand_compliant, max_shrinkage_pct)
         VALUES ('ROY-ODD', 1, 1, 'abc', 'x', 0, 0, 0, 5000000, 0, 0, 5000000, true, 0)`,
      );
      await admin.query(`UPDATE supply_orders SET period_ym = 'abc'`);
      await admin.query(`DELETE FROM users WHERE email = 'hq@chaincore.dev'`);

      const upgraded = await start('true');
      try {
        const partner = await admin.query(`SELECT partner_id FROM pos_sales WHERE id = $1`, [sale.rows[0].id]);
        expect(partner.rows[0].partner_id).toBe(2);
        expect((await admin.query(`SELECT period_ym FROM supply_orders`)).rows[0].period_ym).toBe(OPEN);
        const counts = await admin.query(
          `SELECT COUNT(*) FILTER (WHERE closing_qty IS NULL)::int AS uncounted, COUNT(*)::int AS rows FROM inventory_audits`,
        );
        expect(counts.rows[0].uncounted).toBe(1);
        // HQ can still get rid of an invoice for a month that does not exist.
        await upgraded.withTenant({ role: 'HQ', partnerId: null, storeId: null }, (c) =>
          c.query(`UPDATE royalty_invoices SET status = 'VOIDED' WHERE invoice_code = 'ROY-ODD'`),
        );
        // A deleted demo account does not come back.
        expect((await admin.query(`SELECT 1 FROM users WHERE email = 'hq@chaincore.dev'`)).rows).toHaveLength(0);
      } finally {
        await upgraded.onApplicationShutdown();
      }
    } finally {
      [process.env.ADMIN_DATABASE_URL, process.env.APP_DATABASE_URL] = urls;
      await admin.end();
      await db.adminPool.query(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  });
});
