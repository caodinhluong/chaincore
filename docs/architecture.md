# ChainCore Architecture — PostgreSQL RLS, BOM Variance & Redpanda Streaming

## 1. Defense-in-Depth Multi-Tenancy (PostgreSQL `FORCE ROW LEVEL SECURITY`)

Relying purely on application-level `WHERE store_id = $1` filters is fragile: a single missed predicate in a reporting endpoint leaks rival franchisees' revenue. ChainCore enforces tenant boundaries inside the PostgreSQL query planner itself:

1. **Role Separation**: Schema migrations run as `chaincore` (owner), while every API request executes under `chaincore_app` (`NOSUPERUSER`). Because superusers bypass RLS by default, connecting runtime pools exclusively as `chaincore_app` guarantees RLS can never be skipped.
2. **Transaction-Scoped Context**: `RlsDbService.withTenant` wraps every query in `BEGIN ... COMMIT` and binds session settings with `is_local = true` (`set_config('app.tenant_role', ..., true)`), preventing cross-request state bleeding across pooled connections!
3. **Read (`USING`) & Write (`WITH CHECK`) Enforcement**: Attempting to `INSERT` a POS sale referencing a rival store's `store_id` raises PostgreSQL `SQLSTATE 42501`, translated cleanly into HTTP `403 Forbidden`.

## 2. BOM Explosion & Shrinkage Formula

For each ingredient $i$ across all menu items $m$ sold in period $p$:

$$\text{Theoretical}_i = \sum_{m} Q^{\text{POS}}_m \cdot R_{m,i}, \qquad \text{Actual}_i = \text{Opening}_i + \text{Received}_i - \text{Closing}_i$$

$$\text{Variance\%}_i = \frac{\text{Actual}_i - \text{Theoretical}_i}{\text{Theoretical}_i} \times 100$$

- `> +8%`: `SHRINKAGE_ALERT` (emits `chaincore.shrinkage.alert` to Redpanda & disqualifies store from the `1.5%` brand compliance rebate).
- `< -8%`: `UNDER_PORTION_ALERT` (flags recipe skimping).

## 3. Redpanda Event Topics

| Topic | Trigger | Key |
| :--- | :--- | :--- |
| `chaincore.pos.recorded` | New store POS sale recorded | `store-{id}` |
| `chaincore.shrinkage.alert` | BOM audit detects `> +8%` ingredient loss | `store-{id}` |
| `chaincore.royalty.settled` | Monthly royalty invoice locked | `{invoiceCode}` |
