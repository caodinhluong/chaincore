-- The policies compare partner_id and store_id one at a time, so on their own they accept a row that pairs a store
-- with a partner it does not belong to. The foreign keys make that pair impossible, for every role and every writer.
-- An earlier release may have done all of this already; the constraint tells.
DO $$
DECLARE
  tab TEXT;
  hits TEXT;
  n INT;
  valid_period CONSTANT TEXT := $re$period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'$re$;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stores_id_partner_key' AND conrelid = 'stores'::regclass) THEN
    RETURN;
  END IF;

  ALTER TABLE stores ADD CONSTRAINT stores_id_partner_key UNIQUE (id, partner_id);

  FOREACH tab IN ARRAY ARRAY['pos_sales', 'inventory_audits', 'royalty_invoices', 'supply_orders', 'stream_events_log'] LOOP
    EXECUTE format(
      'WITH moved AS (
         UPDATE %I t SET partner_id = s.partner_id FROM stores s
         WHERE s.id = t.store_id AND t.partner_id IS DISTINCT FROM s.partner_id RETURNING t.id
       )
       SELECT COUNT(*), string_agg(id::text, '', '' ORDER BY id) FROM moved', tab) INTO n, hits;
    IF n > 0 THEN
      RAISE WARNING '%: % row(s) named a partner that does not own the store and now belong to the owner. Somebody may have written them for a store of another partner, please review ids %',
        tab, n, left(hits, 500);
    END IF;
  END LOOP;

  -- An order that is still open has to stay deliverable.
  EXECUTE 'UPDATE supply_orders SET period_ym = to_char(created_at AT TIME ZONE ''Asia/Ho_Chi_Minh'', ''YYYY-MM'')
           WHERE status IN (''PENDING'', ''DISPATCHED'') AND NOT (' || valid_period || ')';

  -- Deliveries used to leave a closing quantity of 0 behind, which reads as a count nobody made.
  UPDATE inventory_audits a SET closing_qty = NULL
  WHERE opening_qty = 0 AND closing_qty = 0 AND received_qty > 0 AND NOT EXISTS (
    SELECT 1 FROM royalty_invoices i
    WHERE i.store_id = a.store_id AND i.period_ym = a.period_ym AND i.status <> 'VOIDED');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'inventory_audits: % delivery row(s) without a count now ask for one', n;
  END IF;

  SELECT string_agg(invoice_code, ', ' ORDER BY id) INTO hits FROM royalty_invoices
  WHERE status <> 'VOIDED' AND to_char(settled_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') <= period_ym;
  IF hits IS NOT NULL THEN
    RAISE WARNING 'These invoices were made before their month was over and keep it closed. HQ should void them, paid or not, and settle again after the month: %', hits;
  END IF;

  -- NOT VALID: rows of finished months stay as they are. An invoice of an impossible month can still be voided.
  FOREACH tab IN ARRAY ARRAY['pos_sales', 'inventory_audits', 'royalty_invoices', 'supply_orders'] LOOP
    EXECUTE format(
      'ALTER TABLE %1$I
         ADD CONSTRAINT %1$s_store_partner_fkey FOREIGN KEY (store_id, partner_id)
           REFERENCES stores (id, partner_id) ON DELETE CASCADE,
         ADD CONSTRAINT %1$s_period_check CHECK (%2$s) NOT VALID',
      tab,
      CASE tab WHEN 'royalty_invoices' THEN 'status = ''VOIDED'' OR ' ELSE '' END || valid_period);
  END LOOP;
END
$$;
