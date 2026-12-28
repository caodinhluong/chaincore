# ChainCore v2.0 — Hierarchical Multi-Tenant Franchise BOM, PostgreSQL FORCE RLS & Royalty Platform

**ChainCore v2.0** is an enterprise F&B franchise operations platform built with **NestJS 11 (TypeScript)**, **PostgreSQL 16 Kernel `FORCE ROW LEVEL SECURITY` (`NOSUPERUSER` `chaincore_app`)**, **Redpanda v24.2 (Kafka-compatible event streaming)**, **Live Tenant-Scoped SSE**, and a **Next.js 15 App Router Multi-Tenant Portal**.

Built for franchise networks with a strict 3-tier hierarchy (**Franchisor HQ → Regional Master Partners → Individual Branches**), ChainCore binds the role and scope of a verified, revocable session (**PBKDF2-HMAC-SHA256 + HS256 JWT**) to PostgreSQL session GUCs (`SET LOCAL app.tenant_role / app.partner_id / app.store_id`) across **10 `FORCE RLS` tables**, explodes POS sales through standardized **HQ BOM recipes** to detect ingredient shrinkage (`> +8%`) vs under-portioning (`< -8%`), runs row-locked **Franchise Royalty Settlements** (`ISSUED → PAID | DISPUTED | VOIDED`) and **Central Kitchen Supply Orders** (`PENDING → DISPATCHED → DELIVERED`), and streams tenant-isolated events in real time over **Redpanda/Kafka + SSE**.

---

## Core Engineering Highlights (v2.0)

1. **Cryptographic Multi-Tenant JWT → PostgreSQL 16 Kernel `FORCE RLS` (10 Tables)**
   - Client headers (`X-Tenant-*`) are never trusted. The **HS256 JWT** only names a session; the API reads role and scope of its account on every request and binds them to transaction-local PostgreSQL GUCs (`set_config(..., true)`) on a dedicated `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` role (`chaincore_app`).
   - `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` policies guard **all 11 tenant tables** (`partners`, `stores`, `pos_sales`, `inventory_audits`, `royalty_invoices`, `invoice_entries`, `invoice_analyses`, `supply_orders`, `supply_order_items`, `event_outbox`, `stream_events_log`) for both reads (`USING`) and writes (`WITH CHECK`) with zero manual tenant `WHERE` predicates in application SQL.
   - Cross-tenant writes are impossible at two levels. The API takes the partner from the store row that RLS shows to the caller, so a hidden store answers **`404`** and a `partnerId` in the request is refused. Below it, PostgreSQL refuses rows outside the tenant (`SQLSTATE 42501`), and composite foreign keys `(store_id, partner_id) → stores` refuse a store under the wrong partner (`23503`).
   - The API holds no owner rights. A separate `migrate` step changes the schema; the API signs in as `chaincore_app`, whose grants cover only the columns it writes. It can never read a password hash, delete an invoice or change an amount, and it refuses to start with a stronger account.

2. **BOM Recipe Explosion, Live Shrinkage Remediation & Brand Compliance Rebates**
   - Explodes item-level POS volume through HQ BOM recipes (`bom_recipes`) to calculate theoretical raw-material consumption and reconciles against physical inventory audits (`opening + received - closing = actual`).
   - Stores submit updated physical audits (`PUT /v1/stores/:storeId/inventory-audits`) to remediate shrinkage or under-portioning in real time — automatically unlocking the **`1.5%` Central Kitchen Brand Compliance Rebate** once every ingredient is within its limit. HQ sets the limits per ingredient (by default an alert above `8%` and the rebate up to `5%`).
   - The rebate needs a **complete count**: a recipe ingredient without one is `MISSING_AUDIT`, stock that disappears without any sale is `UNEXPECTED_USAGE`, and both cost the rebate. Received quantities come only from confirmed deliveries; a count cannot change them.

3. **Row-Locked Royalty Settlement & Central Kitchen Supply Order Lifecycles**
   - **Duplicate-Proof Royalty Billing**: Partial unique index `ux_royalty_active_period` + `pg_advisory_xact_lock` guarantee strictly **1 active invoice per `(store_id, period_ym)`** (`409 Conflict` under concurrent storms), with `FOR UPDATE`-locked transitions and RFC 4180 formula-safe CSV exports.
   - **Money Is a Ledger**: Payments (also in parts), refunds, disputes, their rejection and voids are rows that are only added, each with who and when. An invoice is `PAID` when its entries add up to the amount due, and cannot be voided while money is held for it; a trigger enforces both. A repeated or outdated request is refused (`409`).
   - **Closed Months**: Only a month that has ended (Asia/Ho_Chi_Minh) can be settled. Its invoice closes it for sales and counts (`409`) until HQ voids the invoice; a delivery counts in the month in which it is confirmed. HQ or the partner settles, **only HQ records the money**. The payment term of the partner sets the due date.
   - **Central Kitchen Replenishment**: Stores order raw ingredients (smallest order per ingredient, by default `100`), HQ dispatches (`PENDING → DISPATCHED`), and `DELIVERED` locks the order `FOR UPDATE` to atomically credit `inventory_audits.received_qty` strictly once.
   - **Checked Deliveries**: Only what arrived goes into the stock. Reporting less than arrived could hide shrinkage and earn the rebate, so HQ checks every shortage before the month can be settled, and can correct a delivery until then. Orders can be cancelled with a reason; once they are on their way, only by HQ.

