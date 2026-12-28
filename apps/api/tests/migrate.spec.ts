import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemoData } from '../src/db/demo-data';
import { migrate, migrationFiles } from '../src/db/migrate';
import { RlsDbService, SYSTEM } from '../src/db/rls.service';
import { createDatabase, OPEN, silent } from './support';

describe('Migrations and the rights of the API role', () => {
  const cleanup: Array<() => Promise<unknown>> = [];

  async function database(group: string) {
    const db = await createDatabase(group);
    const admin = new Client({ connectionString: db.adminUrl });
    admin.on('error', () => {});
    await admin.connect();
    cleanup.push(() => admin.end().then(db.drop));
    return { ...db, admin };
  }

  async function connectApi(appUrl: string) {
    process.env.APP_DATABASE_URL = appUrl;
    const service = new RlsDbService();
    process.env.APP_DATABASE_URL = saved;
    cleanup.unshift(() => service.onApplicationShutdown());
    return service;
  }

  const saved = process.env.APP_DATABASE_URL;
  let db: Awaited<ReturnType<typeof database>>;
  let api: RlsDbService;

  beforeAll(async () => {
    db = await database('migrate');
    await migrate(db, silent);
  });

  afterAll(async () => {
    process.env.APP_DATABASE_URL = saved;
    for (const step of cleanup) await step();
  });

  it('creates no accounts by itself, and several runs at once do the work once', async () => {
    const count = async () => (await db.admin.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n;
    expect(await count()).toBe(0);
    await Promise.all([1, 2, 3].map(() => migrate({ ...db, seedDemo: true }, silent)));
    expect(await count()).toBe(5);
    const applied = await db.admin.query('SELECT name FROM schema_migrations ORDER BY name');
    expect(applied.rows.map((r) => r.name)).toEqual(migrationFiles());

    // A deleted demo account does not come back.
    await db.admin.query(`DELETE FROM users WHERE email = 'hq@chaincore.dev'`);
    await migrate({ ...db, seedDemo: true }, silent);
    expect(await count()).toBe(4);

    const warnings: string[] = [];
    await migrate(db, { log: () => {}, warn: (m) => warnings.push(m) });
    expect(warnings.join()).toContain('saigon@chaincore.dev');
  });

  it('gives the API role only what the API uses', async () => {
    api = await connectApi(db.appUrl);
    await api.onModuleInit();
    const run = (sql: string) =>
      api.withTenant(SYSTEM, (c) => c.query(sql)).then(
        (res) => res.rowCount,
        (err) => err.code,
      );
    const denied = [
      `SELECT password_hash FROM users`,
      `UPDATE users SET email = 'x'`,
      `DELETE FROM users`,
      `SELECT id FROM sessions`,
      `INSERT INTO sessions (user_id, expires_at) VALUES (1, NOW())`,
      `DELETE FROM partners`,
      `UPDATE bom_recipes SET effective_from = '2099-01'`,
      `UPDATE ingredients SET unit = 'kg'`,
      `DELETE FROM menu_items`,
      `UPDATE invoice_analyses SET analysis = '{}'`,
      `DELETE FROM stores`,
      `DELETE FROM royalty_invoices`,
      `UPDATE royalty_invoices SET total_due_vnd = 0`,
      `DELETE FROM pos_sales`,
      `UPDATE pos_sales SET qty_sold = 0`,
      `UPDATE stores SET partner_id = 1`,
      `UPDATE stream_events_log SET payload_json = '{}'`,
      `DELETE FROM schema_migrations`,
      `CREATE TABLE mine (id INT)`,
      `CREATE FUNCTION mine() RETURNS INT LANGUAGE sql AS 'SELECT 1'`,
      `ALTER TABLE pos_sales DISABLE ROW LEVEL SECURITY`,
      `TRUNCATE pos_sales`,
    ];
    for (const sql of denied) expect(await run(sql), sql).toBe('42501');
    expect(await run(`SELECT * FROM auth_find_user('SAIGON@chaincore.dev')`)).toBe(1);
    expect(await run(`SELECT * FROM auth_find_user('%')`)).toBe(0);
    const helpers = await db.admin.query(
      `SELECT proname, has_function_privilege('public', oid, 'EXECUTE') AS open FROM pg_proc WHERE proname LIKE 'auth\\_%'`,
    );
    expect(helpers.rows.length).toBeGreaterThanOrEqual(7);
    expect(helpers.rows.filter((f) => f.open)).toEqual([]);
  });

  it('lets only HQ see accounts and write partners, stores and accounts', async () => {
    const as = (role: 'HQ' | 'PARTNER' | 'STORE', sql: string) =>
      api.withTenant({ role, partnerId: role === 'HQ' ? null : 1, storeId: role === 'STORE' ? 1 : null }, (c) => c.query(sql)).then(
        (res) => res.rowCount,
        (err) => err.code,
      );
    for (const role of ['PARTNER', 'STORE'] as const) {
      expect(await as(role, `SELECT id FROM users`)).toBe(0);
      expect(await as(role, `UPDATE users SET role = 'HQ', partner_id = NULL, store_id = NULL`)).toBe(0);
      expect(await as(role, `DELETE FROM sessions`)).toBe(0);
      expect(await as(role, `UPDATE partners SET royalty_rate = 0`)).toBe(0);
      expect(await as(role, `UPDATE stores SET name = 'x'`)).toBe(0);
      expect(await as(role, `UPDATE ingredients SET unit_cost_vnd = 0`)).toBe(0);
      expect(await as(role, `UPDATE menu_item_prices SET retail_price_vnd = 0`)).toBe(0);
      expect(await as(role, `UPDATE bom_recipes SET qty_per_unit = 0`)).toBe(0);
      expect(await as(role, `INSERT INTO ingredients (code, name, unit, unit_cost_vnd) VALUES ('X', 'x', 'g', 1)`)).toBe('42501');
      expect(
        await as(role, `INSERT INTO bom_recipes (menu_item_id, ingredient_id, effective_from, qty_per_unit) VALUES (1, 4, '2099-01', 1)`),
      ).toBe('42501');
      expect(await as(role, `SELECT id FROM ingredients`)).toBe(4);
      expect(await as(role, `DELETE FROM menu_item_prices`)).toBe(0);
      expect(await as(role, `INSERT INTO stores (partner_id, code, name, city, manager_name) VALUES (1, 'X', 'x', 'x', 'x')`)).toBe('42501');
      expect(
        await as(role, `INSERT INTO users (email, display_name, password_hash, role) VALUES ('x@x', 'x', 'x', 'HQ')`),
      ).toBe('42501');
    }
    expect(await as('HQ', `UPDATE stores SET name = name`)).toBe(3);
    // A connection that was given no tenant sees nothing either.
    expect((await api.appPool.query(`SELECT id FROM users`)).rowCount).toBe(0);
  });

  it('shows the lines of a supply order only to those who see the order', async () => {
    const lines = (role: 'PARTNER' | 'STORE', partnerId: number, storeId: number | null) =>
      api.withTenant({ role, partnerId, storeId }, async (c) => (await c.query('SELECT 1 FROM supply_order_items')).rowCount);
    expect(await lines('STORE', 1, 1)).toBeGreaterThan(0);
    expect(await lines('STORE', 1, 2)).toBe(0);
    expect(await lines('PARTNER', 2, null)).toBe(0);
    const foreign = api.withTenant({ role: 'PARTNER', partnerId: 2, storeId: null }, (c) =>
      c.query(`INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd) VALUES (1, 2, 1, 1, 1)`),
    );
    await expect(foreign).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps the API from starting with the rights of the owner or without the migrations', async () => {
    const check = (service: RlsDbService) => (service as any).checkDatabase();
    await expect(check(await connectApi(db.adminUrl))).rejects.toThrow('must not use');
    await db.admin.query(`UPDATE schema_migrations SET name = 'x' WHERE name = $1`, [migrationFiles().at(-1)]);
    await expect(check(api)).rejects.toThrow(`missing: ${migrationFiles().at(-1)}`);
    await db.admin.query(`UPDATE schema_migrations SET name = $1 WHERE name = 'x'`, [migrationFiles().at(-1)]);
    await check(api);
  });

  it('keeps the API from changing what applied to ended months, even as HQ', async () => {
    const run = (sql: string) => api.withTenant(SYSTEM, (c) => c.query(sql)).then((r) => r.rowCount, (err) => err.code);
    const values = `VALUES (1, 4, '2000-02', 1)`;
    expect(await run(`UPDATE bom_recipes SET qty_per_unit = 1`)).toBe('CC001');
    expect(await run(`DELETE FROM bom_recipes`)).toBe('CC001');
    expect(await run(`INSERT INTO bom_recipes (menu_item_id, ingredient_id, effective_from, qty_per_unit) ${values}`)).toBe('CC001');
    expect(await run(`UPDATE menu_item_prices SET retail_price_vnd = 1`)).toBe('CC001');
    expect(await run(`DELETE FROM menu_item_prices`)).toBe('CC001');
  });

  it('refuses a migration that was changed after it had been applied', async () => {
    await db.admin.query(`UPDATE schema_migrations SET checksum = 'other' WHERE name = $1`, [migrationFiles()[0]]);
    await expect(migrate(db, silent)).rejects.toThrow('was changed after it had been applied');
  });

  it('takes over a database of an earlier release and repairs rows that name the wrong partner', async () => {
    const old = await database('upgrade');
    const { admin } = old;
    // What the first release created by itself, with what it let through.
    await admin.query(fs.readFileSync(path.join(__dirname, '../migrations', migrationFiles()[0]), 'utf8'));
    await admin.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO chaincore_app');
    await admin.query(`SELECT set_config('app.tenant_role', 'HQ', false)`);
    // Prices were a column of the menu items then.
    await admin.query(`CREATE TEMP TABLE menu_item_prices (menu_item_id INT, retail_price_vnd INT)`);
    await admin.query(`ALTER TABLE menu_items ALTER COLUMN retail_price_vnd SET DEFAULT 0`);
    await seedDemoData(admin);
    await admin.query(
      `UPDATE menu_items m SET retail_price_vnd = p.retail_price_vnd FROM menu_item_prices p WHERE p.menu_item_id = m.id`,
    );
    await admin.query(`DROP TABLE pg_temp.menu_item_prices`);
    await admin.query(`INSERT INTO menu_items (code, name, category, retail_price_vnd) VALUES ('MNU-FREE', 'Free', 'x', 0)`);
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
    // An early invoice that was paid and then voided: the only trace of the money is the time.
    await admin.query(
      `INSERT INTO royalty_invoices (invoice_code, partner_id, store_id, period_ym, settled_by, gross_sales_vnd, approved_promo_vnd,
         net_sales_vnd, royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd, brand_compliant, max_shrinkage_pct,
         status, paid_at, dispute_reason)
       VALUES ('ROY-LOST', 1, 1, $1, 'x', 0, 0, 0, 5000000, 0, 0, 5000000, true, 0, 'VOIDED', '2026-11-30T18:00:00Z', 'Too much')`,
      [OPEN],
    );
    // One that is simply paid, and one without anything to pay.
    await admin.query(
      `INSERT INTO royalty_invoices (invoice_code, partner_id, store_id, period_ym, settled_by, gross_sales_vnd, approved_promo_vnd,
         net_sales_vnd, royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd, brand_compliant, max_shrinkage_pct,
         status, paid_at)
       VALUES ('ROY-PAID', 1, 2, '2026-10', 'x', 0, 0, 0, 7000000, 0, 0, 7000000, true, 0, 'PAID', '2026-11-05T03:00:00Z'),
         ('ROY-ZERO', 1, 2, '2026-09', 'x', 0, 0, 0, 0, 0, 0, 0, true, 0, 'ISSUED', NULL)`,
    );
    // Besides the demo order, which is on its way, one that has arrived.
    await admin.query(
      `WITH o AS (INSERT INTO supply_orders (order_code, partner_id, store_id, period_ym, status, total_cost_vnd, created_by)
         VALUES ('SUP-DONE', 1, 1, 'abc', 'DELIVERED', 1, 'x') RETURNING id)
       INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd) SELECT id, 1, 100, 1, 100 FROM o`,
    );
    await admin.query(`UPDATE supply_orders SET period_ym = 'abc'`);
    // Accounts were written by hand: one of a store under the wrong partner, one of a partner without any.
    await admin.query(`UPDATE users SET partner_id = 1 WHERE email = 'han01@chaincore.dev'`);
    await admin.query(`UPDATE users SET partner_id = NULL WHERE email = 'saigon@chaincore.dev'`);
    const before = (await admin.query('SELECT COUNT(*)::int AS n FROM pos_sales')).rows[0].n;

    const warnings: string[] = [];
    await migrate(old, { log: () => {}, warn: (m) => warnings.push(m) });
    expect(warnings.join('\n')).toContain(`please review ids ${sale.rows[0].id}`);
    expect((await admin.query('SELECT COUNT(*)::int AS n FROM pos_sales')).rows[0].n).toBe(before);
    expect((await admin.query(`SELECT partner_id FROM pos_sales WHERE id = $1`, [sale.rows[0].id])).rows[0].partner_id).toBe(2);
    expect((await admin.query(`SELECT period_ym FROM supply_orders WHERE status = 'DISPATCHED'`)).rows[0].period_ym).toBe(OPEN);
    const uncounted = await admin.query(`SELECT COUNT(*)::int AS n FROM inventory_audits WHERE closing_qty IS NULL`);
    expect(uncounted.rows[0].n).toBe(1);
    expect(warnings.join('\n')).toContain('not sold until HQ gives them a price: MNU-FREE');
    expect(warnings.join('\n')).toContain('disabled until HQ gives them one: saigon@chaincore.dev');
    const repaired = await admin.query(`SELECT email, partner_id, disabled_at IS NOT NULL AS off FROM users ORDER BY id`);
    expect(repaired.rows.filter((u) => u.off).map((u) => u.email)).toEqual(['saigon@chaincore.dev']);
    expect(repaired.rows.find((u) => u.email === 'han01@chaincore.dev').partner_id).toBe(2);

    expect(warnings.join('\n')).toContain('Record what became of the money: ROY-LOST');
    const history = await admin.query(
      `SELECT e.kind, e.amount_vnd, e.paid_on::text, e.actor FROM invoice_entries e JOIN royalty_invoices i ON i.id = e.invoice_id
       WHERE i.invoice_code = 'ROY-LOST' ORDER BY e.id`,
    );
    expect(history.rows).toEqual([
      { kind: 'ISSUED', amount_vnd: null, paid_on: null, actor: 'x' },
      { kind: 'DISPUTED', amount_vnd: null, paid_on: null, actor: null },
      { kind: 'PAYMENT', amount_vnd: '5000000', paid_on: '2026-12-01', actor: null },
      { kind: 'VOIDED', amount_vnd: null, paid_on: null, actor: null },
    ]);

    const others = await admin.query(
      `SELECT i.invoice_code, i.status, e.kind, e.amount_vnd FROM invoice_entries e JOIN royalty_invoices i ON i.id = e.invoice_id
       WHERE i.invoice_code IN ('ROY-PAID', 'ROY-ZERO') ORDER BY i.id, e.id`,
    );
    expect(others.rows.map(Object.values)).toEqual([
      ['ROY-PAID', 'PAID', 'ISSUED', null],
      ['ROY-PAID', 'PAID', 'PAYMENT', '7000000'],
      ['ROY-ZERO', 'PAID', 'ISSUED', null],
    ]);

    const received = await admin.query(`SELECT qty_ordered, qty_received FROM supply_order_items ORDER BY id`);
    expect(received.rows).toEqual([
      { qty_ordered: 5000, qty_received: null },
      { qty_ordered: 100, qty_received: 100 },
    ]);

    // Every recipe and price goes on as it was, for all months.
    const prices = await admin.query(`SELECT effective_from, retail_price_vnd FROM menu_item_prices ORDER BY menu_item_id`);
    expect(prices.rows).toEqual([62_000, 68_000, 48_000, 0].map((p) => ({ effective_from: '2000-01', retail_price_vnd: p })));
    const recipes = await admin.query(`SELECT DISTINCT effective_from FROM bom_recipes`);
    expect(recipes.rows).toEqual([{ effective_from: '2000-01' }]);

    const upgraded = await connectApi(old.appUrl);
    // HQ can still get rid of an invoice for a month that does not exist.
    await upgraded.withTenant(SYSTEM, (c) =>
      c.query(`UPDATE royalty_invoices SET status = 'VOIDED' WHERE invoice_code = 'ROY-ODD'`),
    );
    await admin.query(`UPDATE royalty_invoices SET due_on = '2027-01-31'`);
    // The wide rights of the earlier release are gone.
    await expect(upgraded.appPool.query('SELECT password_hash FROM users')).rejects.toMatchObject({ code: '42501' });
  });
});
