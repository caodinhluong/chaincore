import crypto from 'node:crypto';
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient, PoolConfig } from 'pg';
import { hashPassword, verifyPassword, type TenantRole } from '../engines/auth.engine';
import { currentPeriod, previousPeriod } from '../engines/period.engine';

export type { TenantRole };

export interface TenantContext {
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}

// Runs at every start: roles belong to the whole server, not to this database. It writes only when something differs.
const ROLE_SQL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chaincore_app') THEN
    CREATE ROLE chaincore_app LOGIN PASSWORD 'chaincore_rls_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'chaincore_app' AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)
  ) THEN
    ALTER ROLE chaincore_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;
`;

const SCHEMA_AND_RLS_SQL = `
CREATE SEQUENCE IF NOT EXISTS royalty_invoice_seq START 1;
CREATE SEQUENCE IF NOT EXISTS supply_order_seq START 1;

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

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('HQ', 'PARTNER', 'STORE')),
  partner_id INT REFERENCES partners(id) ON DELETE SET NULL,
  store_id INT REFERENCES stores(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  closing_qty DOUBLE PRECISION,
  audited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (store_id, period_ym, ingredient_id)
);

CREATE TABLE IF NOT EXISTS royalty_invoices (
  id SERIAL PRIMARY KEY,
  invoice_code TEXT UNIQUE NOT NULL,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  store_id INT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'PAID', 'DISPUTED', 'VOIDED')),
  dispute_reason TEXT,
  settled_by TEXT NOT NULL,
  paid_at TIMESTAMPTZ,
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

ALTER TABLE royalty_invoices ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ISSUED';
ALTER TABLE royalty_invoices ADD COLUMN IF NOT EXISTS dispute_reason TEXT;
ALTER TABLE royalty_invoices ADD COLUMN IF NOT EXISTS settled_by TEXT NOT NULL DEFAULT 'hq@chaincore.dev';
ALTER TABLE royalty_invoices ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS ux_royalty_active_period
  ON royalty_invoices (store_id, period_ym)
  WHERE status <> 'VOIDED';