4. **Transactional Outbox, Redpanda (Kafka) + Live SSE Streaming**
   - Every change writes its event in the same transaction (`event_outbox`). A relay sends it to **Redpanda v24.2** via `kafkajs` afterwards (6 topics: `pos.recorded`, `audit.updated`, `shrinkage.alert`, `royalty.settled`, `supply.updated`, `supply.delivered`). A hung or stopped broker does not slow down a request; events wait and `/health` shows how many (`eventsPending`).
   - The consumer writes each event once into `FORCE RLS`-protected `stream_events_log` (unique `event_id`), and PostgreSQL `NOTIFY` tells every API instance, which pushes live **SSE** frames (`/v1/events/stream`) exclusively to authorized subscribers in the matching tenant hierarchy.

5. **Accounts and Sessions**
   - HQ manages partners, stores and accounts in the console. A new account or a reset gives a **temporary password** that is shown once and opens nothing but the form for a new one. Policies in PostgreSQL let only HQ write these tables.
   - A sign-out, a new password, a reset, a change of role and a disabled account end sessions **at the next request**; live streams of an ended session close within about 10 seconds. The token never appears in a URL.

6. **A Catalog That Counts by Month**
   - HQ manages ingredients, menu items, prices and recipes in the console. A price or a recipe line counts **from a month on**: a change can be planned up to 12 months ahead, and the database refuses to change what applied to a month that has ended.
   - A settlement stores its analysis, so a settled month keeps its numbers when costs, names or rates change.

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Next.js 15 Portal (AuthGate + 6 Tabs + Live SSE)"] -->|Bearer JWT| API["NestJS 11 API (TS)"]
    API -->|"SET LOCAL app.tenant_role/partner_id/store_id (chaincore_app NOSUPERUSER)"| PG[("PostgreSQL 16 FORCE RLS (10 Tables)")]
    API --> ENG["Pure Engines: BOM + Royalty + Supply + Auth + CSV"]
    MIG["migrate (runs once, owner)"] -->|"migrations/*.sql"| PG
    PG -->|"event_outbox -> relay (6 Topics)"| RP[("Redpanda v24.2 Broker")]
    RP -->|"kafkajs Consumer -> RLS stream_events_log"| PG
    PG -.->|"NOTIFY -> Tenant-Scoped SSE"| UI
```

Architecture Decision Records:
- [ADR-001: PostgreSQL 16 Kernel FORCE RLS Bound to Cryptographic JWT Claims](docs/adr/001-postgresql-force-rls-jwt-binding-and-pooled-isolation.md)
- [ADR-002: Row-Locked Royalty & Central Kitchen Supply Lifecycles with Redpanda + RLS SSE](docs/adr/002-row-locked-royalty-supply-lifecycle-and-redpanda-rls-streaming.md)
- [ADR-003: Separate Migrations, a Least-Privilege API Role and a Transactional Outbox](docs/adr/003-separate-migrations-least-privilege-and-outbox.md)
- [ADR-004: Sessions in the Database and HQ Administration](docs/adr/004-database-sessions-and-hq-administration.md)
- [ADR-005: A Catalog That Counts by Month, and Stored Analyses](docs/adr/005-catalog-by-month-and-stored-analyses.md)
- [ADR-006: The History of an Invoice as a Ledger](docs/adr/006-invoice-history-as-a-ledger.md)
- [ADR-007: Checked Deliveries and Limits per Ingredient](docs/adr/007-checked-deliveries-and-limits-per-ingredient.md)

---

## Demo Tenant Accounts (`make demo` only)

`make up` starts without any account. `make demo` adds the data and accounts below, for the running and the previous month. Their passwords are public, so never expose a demo on a public address. If a database from an earlier release still has them, the `migrate` step warns at every start.

Without demo data, create the first HQ account on the server. The command prints a temporary password; it also lets an HQ account back in that is disabled or has lost its password:

```bash
make admin EMAIL=you@example.com
```

Everything else about partners, stores and accounts is in the console under **Administration**. Ingredients, menu items, prices and recipes are under **Catalog**. Start with the ingredients: a store can sell an item from the month in which HQ adds it.

| Tier / Role | Email | Password | RLS Visibility & Authority |
| :--- | :--- | :--- | :--- |
| **Tier 1 — `HQ`** | `hq@chaincore.dev` | `HqAdmin@2026` | All 2 partners & 3 stores; Central Kitchen Dispatch, Payment Confirmation, Invoice Void, Administration, Catalog |
| **Tier 2 — `PARTNER #1`** | `saigon@chaincore.dev` | `Partner@2026` | Strictly Stores `#1` & `#2` (Saigon); Royalty Settle; Hanoi invisible |
| **Tier 2 — `PARTNER #2`** | `hanoi@chaincore.dev` | `Partner@2026` | Strictly Store `#3` (Hanoi); Saigon invisible |
| **Tier 3 — `STORE #1`** | `sgn01@chaincore.dev` | `Store@2026` | Strictly `STR-SGN-01`; POS, Audit, Supply Request/Deliver; cross-tenant writes blocked |
| **Tier 3 — `STORE #3`** | `han01@chaincore.dev` | `Store@2026` | Strictly `STR-HAN-01` |

