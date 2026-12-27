# ADR-001: PostgreSQL 16 Kernel FORCE RLS Bound to Cryptographic JWT Claims Across Pooled Connections

- **Status:** Accepted
- **Date:** 2026-12-25
- **Scope:** `apps/api/src/engines/auth.engine.ts`, `apps/api/src/db/rls.service.ts`, `apps/api/src/app.controller.ts`

## Context

In multi-tenant SaaS and franchise systems, relying purely on application-level `WHERE partner_id = $1` filters creates a permanent risk of cross-tenant data leakage whenever a single query, join, or CSV export omits a predicate. Furthermore, trusting client-supplied `X-Tenant-Role` headers lets any malicious caller elevate themselves to `HQ`.

## Decision

1. **Cryptographic Multi-Tenant Identity (PBKDF2-HMAC-SHA256 + HS256 JWT)**: Authenticate users against `users` and embed immutable `{ sub, email, role, partnerId, storeId }` claims in an HMAC-SHA256 signed JWT. Reject all unauthenticated or forged requests with `401 Unauthorized`; never read tenant scope from client headers.
2. **Non-Superuser Runtime Database Role (`chaincore_app`)**: Execute every runtime API query through a dedicated `pg.Pool` connected as `chaincore_app` with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`.
3. **7-Table `FORCE ROW LEVEL SECURITY` with Transaction-Scoped `SET LOCAL`**:
   - Guard `partners`, `stores`, `pos_sales`, `inventory_audits`, `royalty_invoices`, `supply_orders`, and `stream_events_log` with both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, enforcing `USING` (reads) and `WITH CHECK` (writes).
   - Wrap every tenant query in `RlsDbService.withTenant(ctx, fn)` which runs `BEGIN`, binds `set_config('app.tenant_role' / 'app.partner_id' / 'app.store_id', ..., true)` (`is_local = true`), executes application SQL with zero manual tenant `WHERE` predicates, and commits/rolls back before returning the connection to `appPool`.
   - Map PostgreSQL RLS write violations (`SQLSTATE 42501`) directly to HTTP `403 Forbidden`.

## Consequences

- Rows outside the tenant are refused inside the PostgreSQL kernel (`SQLSTATE 42501`), even if an application bug omits a check.
- **Amended 2026-12-27.** The policies check one column each, so a partner could write rows for a rival's store under its own `partner_id`, and a store could book its sales under a rival partner. Composite foreign keys `(store_id, partner_id) → stores (id, partner_id)` now make a mismatched pair impossible, and the API derives the partner from the store instead of the request. At the first start on an older database such rows are moved to the store's owner and logged for review.
- **Amended by [ADR-003](003-separate-migrations-least-privilege-and-outbox.md).** The API no longer has an owner connection, and `supply_order_items` and `event_outbox` are protected too.
- **Amended by [ADR-004](004-database-sessions-and-hq-administration.md).** The token no longer carries role and scope; they are read from the database on every request.
- Transaction-scoped `SET LOCAL` guarantees zero GUC state bleed when pooled connections are recycled across concurrent tenants (verified by 15-way mixed-tenant connection-pool storm in `tests/stress.spec.ts` with `0` leaks).
