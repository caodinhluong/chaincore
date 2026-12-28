ALTER TABLE partners ADD COLUMN payment_term_days INT NOT NULL DEFAULT 15 CHECK (payment_term_days BETWEEN 0 AND 365);
GRANT INSERT (payment_term_days), UPDATE (payment_term_days) ON partners TO chaincore_app;

-- Empty for invoices of earlier releases: nobody agreed on a date then.
ALTER TABLE royalty_invoices ADD COLUMN due_on DATE;

-- Everything that happened to an invoice, in the order of the ids. The money received is the sum of the amounts.
-- Rows are only added: a mistake is corrected by a REFUND.
CREATE TABLE invoice_entries (
  id SERIAL PRIMARY KEY,
  invoice_id INT NOT NULL REFERENCES royalty_invoices (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ISSUED', 'PAYMENT', 'REFUND', 'DISPUTED', 'DISPUTE_REJECTED', 'VOIDED')),
  amount_vnd BIGINT,
  method TEXT CHECK (method IN ('BANK', 'CASH', 'OFFSET')),
  reference TEXT,
  paid_on DATE,
  note TEXT,
  -- Empty where an earlier release did not record it.
  actor TEXT,
  recorded_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT invoice_entries_amount CHECK (
    CASE kind WHEN 'PAYMENT' THEN COALESCE(amount_vnd > 0, false) WHEN 'REFUND' THEN COALESCE(amount_vnd < 0, false)
    ELSE amount_vnd IS NULL END)
);
CREATE INDEX ix_invoice_entries_invoice ON invoice_entries (invoice_id, id);

INSERT INTO invoice_entries (invoice_id, kind, actor, recorded_at)
  SELECT id, 'ISSUED', settled_by, settled_at FROM royalty_invoices ORDER BY id;
INSERT INTO invoice_entries (invoice_id, kind, note, recorded_at)
  SELECT id, 'DISPUTED', dispute_reason, NULL FROM royalty_invoices
  WHERE dispute_reason IS NOT NULL OR status = 'DISPUTED' ORDER BY id;
INSERT INTO invoice_entries (invoice_id, kind, amount_vnd, paid_on, note, recorded_at)
  SELECT id, 'PAYMENT', total_due_vnd, (paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
    'Confirmed in an earlier release, which kept no method, reference or name', paid_at
  FROM royalty_invoices WHERE (paid_at IS NOT NULL OR status = 'PAID') AND total_due_vnd > 0 ORDER BY id;
INSERT INTO invoice_entries (invoice_id, kind, recorded_at)
  SELECT id, 'VOIDED', NULL FROM royalty_invoices WHERE status = 'VOIDED' ORDER BY id;

DO $$
DECLARE
  hits TEXT;
BEGIN
  SELECT string_agg(invoice_code, ', ' ORDER BY id) INTO hits FROM royalty_invoices
  WHERE status = 'VOIDED' AND paid_at IS NOT NULL AND total_due_vnd > 0;
  IF hits IS NOT NULL THEN
    RAISE WARNING 'These invoices were voided after they had been paid. Record what became of the money: %', hits;
  END IF;
END $$;

ALTER TABLE invoice_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_entries FORCE ROW LEVEL SECURITY;
-- Who sees the invoice sees its entries. Money, rejected disputes and voids are up to HQ.
CREATE POLICY see_invoice_entries ON invoice_entries FOR SELECT
  USING (EXISTS (SELECT 1 FROM royalty_invoices i WHERE i.id = invoice_id));
CREATE POLICY add_invoice_entries ON invoice_entries FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM royalty_invoices i WHERE i.id = invoice_id) AND (
    current_setting('app.tenant_role', true) = 'HQ'
    OR kind = 'DISPUTED'
    OR (kind = 'ISSUED' AND current_setting('app.tenant_role', true) = 'PARTNER')));
GRANT SELECT, INSERT (invoice_id, kind, amount_vnd, method, reference, paid_on, note, actor) ON invoice_entries TO chaincore_app;
GRANT USAGE ON SEQUENCE invoice_entries_id_seq TO chaincore_app;

-- Earlier releases waited for a payment of 0, which cannot be recorded.
UPDATE royalty_invoices SET status = 'PAID', paid_at = NOW() WHERE status = 'ISSUED' AND total_due_vnd = 0;

-- The status has to agree with the money, whoever writes it: also an API of an earlier release that is still running.
CREATE FUNCTION check_invoice_status() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  tenant TEXT := current_setting('app.tenant_role', true);
  received BIGINT;
BEGIN
  IF (TG_OP = 'INSERT' AND tenant = 'STORE')
    OR (TG_OP = 'UPDATE' AND tenant IN ('PARTNER', 'STORE')
      AND (OLD.status <> 'ISSUED' OR NEW.status <> 'DISPUTED' OR NEW.paid_at IS DISTINCT FROM OLD.paid_at)) THEN
    RAISE EXCEPTION 'Partners and stores can only dispute an open invoice' USING ERRCODE = '42501';
  END IF;
  -- Invoices voided by an earlier release may still hold money. Everything else about them can change.
  IF TG_OP = 'UPDATE' AND NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  SELECT COALESCE(SUM(amount_vnd), 0) INTO received FROM invoice_entries WHERE invoice_id = NEW.id;
  IF (NEW.status = 'PAID' AND received <> NEW.total_due_vnd) OR (NEW.status = 'VOIDED' AND received <> 0) THEN
    RAISE EXCEPTION 'Invoice % cannot be %: % of % VND received', NEW.invoice_code, NEW.status, received, NEW.total_due_vnd
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_invoice_status BEFORE INSERT OR UPDATE ON royalty_invoices
  FOR EACH ROW EXECUTE FUNCTION check_invoice_status();

-- No invoice without the start of its history.
CREATE FUNCTION start_invoice_history() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO invoice_entries (invoice_id, kind, actor) VALUES (NEW.id, 'ISSUED', NEW.settled_by);
  RETURN NULL;
END $$;
CREATE TRIGGER start_invoice_history AFTER INSERT ON royalty_invoices
  FOR EACH ROW EXECUTE FUNCTION start_invoice_history();
