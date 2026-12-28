# ADR-006: The History of an Invoice as a Ledger

- **Status:** Accepted
- **Date:** 2026-12-28
- **Scope:** `apps/api/src/royalty.controller.ts`, `apps/api/src/db/invoice-entries.ts`, `apps/api/migrations/0006_invoice_payments.sql`, `apps/web/src/components/RoyaltyPanel.tsx`

## Context

- "Paid" was one click: no amount, method, reference or name. Parts could not be recorded.
- A wrong click could not be taken back, because a paid invoice was final.
- An invoice that had been settled too early could be voided although it was paid. Nothing showed afterwards that money had been received.
- Only the last dispute was kept, and a dispute could end only with a payment or a void.

## Decision

1. **Everything that happens to an invoice is one row in `invoice_entries`**: issued, payment, refund, disputed, dispute rejected, voided, with who did it and when. The API role can add rows, never change or delete them.
2. **The money received is the sum of the amounts.** It is not stored a second time, so the two cannot differ. `status` stays on the invoice, because the rule of one active invoice per month depends on it.
3. **A mistake is corrected by a refund**, not by an edit. A refund opens a paid invoice again.
4. **An invoice can be voided only while no money is held for it.** The refund has to be recorded first. This replaces two rules: that a paid invoice is final, and the exception for those settled too early.
5. **Whoever records money names the last entry they know** (`lastEntryId`). If there is a later one, the request is refused. This stops a second click, a repeated request and two colleagues with the same bank statement, without an extra key. The other steps take it too, but do not require it.
6. **HQ decides, the others can dispute.** A dispute ends when HQ rejects it or voids the invoice. A payment that is taken back does not end it.
7. **The database checks it as well.** A trigger refuses `PAID` unless the entries add up to the amount due, `VOIDED` while money is held, and every change by a partner or store except a dispute of an open invoice.

## Consequences

- `POST /v1/royalties/{id}/pay` is replaced by `/payments`, and `/void` needs a reason. Clients of the old endpoints have to change.
- More than what is open cannot be recorded. An overpayment is split by hand: the rest goes to the next invoice.
- Moving money to another invoice takes two entries, a refund and a payment with the method `OFFSET`. Nothing checks that both exist.
- Invoices from before this release get their history from what is known. The payment counts with the full amount, and method, reference and name stay empty. The migration names invoices that were voided after they had been paid; they keep showing the money until a refund is recorded.
- Invoices from before this release have no due date and are never overdue. A paid one that was once disputed is disputed again after a refund, because nobody recorded what became of the dispute.
- An API of the release before that still runs during the upgrade gets an error when it marks an invoice as paid.