---

## 5-Layer Automated Verification Suite

All 5 verification layers run cleanly against real **PostgreSQL 16**, real **Redpanda v24.2**, and real **headless Chromium**:

| Layer | Suite | Verified Result |
| :--- | :--- | :--- |
| **Layer 1: Backend Unit + Coverage** | `apps/api/src/engines/engines.spec.ts` | **20 / 20 PASSED**, **`99.32%` stmt coverage** across `src/engines/` |
| **Layer 2: Frontend Unit + Typecheck + Build** | `apps/web/src/lib/__tests__/*.test.ts` + `tsc --noEmit` + `next build` | **8 / 8 PASSED**, **0 TypeScript errors**, Next.js 15 standalone build (`123 kB` First Load JS) |
| **Layer 3: Real PG16 FORCE RLS + Redpanda Integration** | `apps/api/tests/integration.spec.ts`, `rules.spec.ts`, `migrate.spec.ts`, `outbox.spec.ts`, `accounts.spec.ts`, `catalog.spec.ts`, `payments.spec.ts`, `supply.spec.ts` | **57 / 57 PASSED** — 11 RLS tables, cross-tenant writes refused by API and database, rights of `chaincore_app`, closed months, deliveries, bad input, sign-in limit, upgrade of an older database, lost connections, a hanging broker, lost confirmations, two API instances, accounts from creation to first sale, revoked sessions and streams, HQ-only administration, prices and recipes by month, stored analyses, payments in parts, refunds, disputes and due dates, cancelled orders, short and corrected deliveries, limits per ingredient, BOM remediation + 1.5% rebate, royalty & supply lifecycles, CSV exports, RLS-scoped SSE |
| **Layer 4: Concurrency Race & Pooled-RLS Stress** | `apps/api/tests/stress.spec.ts` | **4 / 4 PASSED** — 10-way royalty settle (`1×201`, `9×409`), 10-way payment (`1×201`, `9×409`), 10-way delivery (`1×200`, `9×409`, exact stock `70000 → 75000`), 15-way mixed-tenant pool storm (`0` leaks), sales racing with a settlement |
| **Layer 5: Full-Stack Real Chromium E2E** | `apps/web/tests/chaincore.e2e.ts` | **5 / 5 PASSED** — JWT AuthGate + 3-tier FORCE RLS + cross-tenant write block, POS + BOM shrinkage remediation + Royalty settle & payment in two parts, Central Kitchen supply order with a short delivery, its correction and a cancelled order + Redpanda stream, partner + store + account set up by HQ, forced password change, session ended by HQ, a new item with recipe from the catalog to its first sale and its end |

---

## Quickstart (One Command)

```bash
make demo   # with demo data and one-click demo sign-in
make up     # the same without them
```

Both create `.env` with a private `JWT_SECRET` and `APP_DB_PASSWORD` on the first run, and replace the JWT secret that earlier releases published. The API does not start without a secret of at least 32 characters.

- **Multi-Tenant Franchise Console**: http://localhost:3003
- **NestJS API Health & RLS Proof**: http://localhost:8087/health

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `JWT_SECRET` | none, required | Signs the session tokens, which last 12 hours. A new value signs everybody out |
| `APP_DB_PASSWORD` | none, required | Password of the database role `chaincore_app`. The `migrate` step sets it, so a new value works after the next `make up` |
| `DEMO` | `false` | Demo data, demo accounts and their buttons on the sign-in page |
| `WEB_ORIGINS` | localhost with `WEB_PORT` (3003) | Web addresses that may call the API |
| `TRUSTED_PROXY_HOPS` | `0` | Reverse proxies in front of the API. The sign-in limit (5 per minute for an address and account, 30 for an address) needs the real client address |

Without Docker, run `npm run build && npm run migrate` in `apps/api` with `ADMIN_DATABASE_URL` and `APP_DATABASE_URL`, then `npm start` with `APP_DATABASE_URL` only. A schema change is a new file in `apps/api/migrations`; files that were applied must not change, and a new table needs its own `GRANT`.

Run test layers via `Makefile`. Layers 3 and 4 need PostgreSQL and Redpanda (`make up`) and create databases of their own:

```bash
make test-unit         # Layer 1: Pure engines unit tests + V8 coverage gate (>= 85%)
make test-web          # Layer 2: Web Vitest + tsc + Next.js 15 build
make test-integration  # Layer 3: Real PG16 FORCE RLS + Redpanda integration
make test-stress       # Layer 4: Concurrency race & pooled-RLS isolation stress
make test-e2e          # Layer 5: Playwright real Chromium E2E
```

---

## License

MIT
