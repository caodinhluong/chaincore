-- In the order in which a running API takes them, so that neither waits for the other.
LOCK TABLE supply_orders, supply_order_items, ingredients IN ACCESS EXCLUSIVE MODE;

-- What was the same for every ingredient until now.
ALTER TABLE ingredients
  ADD COLUMN min_order_qty DOUBLE PRECISION NOT NULL DEFAULT 100 CHECK (min_order_qty BETWEEN 0 AND 1000000000),
  -- Above this difference between use and recipes there is an alert, in both directions.
  ADD COLUMN alert_pct DOUBLE PRECISION NOT NULL DEFAULT 8,
  -- Up to this one a store still earns the rebate.
  ADD COLUMN rebate_pct DOUBLE PRECISION NOT NULL DEFAULT 5,
  ADD CONSTRAINT ingredients_tolerance CHECK (rebate_pct >= 0 AND rebate_pct <= alert_pct AND alert_pct <= 50);
GRANT INSERT (min_order_qty, alert_pct, rebate_pct), UPDATE (min_order_qty, alert_pct, rebate_pct) ON ingredients TO chaincore_app;

ALTER TABLE supply_order_items
  -- What the store says has arrived. Empty until then.
  ADD COLUMN qty_received DOUBLE PRECISION CHECK (qty_received >= 0 AND qty_received <= qty_ordered),
  -- What HQ found, if it has checked the delivery. This one counts.
  ADD COLUMN qty_checked DOUBLE PRECISION CHECK (qty_checked >= 0 AND qty_checked <= qty_ordered);
-- Earlier releases credited what had been ordered.
UPDATE supply_order_items i SET qty_received = i.qty_ordered FROM supply_orders o WHERE o.id = i.supply_order_id AND o.status = 'DELIVERED';
GRANT UPDATE (qty_received, qty_checked) ON supply_order_items TO chaincore_app;
-- Afterwards only HQ can correct a delivery.
CREATE POLICY receive_dispatched_items ON supply_order_items AS RESTRICTIVE FOR UPDATE
  USING (EXISTS (SELECT 1 FROM supply_orders o WHERE o.id = supply_order_id
    AND (o.status = 'DISPATCHED' OR (o.status = 'DELIVERED' AND current_setting('app.tenant_role', true) = 'HQ'))))
  WITH CHECK (qty_checked IS NULL OR current_setting('app.tenant_role', true) = 'HQ');

ALTER TABLE supply_orders
  -- Empty where an earlier release did not record it.
  ADD COLUMN received_by TEXT,
  ADD COLUMN delivery_note TEXT,
  ADD COLUMN checked_by TEXT,
  ADD COLUMN checked_at TIMESTAMPTZ,
  ADD COLUMN check_note TEXT,
  ADD COLUMN cancelled_at TIMESTAMPTZ,
  ADD COLUMN cancelled_by TEXT,
  ADD COLUMN cancel_reason TEXT;
GRANT UPDATE (received_by, delivery_note, checked_by, checked_at, check_note, cancelled_at, cancelled_by, cancel_reason) ON supply_orders TO chaincore_app;

-- The steps of an order, whoever writes them: also an API of an earlier release that is still running.
CREATE FUNCTION check_supply_order() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  tenant TEXT := current_setting('app.tenant_role', true);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF tenant IN ('PARTNER', 'STORE') AND NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'A new order is PENDING' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = OLD.status THEN
    IF tenant IN ('PARTNER', 'STORE') OR (tenant = 'HQ' AND OLD.status <> 'DELIVERED') THEN
      RAISE EXCEPTION 'Between its steps an order does not change. HQ can check a delivery' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) NOT IN
    (('PENDING', 'DISPATCHED'), ('PENDING', 'CANCELLED'), ('DISPATCHED', 'DELIVERED'), ('DISPATCHED', 'CANCELLED')) THEN
    RAISE EXCEPTION 'Order % cannot go from % to %', OLD.order_code, OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  -- Goods leave the kitchen and come back to it. That is up to HQ.
  IF tenant IN ('PARTNER', 'STORE') AND (NEW.status = 'DISPATCHED' OR (OLD.status = 'DISPATCHED' AND NEW.status = 'CANCELLED')) THEN
    RAISE EXCEPTION 'Only HQ dispatches orders, or cancels them afterwards' USING ERRCODE = '42501';
  END IF;
  IF tenant IN ('PARTNER', 'STORE') AND NEW.checked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Only HQ checks a delivery' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'DELIVERED' AND (
    EXISTS (SELECT 1 FROM supply_order_items WHERE supply_order_id = NEW.id AND qty_received IS NULL)
    OR NOT EXISTS (SELECT 1 FROM supply_order_items WHERE supply_order_id = NEW.id AND qty_received > 0)) THEN
    RAISE EXCEPTION 'Order % needs the quantities that arrived', OLD.order_code USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_supply_order BEFORE INSERT OR UPDATE ON supply_orders
  FOR EACH ROW EXECUTE FUNCTION check_supply_order();
