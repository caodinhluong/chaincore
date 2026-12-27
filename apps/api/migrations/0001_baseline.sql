-- The schema up to version 2.0. It can run on an empty database and on one that an earlier release created itself.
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
