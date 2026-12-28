-- A recipe line counts from a month on, until a newer one for the same pair. 0 takes the ingredient out.
ALTER TABLE bom_recipes ADD COLUMN effective_from TEXT NOT NULL DEFAULT '2000-01'
  CHECK (effective_from ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
ALTER TABLE bom_recipes DROP CONSTRAINT bom_recipes_pkey;
ALTER TABLE bom_recipes ADD PRIMARY KEY (menu_item_id, ingredient_id, effective_from);

-- The same for prices: 0 means that the item is not sold from that month on.
CREATE TABLE menu_item_prices (
  menu_item_id INT NOT NULL REFERENCES menu_items (id) ON DELETE CASCADE,
  effective_from TEXT NOT NULL DEFAULT '2000-01' CHECK (effective_from ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  retail_price_vnd INT NOT NULL CHECK (retail_price_vnd >= 0),
  PRIMARY KEY (menu_item_id, effective_from)
);
DO $$
DECLARE
  free TEXT;
BEGIN
  SELECT string_agg(code, ', ' ORDER BY id) INTO free FROM menu_items WHERE retail_price_vnd = 0;
  IF free IS NOT NULL THEN
    RAISE WARNING 'Menu items with price 0 count as not sold until HQ gives them a price: %', free;
  END IF;
END $$;
INSERT INTO menu_item_prices (menu_item_id, retail_price_vnd) SELECT id, retail_price_vnd FROM menu_items;
ALTER TABLE menu_items DROP COLUMN retail_price_vnd;

-- Ended months are the basis of invoices, so the API cannot change what applied to them, not even when a request
-- waits past midnight. Only a plan for a later month can be withdrawn.
CREATE FUNCTION keep_ended_months() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  month TEXT := to_char(clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM');
BEGIN
  IF current_user <> 'chaincore_app' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' AND OLD.effective_from <= month THEN
    RAISE EXCEPTION 'What applies since % can be changed, not withdrawn', OLD.effective_from USING ERRCODE = 'CC001';
  ELSIF TG_OP <> 'DELETE' AND NEW.effective_from < month THEN
    RAISE EXCEPTION 'Month % has ended', NEW.effective_from USING ERRCODE = 'CC001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER keep_ended_months BEFORE INSERT OR UPDATE OR DELETE ON bom_recipes
  FOR EACH ROW EXECUTE FUNCTION keep_ended_months();
CREATE TRIGGER keep_ended_months BEFORE INSERT OR UPDATE OR DELETE ON menu_item_prices
  FOR EACH ROW EXECUTE FUNCTION keep_ended_months();

ALTER TABLE ingredients ADD COLUMN active BOOLEAN NOT NULL DEFAULT true;

-- What a settled month looked like. Costs, names and rates may change afterwards.
CREATE TABLE invoice_analyses (
  invoice_id INT PRIMARY KEY REFERENCES royalty_invoices (id) ON DELETE CASCADE,
  analysis JSONB NOT NULL
);
ALTER TABLE invoice_analyses ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_analyses FORCE ROW LEVEL SECURITY;
-- It follows its invoice: the subquery runs under the policy of royalty_invoices.
CREATE POLICY rls_invoice_analyses ON invoice_analyses
  USING (EXISTS (SELECT 1 FROM royalty_invoices i WHERE i.id = invoice_id))
  WITH CHECK (current_setting('app.tenant_role', true) IN ('HQ', 'PARTNER')
    AND EXISTS (SELECT 1 FROM royalty_invoices i WHERE i.id = invoice_id));
GRANT SELECT, INSERT ON invoice_analyses TO chaincore_app;

-- The catalog is the same for everybody, and only HQ writes it.
ALTER TABLE ingredients ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE bom_recipes ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_item_prices ENABLE ROW LEVEL SECURITY;
CREATE POLICY all_read_ingredients ON ingredients FOR SELECT USING (true);
CREATE POLICY all_read_menu_items ON menu_items FOR SELECT USING (true);
CREATE POLICY all_read_bom_recipes ON bom_recipes FOR SELECT USING (true);
CREATE POLICY all_read_menu_item_prices ON menu_item_prices FOR SELECT USING (true);
CREATE POLICY hq_writes_ingredients ON ingredients USING (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_writes_menu_items ON menu_items USING (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_writes_bom_recipes ON bom_recipes USING (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_writes_menu_item_prices ON menu_item_prices USING (current_setting('app.tenant_role', true) = 'HQ');

GRANT INSERT (code, name, unit, unit_cost_vnd), UPDATE (name, unit_cost_vnd, active) ON ingredients TO chaincore_app;
GRANT INSERT (code, name, category), UPDATE (name, category) ON menu_items TO chaincore_app;
GRANT SELECT, INSERT, UPDATE (retail_price_vnd), DELETE ON menu_item_prices TO chaincore_app;
GRANT INSERT (menu_item_id, ingredient_id, effective_from, qty_per_unit), DELETE ON bom_recipes TO chaincore_app;
GRANT USAGE ON SEQUENCE ingredients_id_seq, menu_items_id_seq TO chaincore_app;
