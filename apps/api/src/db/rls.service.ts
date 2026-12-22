import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

export type TenantRole = 'HQ' | 'PARTNER' | 'STORE';

export interface TenantContext {
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}

const SCHEMA_AND_RLS_SQL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chaincore_app') THEN
    CREATE ROLE chaincore_app LOGIN PASSWORD 'chaincore_rls_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS partners (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  royalty_rate DOUBLE PRECISION NOT NULL DEFAULT 0.06,
  marketing_rate DOUBLE PRECISION NOT NULL DEFAULT 0.02,
  min_royalty_floor_vnd BIGINT NOT NULL DEFAULT 5000000
);

CREATE TABLE IF NOT EXISTS stores (
  id SERIAL PRIMARY KEY,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  manager_name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ingredients (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  unit_cost_vnd INT NOT NULL
);

CREATE TABLE IF NOT EXISTS menu_items (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  retail_price_vnd INT NOT NULL
);

CREATE TABLE IF NOT EXISTS bom_recipes (
  menu_item_id INT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  ingredient_id INT NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  qty_per_unit DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (menu_item_id, ingredient_id)
);

CREATE TABLE IF NOT EXISTS pos_sales (
  id SERIAL PRIMARY KEY,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  store_id INT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  menu_item_id INT NOT NULL REFERENCES menu_items(id),
  qty_sold INT NOT NULL CHECK (qty_sold > 0),
  gross_vnd BIGINT NOT NULL,
  promo_discount_vnd BIGINT NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inventory_audits (
  id SERIAL PRIMARY KEY,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  store_id INT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  ingredient_id INT NOT NULL REFERENCES ingredients(id),
  opening_qty DOUBLE PRECISION NOT NULL,
  received_qty DOUBLE PRECISION NOT NULL,
  closing_qty DOUBLE PRECISION NOT NULL,
  audited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (store_id, period_ym, ingredient_id)
);

CREATE TABLE IF NOT EXISTS royalty_invoices (
  id SERIAL PRIMARY KEY,
  invoice_code TEXT UNIQUE NOT NULL,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  store_id INT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  gross_sales_vnd BIGINT NOT NULL,
  approved_promo_vnd BIGINT NOT NULL,
  net_sales_vnd BIGINT NOT NULL,
  royalty_fee_vnd BIGINT NOT NULL,
  marketing_fund_vnd BIGINT NOT NULL,
  compliance_rebate_vnd BIGINT NOT NULL,
  total_due_vnd BIGINT NOT NULL,
  brand_compliant BOOLEAN NOT NULL,
  max_shrinkage_pct DOUBLE PRECISION NOT NULL,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stream_events_log (
  id SERIAL PRIMARY KEY,
  topic TEXT NOT NULL,
  event_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  transport TEXT NOT NULL DEFAULT 'redpanda',
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable & Force PostgreSQL Kernel Row-Level Security (RLS) on all tenant tables
ALTER TABLE partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE partners FORCE ROW LEVEL SECURITY;

ALTER TABLE stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE stores FORCE ROW LEVEL SECURITY;

ALTER TABLE pos_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_sales FORCE ROW LEVEL SECURITY;

ALTER TABLE inventory_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_audits FORCE ROW LEVEL SECURITY;

ALTER TABLE royalty_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE royalty_invoices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_partners ON partners;
CREATE POLICY rls_partners ON partners
  USING (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND id = NULLIF(current_setting('app.partner_id', true), '')::int)
  );

DROP POLICY IF EXISTS rls_stores ON stores;
CREATE POLICY rls_stores ON stores
  USING (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND id = NULLIF(current_setting('app.store_id', true), '')::int)
  );

DROP POLICY IF EXISTS rls_pos_sales ON pos_sales;
CREATE POLICY rls_pos_sales ON pos_sales
  USING (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  )
  WITH CHECK (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  );

DROP POLICY IF EXISTS rls_inventory_audits ON inventory_audits;
CREATE POLICY rls_inventory_audits ON inventory_audits
  USING (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  )
  WITH CHECK (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  );

DROP POLICY IF EXISTS rls_royalty_invoices ON royalty_invoices;
CREATE POLICY rls_royalty_invoices ON royalty_invoices
  USING (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  )
  WITH CHECK (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  );

GRANT USAGE ON SCHEMA public TO chaincore_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO chaincore_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO chaincore_app;
`;

@Injectable()
export class RlsDbService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RlsDbService.name);
  public adminPool!: Pool;
  public appPool!: Pool;

  async onModuleInit() {
    const adminUrl =
      process.env.ADMIN_DATABASE_URL ||
      'postgresql://chaincore:chaincore_dev@localhost:5442/chaincore';
    const appUrl =
      process.env.APP_DATABASE_URL ||
      'postgresql://chaincore_app:chaincore_rls_pass@localhost:5442/chaincore';

    this.adminPool = new Pool({ connectionString: adminUrl });
    for (let i = 1; i <= 20; i++) {
      try {
        await this.adminPool.query('SELECT 1');
        break;
      } catch (err) {
        this.logger.warn(`Waiting for PostgreSQL (${i}/20)...`);
        await new Promise((r) => setTimeout(r, 1000));
        if (i === 20) throw err;
      }
    }

    await this.adminPool.query(SCHEMA_AND_RLS_SQL);
    if ((process.env.AUTO_SEED || 'true').toLowerCase() !== 'false') {
      await this.seedDemoData();
    }

    // Non-superuser appPool: every single runtime query is strictly filtered by PostgreSQL RLS!
    this.appPool = new Pool({ connectionString: appUrl });
    await this.appPool.query('SELECT 1');
    this.logger.log('PostgreSQL RLS initialized with non-superuser role chaincore_app.');
  }

  async onModuleDestroy() {
    await this.appPool?.end();
    await this.adminPool?.end();
  }

  async withTenant<T>(
    ctx: TenantContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT
          set_config('app.tenant_role', $1, true),
          set_config('app.partner_id', $2, true),
          set_config('app.store_id', $3, true)`,
        [
          ctx.role,
          ctx.partnerId ? String(ctx.partnerId) : '',
          ctx.storeId ? String(ctx.storeId) : '',
        ],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async seedDemoData() {
    const check = await this.adminPool.query('SELECT COUNT(*)::int AS cnt FROM partners');
    if (check.rows[0].cnt > 0) return;

    const c = await this.adminPool.connect();
    try {
      await c.query('BEGIN');
      // Set HQ context because FORCE ROW LEVEL SECURITY applies even to table owner!
      await c.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);

      // 2 Regional Partners
      await c.query(`
        INSERT INTO partners (code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd) VALUES
        ('PTN-SGN', 'Saigon F&B Master Franchise', 'South VN', 0.06, 0.02, 5000000),
        ('PTN-HAN', 'Hanoi Craft Tea Group', 'North VN', 0.06, 0.02, 5000000)
      `);

      // 3 Stores (Stores 1 & 2 -> Partner 1; Store 3 -> Partner 2)
      await c.query(`
        INSERT INTO stores (partner_id, code, name, city, manager_name) VALUES
        (1, 'STR-SGN-01', 'District 1 Nguyen Hue Flagship', 'Ho Chi Minh City', 'Tran Minh Quan'),
        (1, 'STR-SGN-02', 'District 7 Crescent Mall', 'Ho Chi Minh City', 'Le Ngoc Anh'),
        (2, 'STR-HAN-01', 'Hoan Kiem Old Quarter Hub', 'Hanoi', 'Nguyen Duc Hai')
      `);

      // 4 Core Raw Ingredients
      await c.query(`
        INSERT INTO ingredients (code, name, unit, unit_cost_vnd) VALUES
        ('ING-TEA', 'Roasted Oolong Tea Leaves', 'g', 450),
        ('ING-MILK', 'Condensed Creamy Milk', 'ml', 95),
        ('ING-PEARL', 'Brown Sugar Boba Pearls', 'g', 120),
        ('ING-MATCHA', 'Uji Ceremonial Matcha Powder', 'g', 1400)
      `);

      // 3 Signature Menu Items
      await c.query(`
        INSERT INTO menu_items (code, name, category, retail_price_vnd) VALUES
        ('MNU-01', 'Signature Brown Sugar Oolong Milk Tea (L)', 'Milk Tea', 62000),
        ('MNU-02', 'Uji Matcha Cream Cheese Latte (L)', 'Matcha', 68000),
        ('MNU-03', 'Classic Cold-Brew Oolong (L)', 'Brewed Tea', 48000)
      `);

      // HQ BOM Recipes
      await c.query(`
        INSERT INTO bom_recipes (menu_item_id, ingredient_id, qty_per_unit) VALUES
        (1, 1, 20), (1, 2, 40), (1, 3, 60),
        (2, 4, 8),  (2, 2, 45),
        (3, 1, 25)
      `);

      const ym = '2026-12';
      // POS Sales for all 3 stores
      // Store 1 (SGN-01): 1200 MNU-01, 600 MNU-02, 400 MNU-03 -> Gross = 74.4M + 40.8M + 19.2M = 134.4M VND
      // Theoretical SGN-01: TEA=34,000g | MILK=75,000ml | PEARL=72,000g | MATCHA=4,800g
      await c.query(
        `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd, promo_discount_vnd) VALUES
        (1, 1, $1, 1, 1200, 74400000, 6000000),
        (1, 1, $1, 2, 600,  40800000, 3000000),
        (1, 1, $1, 3, 400,  19200000, 1000000),
        (1, 2, $1, 1, 900,  55800000, 2000000),
        (1, 2, $1, 2, 500,  34000000, 1500000),
        (1, 2, $1, 3, 300,  14400000, 500000),
        (2, 3, $1, 1, 1500, 93000000, 4000000),
        (2, 3, $1, 2, 800,  54400000, 2500000),
        (2, 3, $1, 3, 500,  24000000, 1000000)`,
        [ym],
      );

      // Physical Audits:
      // Store 1 (SGN-01): Intentionally has +14.5% Boba Pearl shrinkage (82,440g actual vs 72,000g theoretical -> SHRINKAGE_ALERT!)
      // Store 2 (SGN-02): Clean compliant store (<= 2.5% variance -> earns 1.5% Brand Compliance Rebate!)
      // Store 3 (HAN-01): Clean compliant store in Partner 2 (strictly invisible to Partner 1 via RLS!)
      await c.query(
        `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty) VALUES
        (1, 1, $1, 1, 10000, 30000, 5200),  -- actual 34800 (+2.4%)
        (1, 1, $1, 2, 20000, 65000, 8200),  -- actual 76800 (+2.4%)
        (1, 1, $1, 3, 25000, 70000, 12560), -- actual 82440 (+14.5% SHRINKAGE_ALERT!)
        (1, 1, $1, 4, 2000,  4000,  1120),  -- actual 4880 (+1.7%)

        (1, 2, $1, 1, 8000,  22000, 4000),  -- theo 25500, actual 26000 (+2.0%)
        (1, 2, $1, 2, 15000, 50000, 5600),  -- theo 58500, actual 59400 (+1.5%)
        (1, 2, $1, 3, 20000, 45000, 10200), -- theo 54000, actual 54800 (+1.5%)
        (1, 2, $1, 4, 1500,  3500,  940),   -- theo 4000, actual 4060 (+1.5%)

        (2, 3, $1, 1, 12000, 38000, 6600),  -- theo 42500, actual 43400 (+2.1%)
        (2, 3, $1, 2, 25000, 80000, 7200),  -- theo 96000, actual 97800 (+1.9%)
        (2, 3, $1, 3, 30000, 75000, 13200), -- theo 90000, actual 91800 (+2.0%)
        (2, 3, $1, 4, 2500,  5500,  1480)`, // theo 6400, actual 6520 (+1.9%)
        [ym],
      );

      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }
}