CREATE TABLE IF NOT EXISTS supply_orders (
  id SERIAL PRIMARY KEY,
  order_code TEXT UNIQUE NOT NULL,
  partner_id INT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  store_id INT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DISPATCHED', 'DELIVERED', 'CANCELLED')),
  total_cost_vnd BIGINT NOT NULL,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS supply_order_items (
  id SERIAL PRIMARY KEY,
  supply_order_id INT NOT NULL REFERENCES supply_orders(id) ON DELETE CASCADE,
  ingredient_id INT NOT NULL REFERENCES ingredients(id),
  qty_ordered DOUBLE PRECISION NOT NULL CHECK (qty_ordered > 0),
  unit_cost_vnd INT NOT NULL,
  subtotal_vnd BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS stream_events_log (
  id SERIAL PRIMARY KEY,
  topic TEXT NOT NULL,
  event_key TEXT NOT NULL,
  partner_id INT,
  store_id INT,
  payload_json JSONB NOT NULL,
  transport TEXT NOT NULL DEFAULT 'redpanda',
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Without a closing count the row only records goods that arrived.
ALTER TABLE inventory_audits ALTER COLUMN closing_qty DROP NOT NULL;

ALTER TABLE stream_events_log ADD COLUMN IF NOT EXISTS partner_id INT;
ALTER TABLE stream_events_log ADD COLUMN IF NOT EXISTS store_id INT;

-- Enable & Force PostgreSQL Kernel Row-Level Security (RLS) on all 7 tenant tables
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

ALTER TABLE supply_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_orders FORCE ROW LEVEL SECURITY;

ALTER TABLE stream_events_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE stream_events_log FORCE ROW LEVEL SECURITY;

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

DROP POLICY IF EXISTS rls_supply_orders ON supply_orders;
CREATE POLICY rls_supply_orders ON supply_orders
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

DROP POLICY IF EXISTS rls_stream_events_log ON stream_events_log;
CREATE POLICY rls_stream_events_log ON stream_events_log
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

const DEMO_USERS: Array<{
  email: string;
  displayName: string;
  password: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}> = [
  {
    email: 'hq@chaincore.dev',
    displayName: 'Franchisor HQ Director',
    password: 'HqAdmin@2026',
    role: 'HQ',
    partnerId: null,
    storeId: null,
  },
  {
    email: 'saigon@chaincore.dev',
    displayName: 'Saigon F&B Regional Partner',
    password: 'Partner@2026',
    role: 'PARTNER',
    partnerId: 1,
    storeId: null,
  },
  {
    email: 'hanoi@chaincore.dev',
    displayName: 'Hanoi Craft Tea Regional Partner',
    password: 'Partner@2026',
    role: 'PARTNER',
    partnerId: 2,
    storeId: null,
  },
  {
    email: 'sgn01@chaincore.dev',
    displayName: 'District 1 Flagship Manager',
    password: 'Store@2026',
    role: 'STORE',
    partnerId: 1,
    storeId: 1,
  },
  {
    email: 'han01@chaincore.dev',
    displayName: 'Hoan Kiem Hub Manager',
    password: 'Store@2026',
    role: 'STORE',
    partnerId: 2,
    storeId: 3,
  },
];

const VALID_PERIOD_SQL = `period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`;

/**
 * The policies compare partner_id and store_id one at a time, so on their own they accept a row that pairs a store
 * with a partner it does not belong to. The foreign key makes that pair impossible, for every role and every writer.
 * The period check does not look at existing rows; an invoice of an impossible month can still be voided.
 */
const STORE_BOUND_TABLES = [
  { table: 'pos_sales', periodCheck: VALID_PERIOD_SQL },
  { table: 'inventory_audits', periodCheck: VALID_PERIOD_SQL },
  { table: 'royalty_invoices', periodCheck: `status = 'VOIDED' OR ${VALID_PERIOD_SQL}` },
  { table: 'supply_orders', periodCheck: VALID_PERIOD_SQL },
];

const SCHEMA_VERSION = crypto
  .createHash('sha256')
  .update(SCHEMA_AND_RLS_SQL + JSON.stringify(STORE_BOUND_TABLES))
  .digest('hex')
  .slice(0, 16);

/** An invoice made before its month was over. Earlier releases allowed that; it locks a month that is still going on. */
export const SETTLED_EARLY_SQL = `to_char(settled_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') <= period_ym`;

@Injectable()
export class RlsDbService implements OnModuleInit, OnApplicationShutdown {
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

    this.adminPool = this.openPool({
      connectionString: adminUrl,
      max: 15,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
    });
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

    // Several instances may start together: one prepares the database, the others wait and find it ready.
    const c = await this.adminPool.connect();
    try {
      await c.query('SET statement_timeout = 0');
      await c.query('SELECT pg_advisory_lock(76999)');
      await this.applySchema(c);
      if ((process.env.AUTO_SEED || 'false').toLowerCase() === 'true') {
        await this.seedDemoData();
      } else {
        await this.warnAboutDemoAccounts();
      }
    } finally {
      c.release(true); // closing the connection also gives up the lock and the lifted timeout
    }

    // Non-superuser appPool: every single runtime query is strictly filtered by PostgreSQL RLS!
    this.appPool = this.openPool({
      connectionString: appUrl,
      max: 25,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      lock_timeout: 10_000,
    });
    await this.appPool.query('SELECT 1');
    this.logger.log('PostgreSQL FORCE RLS initialized across 7 tables with NOSUPERUSER role chaincore_app.');
  }

  /** A connection that breaks, for example when PostgreSQL restarts, must not end the process. */
  private openPool(config: PoolConfig): Pool {
    const pool = new Pool(config);
    pool.on('error', (err) => this.logger.warn(`Idle database connection lost: ${err.message}`));
    // The pool listens only to idle connections. For one in use the running query fails, which is all that is needed.
    pool.on('connect', (client) => client.on('error', () => {}));
    return pool;
  }

  private async applySchema(c: PoolClient): Promise<void> {
    await c.query(ROLE_SQL);
    // The statements below lock every table, so they must not run again while another instance serves requests.
    const current = await c.query(
      `SELECT 1 FROM pg_class t
       WHERE t.oid = to_regclass('stores') AND obj_description(t.oid, 'pg_class') = $1
         AND has_table_privilege('chaincore_app', t.oid, 'SELECT')`,
      [`schema ${SCHEMA_VERSION}`],
    );
    if (current.rows.length > 0) return;
    await c.query(SCHEMA_AND_RLS_SQL);

    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);
      const done = await c.query(`SELECT 1 FROM pg_constraint WHERE conname = 'stores_id_partner_key'`);
      if (done.rows.length === 0) {
        await c.query(`ALTER TABLE stores ADD CONSTRAINT stores_id_partner_key UNIQUE (id, partner_id)`);
        for (const table of [...STORE_BOUND_TABLES.map((t) => t.table), 'stream_events_log']) {
          const moved = await c.query(
            `UPDATE ${table} t SET partner_id = s.partner_id FROM stores s
             WHERE s.id = t.store_id AND t.partner_id IS DISTINCT FROM s.partner_id RETURNING t.id`,
          );
          if (moved.rows.length > 0) {
            const ids = moved.rows.slice(0, 50).map((r) => r.id).join(', ');
            this.logger.warn(
              `${table}: ${moved.rows.length} row(s) named a partner that does not own the store and now belong to ` +
                `the owner. Somebody may have written them for a store of another partner, please review ids ${ids}`,
            );
          }
        }
        // An order that is still open has to stay deliverable.
        await c.query(
          `UPDATE supply_orders SET period_ym = to_char(created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM')
           WHERE status IN ('PENDING', 'DISPATCHED') AND NOT (${VALID_PERIOD_SQL})`,
        );
        // Deliveries used to leave a closing quantity of 0 behind, which reads as a count nobody made.
        const uncounted = await c.query(
          `UPDATE inventory_audits a SET closing_qty = NULL
           WHERE opening_qty = 0 AND closing_qty = 0 AND received_qty > 0 AND NOT EXISTS (
             SELECT 1 FROM royalty_invoices i
             WHERE i.store_id = a.store_id AND i.period_ym = a.period_ym AND i.status <> 'VOIDED')`,
        );
        if (uncounted.rowCount) {
          this.logger.warn(`inventory_audits: ${uncounted.rowCount} delivery row(s) without a count now ask for one`);
        }
        const early = await c.query(
          `SELECT invoice_code FROM royalty_invoices WHERE status <> 'VOIDED' AND ${SETTLED_EARLY_SQL} ORDER BY id`,
        );
        if (early.rows.length > 0) {
          this.logger.warn(
            'These invoices were made before their month was over and keep it closed. HQ should void them, paid or ' +
              `not, and settle again after the month: ${early.rows.map((r) => r.invoice_code).join(', ')}`,
          );
        }
        for (const { table, periodCheck } of STORE_BOUND_TABLES) {
          await c.query(
            `ALTER TABLE ${table}
               ADD CONSTRAINT ${table}_store_partner_fkey FOREIGN KEY (store_id, partner_id)
                 REFERENCES stores (id, partner_id) ON DELETE CASCADE,
               ADD CONSTRAINT ${table}_period_check CHECK (${periodCheck}) NOT VALID`,
          );
        }
      }
      await c.query(`COMMENT ON TABLE stores IS 'schema ${SCHEMA_VERSION}'`);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  }

  async onApplicationShutdown() {
    await this.appPool?.end();
    await this.adminPool?.end();
  }

  async withTenant<T>(
    ctx: TenantContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.appPool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT
          set_config('app.tenant_role', $1, true),
          set_config('app.partner_id', $2, true),
          set_config('app.store_id', $3, true)`,
        [
          ctx.role,
          ctx.partnerId !== null ? String(ctx.partnerId) : '',
          ctx.storeId !== null ? String(ctx.storeId) : '',
        ],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async insertStreamEventAsSystem(
    topic: string,
    eventKey: string,
    partnerId: number | null,
    storeId: number | null,
    payloadJson: string,
    transport: string,
  ): Promise<void> {
    const client = await this.adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);
      await client.query(
        `INSERT INTO stream_events_log (topic, event_key, partner_id, store_id, payload_json, transport)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [topic, eventKey, partnerId, storeId, payloadJson, transport],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async resetAndReseed(): Promise<void> {
    const c = await this.adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);
      await c.query(`
        TRUNCATE TABLE
          stream_events_log,
          supply_order_items,
          supply_orders,
          royalty_invoices,
          inventory_audits,
          pos_sales,
          bom_recipes,
          menu_items,
          ingredients,
          users,
          stores,
          partners
        RESTART IDENTITY CASCADE
      `);
      await c.query(`ALTER SEQUENCE royalty_invoice_seq RESTART WITH 1`);
      await c.query(`ALTER SEQUENCE supply_order_seq RESTART WITH 1`);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
    await this.seedDemoData();
  }

  async seedDemoData(): Promise<void> {
    const check = await this.adminPool.query(
      `SELECT (SELECT COUNT(*) FROM partners)::int AS partners, (SELECT COUNT(*) FROM users)::int AS users`,
    );
    if (check.rows[0].partners > 0) {
      // A demo volume from before accounts existed. Once there are accounts, a deleted one stays deleted.
      if (check.rows[0].users === 0) await this.seedUsers();
      return;
    }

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

      // The finished month can be settled, the current one is still open for sales and counts.
      const ym = currentPeriod();
      for (const period of [previousPeriod(ym), ym]) await this.seedPeriod(c, period);

      // Seed 1 initial DISPATCHED Central Kitchen Supply Order for Store #1
      const supSeq = await c.query(`SELECT nextval('supply_order_seq') AS seq`);
      const supCode = `SUP-${ym.slice(0, 4)}-${String(supSeq.rows[0].seq).padStart(4, '0')}`;
      const supRes = await c.query(
        `INSERT INTO supply_orders (order_code, partner_id, store_id, period_ym, status, total_cost_vnd, notes, created_by, dispatched_at)
         VALUES ($1, 1, 1, $2, 'DISPATCHED', 600000, 'Weekly Central Kitchen boba replenishment batch', 'sgn01@chaincore.dev', NOW())
         RETURNING id`,
        [supCode, ym],
      );
      await c.query(
        `INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd)
         VALUES ($1, 3, 5000, 120, 600000)`,
        [supRes.rows[0].id],
      );

      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }

    await this.seedUsers();
  }

  private async seedPeriod(c: PoolClient, period: string): Promise<void> {
    // POS Sales for all 3 stores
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
      [period],
    );

    // Physical Audits:
    // Store 1 (SGN-01): +14.5% Boba Pearl shrinkage (actual 82,440g vs 72,000g theoretical -> SHRINKAGE_ALERT!)
    // Store 2 (SGN-02) & Store 3 (HAN-01): Brand compliant (<= 2.1% variance -> earns 1.5% Rebate!)
    await c.query(
      `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty) VALUES
      (1, 1, $1, 1, 10000, 30000, 5200),
      (1, 1, $1, 2, 20000, 65000, 8200),
      (1, 1, $1, 3, 25000, 70000, 12560),
      (1, 1, $1, 4, 2000,  4000,  1120),

      (1, 2, $1, 1, 8000,  22000, 4000),
      (1, 2, $1, 2, 15000, 50000, 5600),
      (1, 2, $1, 3, 20000, 45000, 10200),
      (1, 2, $1, 4, 1500,  3500,  940),

      (2, 3, $1, 1, 12000, 38000, 6600),
      (2, 3, $1, 2, 25000, 80000, 7200),
      (2, 3, $1, 3, 30000, 75000, 13200),
      (2, 3, $1, 4, 2500,  5500,  1480)`,
      [period],
    );
  }

  /** The demo passwords are in the README. Outside demo mode nobody should still be able to sign in with them. */
  private async warnAboutDemoAccounts(): Promise<void> {
    const res = await this.adminPool.query(`SELECT email, password_hash FROM users WHERE email = ANY($1)`, [
      DEMO_USERS.map((u) => u.email),
    ]);
    const open: string[] = [];
    for (const row of res.rows) {
      const demo = DEMO_USERS.find((u) => u.email === row.email)!;
      if (await verifyPassword(demo.password, row.password_hash)) open.push(row.email);
    }
    if (open.length > 0) {
      this.logger.warn(`These accounts still have the published demo password: ${open.join(', ')}`);
    }
  }

  private async seedUsers(): Promise<void> {
    for (const u of DEMO_USERS) {
      await this.adminPool.query(
        `INSERT INTO users (email, display_name, password_hash, role, partner_id, store_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING`,
        [u.email, u.displayName, await hashPassword(u.password), u.role, u.partnerId, u.storeId],
      );
    }
  }
}
