# ADR-002: Row-Locked Royalty & Central Kitchen Supply Lifecycles with RLS-Scoped Redpanda/Kafka + Live SSE

- **Status:** Accepted
- **Date:** 2026-12-25
- **Scope:** `apps/api/src/app.controller.ts`, `apps/api/src/kafka/kafka.service.ts`, `apps/api/src/events/sse.service.ts`, `apps/api/src/engines/supply.engine.ts`

## Context

Franchise billing and raw-material replenishment have strict financial invariants: a store must never be billed twice for the same settlement period, an invoice must never be marked paid twice, a Central Kitchen delivery must never double-credit physical stock (`inventory_audits.received_qty`), and real-time Kafka event feeds must never leak rival partner events to unauthorized tenants.

## Decision

1. **Duplicate-Proof Monthly Royalty Settlement & Payment State Machine**:
   - Enforce a PostgreSQL partial unique index `ux_royalty_active_period ON royalty_invoices (store_id, period_ym) WHERE status <> 'VOIDED'` combined with `pg_advisory_xact_lock(77000 + storeId)` inside `POST /v1/stores/:storeId/royalties/settle`. Concurrent settlements return strictly `1×201 Created` and `N-1×409 Conflict`.
   - Protect `POST /v1/royalties/:id/pay`, `/dispute`, and `/void` with `SELECT ... FOR UPDATE`, preventing double payment (`409 Conflict`) and allowing HQ voids to unlock re-settlement cleanly. (`/pay` was replaced later, see [ADR-006](006-invoice-history-as-a-ledger.md).)
2. **Row-Locked Central Kitchen Supply Orders Linked to BOM Audits**:
   - Enforce `PENDING → DISPATCHED (HQ only) → DELIVERED` transitions via `SELECT ... FOR UPDATE` on `supply_orders`.
   - On `DELIVERED`, iterate sorted `supply_order_items` (`ORDER BY ingredient_id ASC`) and atomically increment `inventory_audits.received_qty` in the same transaction so BOM variance recalculates immediately without double-credit races.
3. **Tenant-Scoped Redpanda/Kafka + Live SSE**:
   - Publish 5 domain topics (`pos.recorded`, `audit.updated`, `shrinkage.alert`, `royalty.settled`, `supply.delivered`) tagged with `{ partnerId, storeId }` to Redpanda v24.2 via `kafkajs`.
   - Consumer persists consumed messages into `FORCE RLS`-protected `stream_events_log` AND broadcasts them through `SseEventService.publishToTenant`, delivering live frames strictly to matching `HQ` / `PARTNER` / `STORE` SSE subscribers.

## Amendment 2026-12-27: Months Close

- Only a month that has ended can be settled, and only HQ confirms a payment: the partner owes the money.
- While a month has an active invoice, sales and counts for it are refused. They take `pg_advisory_xact_lock_shared` on the key that the settlement locks exclusively. HQ reopens the month by voiding the invoice. A paid invoice is final, except one that an earlier release made before its month was over.
- `inventory_audits.received_qty` is written by deliveries only, into the month in which the delivery is confirmed. Crediting the month of the order would put goods behind a closing count that was already made.

## Superseded in Part

[ADR-003](003-separate-migrations-least-privilege-and-outbox.md) replaces the way events are sent and reach the live streams.

## Consequences

- Verified under 10-way concurrent royalty settlement, 10-way invoice payment, and 10-way supply delivery storms (`tests/stress.spec.ts`) with zero duplicate invoices, zero double payments, and exact single-credit stock accounting.
- Real Redpanda consumer-to-SSE delivery verified end-to-end with strict cross-partner non-leakage (`tests/integration.spec.ts` and `tests/chaincore.e2e.ts`).
