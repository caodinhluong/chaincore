# ChainCore Architecture — PostgreSQL RLS, BOM Variance & Redpanda Streaming

## 1. Defense-in-Depth Multi-Tenancy (PostgreSQL `FORCE ROW LEVEL SECURITY`)

Relying purely on application-level `WHERE store_id = $1` filters is fragile: a single missed predicate in a reporting endpoint leaks rival franchisees' revenue. ChainCore enforces tenant boundaries inside the PostgreSQL query planner itself:

1. **Role Separation**: Schema migrations run as `chaincore` (owner), while every API request executes under `chaincore_app` (`NOSUPERUSER`). Because superusers bypass RLS by default, connecting runtime pools exclusively as `chaincore_app` guarantees RLS can never be skipped.
2. **Transaction-Scoped Context**: `RlsDbService.withTenant` wraps every query in `BEGIN ... COMMIT` and binds session settings with `is_local = true` (`set_config('app.tenant_role', ..., true)`), preventing cross-request state bleeding across pooled connections!
3. **Read (`USING`) & Write (`WITH CHECK`) Enforcement**: A row outside the tenant raises PostgreSQL `SQLSTATE 42501`.
4. **One Owner per Store**: A policy sees only its own columns, so on its own it would let a partner write `(own partner_id, rival store_id)`. Composite foreign keys `(store_id, partner_id) → stores (id, partner_id)` on `pos_sales`, `inventory_audits`, `royalty_invoices` and `supply_orders` make that pair impossible (`23503`).
5. **The API Never Takes a Partner From the Request**: `requireStore` reads the store through RLS and uses its owner. A hidden store answers `404`, like one that does not exist.

Sign-in, `/health`, the event log and the schema set-up still use the owner connection, outside RLS.

## 2. BOM Explosion & Shrinkage Formula

For each ingredient $i$ across all menu items $m$ sold in period $p$:

$$\text{Theoretical}_i = \sum_{m} Q^{\text{POS}}_m \cdot R_{m,i}, \qquad \text{Actual}_i = \text{Opening}_i + \text{Received}_i - \text{Closing}_i$$

$$\text{Variance\%}_i = \frac{\text{Actual}_i - \text{Theoretical}_i}{\text{Theoretical}_i} \times 100$$

- `> +8%`: `SHRINKAGE_ALERT` (emits `chaincore.shrinkage.alert` to Redpanda & disqualifies store from the `1.5%` brand compliance rebate).
- `< -8%`: `UNDER_PORTION_ALERT` (flags recipe skimping).
- No count for a recipe ingredient: `MISSING_AUDIT`. A delivery alone leaves `closing_qty` empty, which is not a count.
- Nothing sold but stock used up: `UNEXPECTED_USAGE` (also raises the alert).

A store is compliant only without any of these and with a peak variance of at most 5%.

### Months

A period is a month `YYYY-MM` in Asia/Ho_Chi_Minh. The active (not `VOIDED`) invoice of a month closes it: sales and counts answer `409`. Everything that books into a month takes the shared advisory lock `77000 + storeId`, a settlement takes it exclusively, so a sale is either in the invoice or refused. A delivery is booked into the month in which it is confirmed, whatever month the order names.

Earlier releases could settle a month that was still running. HQ may void such an invoice even when it is paid; otherwise a paid invoice is final.

## 3. Redpanda Event Topics

| Topic | Trigger | Key |
| :--- | :--- | :--- |
| `chaincore.pos.recorded` | New store POS sale recorded | `store-{id}` |
| `chaincore.audit.updated` | Stock count submitted | `store-{id}` |
| `chaincore.shrinkage.alert` | A submitted count shows `> +8%` or unexplained loss | `store-{id}` |
| `chaincore.royalty.settled` | Monthly royalty invoice issued or paid | `{invoiceCode}` |
| `chaincore.supply.delivered` | Delivery confirmed | `store-{id}` |
