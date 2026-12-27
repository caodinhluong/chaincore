-- Events are written in the transaction of the change they report and sent to Redpanda afterwards.
CREATE TABLE event_outbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  topic TEXT NOT NULL,
  event_key TEXT NOT NULL,
  partner_id INT NOT NULL,
  store_id INT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
-- A tenant adds its own events. Only the relay, which works as HQ, reads and removes them.
CREATE POLICY rls_event_outbox ON event_outbox
  USING (current_setting('app.tenant_role', true) = 'HQ')
  WITH CHECK (
    current_setting('app.tenant_role', true) = 'HQ'
    OR (current_setting('app.tenant_role', true) = 'PARTNER' AND partner_id = NULLIF(current_setting('app.partner_id', true), '')::int)
    OR (current_setting('app.tenant_role', true) = 'STORE' AND store_id = NULLIF(current_setting('app.store_id', true), '')::int)
  );

-- Redpanda may deliver an event more than once; the log keeps it once. Events of earlier releases have no id.
ALTER TABLE stream_events_log ADD COLUMN event_id UUID UNIQUE;

-- The items follow their order: the subquery runs under the policy of supply_orders.
ALTER TABLE supply_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_supply_order_items ON supply_order_items
  USING (EXISTS (SELECT 1 FROM supply_orders o WHERE o.id = supply_order_id))
  WITH CHECK (EXISTS (SELECT 1 FROM supply_orders o WHERE o.id = supply_order_id));

CREATE INDEX ix_supply_order_items_order ON supply_order_items (supply_order_id);
CREATE INDEX ix_pos_sales_store_period ON pos_sales (store_id, period_ym);

-- Sign-in needs one account at a time. These functions are the only way to password hashes.
CREATE FUNCTION auth_find_user(p_email TEXT)
RETURNS TABLE (id INT, email TEXT, display_name TEXT, password_hash TEXT, role TEXT, partner_id INT, store_id INT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, u.email, u.display_name, u.password_hash, u.role, u.partner_id, u.store_id
  FROM public.users u WHERE lower(u.email) = lower(p_email)
$$;

CREATE FUNCTION auth_upgrade_hash(p_id INT, p_old TEXT, p_new TEXT) RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.users SET password_hash = p_new WHERE id = p_id AND password_hash = p_old
$$;

REVOKE ALL ON FUNCTION auth_find_user(TEXT), auth_upgrade_hash(INT, TEXT, TEXT) FROM PUBLIC;

-- The API gets what it uses and nothing else. A later migration has to grant its own tables.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM chaincore_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM chaincore_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, chaincore_app;

GRANT USAGE ON SCHEMA public TO chaincore_app;
GRANT EXECUTE ON FUNCTION auth_find_user(TEXT), auth_upgrade_hash(INT, TEXT, TEXT) TO chaincore_app;
GRANT SELECT ON schema_migrations, partners, stores, ingredients, menu_items, bom_recipes TO chaincore_app;
GRANT UPDATE (qty_per_unit) ON bom_recipes TO chaincore_app;
GRANT SELECT, INSERT ON pos_sales, supply_order_items, stream_events_log TO chaincore_app;
GRANT SELECT, INSERT ON inventory_audits, royalty_invoices, supply_orders TO chaincore_app;
GRANT UPDATE (opening_qty, received_qty, closing_qty, audited_at) ON inventory_audits TO chaincore_app;
GRANT UPDATE (status, dispute_reason, paid_at) ON royalty_invoices TO chaincore_app;
GRANT UPDATE (status, dispatched_at, delivered_at, period_ym) ON supply_orders TO chaincore_app;
GRANT SELECT, INSERT, DELETE ON event_outbox TO chaincore_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO chaincore_app;
REVOKE ALL ON SEQUENCE users_id_seq, partners_id_seq, stores_id_seq, ingredients_id_seq, menu_items_id_seq FROM chaincore_app;
