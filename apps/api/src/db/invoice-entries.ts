import type { PoolClient } from 'pg';

/** ISSUED is added by a trigger, together with the invoice. */
export type InvoiceEntryKind = 'PAYMENT' | 'REFUND' | 'DISPUTED' | 'DISPUTE_REJECTED' | 'VOIDED';

interface EntryDetails {
  /** Negative when money goes back. */
  amountVnd?: number;
  method?: string;
  reference?: string;
  paidOn?: string;
  note?: string;
}

/** Adds what happened to an invoice. The caller holds the lock on the invoice. */
export async function addInvoiceEntry(
  c: PoolClient,
  invoiceId: number,
  kind: InvoiceEntryKind,
  actor: string,
  { amountVnd, method, reference, paidOn, note }: EntryDetails = {},
): Promise<void> {
  await c.query(
    `INSERT INTO invoice_entries (invoice_id, kind, actor, amount_vnd, method, reference, paid_on, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [invoiceId, kind, actor, amountVnd ?? null, method ?? null, reference || null, paidOn ?? null, note || null],
  );
}
