# ChainCore v2.0 — Hierarchical Multi-Tenant Franchise BOM, PostgreSQL FORCE RLS & Royalty Platform

**ChainCore v2.0** is an enterprise F&B franchise operations platform built with **NestJS 11 (TypeScript)**, **PostgreSQL 16 Kernel `FORCE ROW LEVEL SECURITY` (`NOSUPERUSER` `chaincore_app`)**, **Redpanda v24.2 (Kafka-compatible event streaming)**, **Live Tenant-Scoped SSE**, and a **Next.js 15 App Router Multi-Tenant Portal**.

Built for franchise networks with a strict 3-tier hierarchy (**Franchisor HQ → Regional Master Partners → Individual Branches**), ChainCore binds verified **PBKDF2-HMAC-SHA256 + HS256 JWT** claims directly to PostgreSQL session GUCs (`SET LOCAL app.tenant_role / app.partner_id / app.store_id`) across **7 `FORCE RLS` tables**, explodes POS sales through standardized **HQ BOM recipes** to detect ingredient shrinkage (`> +8%`) vs under-portioning (`< -8%`), runs row-locked **Franchise Royalty Settlements** (`ISSUED → PAID | DISPUTED | VOIDED`) and **Central Kitchen Supply Orders** (`PENDING → DISPATCHED → DELIVERED`), and streams tenant-isolated events in real time over **Redpanda/Kafka + SSE**.

---

## Core Engineering Highlights (v2.0)

1. **Cryptographic Multi-Tenant JWT → PostgreSQL 16 Kernel `FORCE RLS` (7 Tables)**
   - Client headers (`X-Tenant-*`) are never trusted. Verified **HS256 JWT** claims bind transaction-local PostgreSQL GUCs (`set_config(..., true)`) on a dedicated `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` role (`chaincore_app`).
   - `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` policies guard **all 7 tenant tables** (`partners`, `stores`, `pos_sales`, `inventory_audits`, `royalty_invoices`, `supply_orders`, `stream_events_log`) for both reads (`USING`) and writes (`WITH CHECK`) with zero manual tenant `WHERE` predicates in application SQL.
   - Any cross-tenant write attempt (`POST /v1/pos-sales`, `PUT /v1/stores/:id/inventory-audits`, `POST /v1/supply-orders`) is rejected directly by PostgreSQL with **`SQLSTATE 42501` (`403 Forbidden`)**.

2. **BOM Recipe Explosion, Live Shrinkage Remediation & Brand Compliance Rebates**
   - Explodes item-level POS volume through HQ BOM recipes (`bom_recipes`) to calculate theoretical raw-material consumption and reconciles against physical inventory audits (`opening + received - closing = actual`).
   - Stores submit updated physical audits (`PUT /v1/stores/:storeId/inventory-audits`) to remediate shrinkage (`> +8%`) or under-portioning (`< -8%`) in real time — automatically unlocking the **`1.5%` Central Kitchen Brand Compliance Rebate** once peak shrinkage drops `<= 5%`.

3. **Row-Locked Royalty Settlement & Central Kitchen Supply Order Lifecycles**
   - **Duplicate-Proof Royalty Billing**: Partial unique index `ux_royalty_active_period` + `pg_advisory_xact_lock` guarantee strictly **1 active invoice per `(store_id, period_ym)`** (`409 Conflict` under concurrent storms), with `FOR UPDATE`-locked `ISSUED → PAID | DISPUTED | VOIDED` transitions and RFC 4180 formula-safe CSV exports.
   - **Central Kitchen Replenishment**: Stores order raw ingredients (`MOQ >= 100`), HQ dispatches (`PENDING → DISPATCHED`), and `DELIVERED` locks the order `FOR UPDATE` to atomically credit `inventory_audits.received_qty` strictly once.

4. **Tenant-Isolated Redpanda (Kafka) + Live SSE Streaming**
   - Publishes 5 real Kafka topics (`pos.recorded`, `audit.updated`, `shrinkage.alert`, `royalty.settled`, `supply.delivered`) via `kafkajs` to **Redpanda v24.2**.
   - Consumer persists events into `FORCE RLS`-protected `stream_events_log` (`partner_id`, `store_id`) and pushes live **SSE** frames (`/v1/events/stream`) exclusively to authorized subscribers in the matching tenant hierarchy.

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Next.js 15 Portal (AuthGate + 4 Tabs + Live SSE)"] -->|Bearer JWT| API["NestJS 11 API (TS)"]
    API -->|"SET LOCAL app.tenant_role/partner_id/store_id (chaincore_app NOSUPERUSER)"| PG[("PostgreSQL 16 FORCE RLS (7 Tables)")]
    API --> ENG["Pure Engines: BOM + Royalty + Supply + Auth + CSV"]
    API -->|"kafkajs Producer (5 Topics)"| RP[("Redpanda v24.2 Broker")]
    RP -->|"kafkajs Consumer -> RLS stream_events_log"| PG
    RP -.->|"Tenant-Scoped SSE Broadcast"| UI
```

Architecture Decision Records:
- [ADR-001: PostgreSQL 16 Kernel FORCE RLS Bound to Cryptographic JWT Claims](docs/adr/001-postgresql-force-rls-jwt-binding-and-pooled-isolation.md)
- [ADR-002: Row-Locked Royalty & Central Kitchen Supply Lifecycles with Redpanda + RLS SSE](docs/adr/002-row-locked-royalty-supply-lifecycle-and-redpanda-rls-streaming.md)

---

## Demo Tenant Accounts (Seeded Automatically)

| Tier / Role | Email | Password | RLS Visibility & Authority |
| :--- | :--- | :--- | :--- |
| **Tier 1 — `HQ`** | `hq@chaincore.dev` | `HqAdmin@2026` | All 2 partners & 3 stores; BOM editor, Central Kitchen Dispatch, Invoice Void |
| **Tier 2 — `PARTNER #1`** | `saigon@chaincore.dev` | `Partner@2026` | Strictly Stores `#1` & `#2` (Saigon); Royalty Settle & Pay; Hanoi invisible |
| **Tier 2 — `PARTNER #2`** | `hanoi@chaincore.dev` | `Partner@2026` | Strictly Store `#3` (Hanoi); Saigon invisible |
| **Tier 3 — `STORE #1`** | `sgn01@chaincore.dev` | `Store@2026` | Strictly `STR-SGN-01`; POS, Audit, Supply Request/Deliver; cross-tenant writes blocked (`SQLSTATE 42501`) |
| **Tier 3 — `STORE #3`** | `han01@chaincore.dev` | `Store@2026` | Strictly `STR-HAN-01` |

---

## 5-Layer Automated Verification Suite

All 5 verification layers run cleanly against real **PostgreSQL 16**, real **Redpanda v24.2**, and real **headless Chromium**:

| Layer | Suite | Verified Result |
| :--- | :--- | :--- |
| **Layer 1: Backend Unit + Coverage** | `apps/api/src/engines/engines.spec.ts` | **11 / 11 PASSED** (`1.02s`), **`97.87%` stmt coverage** across `src/engines/` (`bom` 100%, `csv` 100%, `royalty` 100%, `supply` 100%, `auth` 93.38%) |
| **Layer 2: Frontend Unit + Typecheck + Build** | `apps/web/src/lib/__tests__/chaincore.test.ts` + `tsc --noEmit` + `next build` | **3 / 3 PASSED** (`914ms`), **0 TypeScript errors**, Next.js 15 standalone build (`116 kB` First Load JS) |
| **Layer 3: Real PG16 FORCE RLS + Redpanda Integration** | `apps/api/tests/integration.spec.ts` | **4 / 4 PASSED** (`8.20s`) — 7 RLS policies, `NOSUPERUSER`/`NOBYPASSRLS`, `SQLSTATE 42501` blocks, BOM remediation + 1.5% rebate, royalty & supply lifecycles, CSV exports, real Redpanda + RLS-scoped SSE |
| **Layer 4: Concurrency Race & Pooled-RLS Stress** | `apps/api/tests/stress.spec.ts` | **3 / 3 PASSED** (`7.38s`) — 10-way royalty settle (`1×201`, `9×409`), 10-way pay + 10-way delivery (`1×200`, `9×409`, exact stock `70000 → 75000`), 15-way mixed-tenant pool storm (`0` leaks) |
| **Layer 5: Full-Stack Real Chromium E2E** | `apps/web/tests/chaincore.e2e.ts` | **3 / 3 PASSED** (`8.5s`) — JWT AuthGate + 3-tier FORCE RLS + `SQLSTATE 42501`, POS + BOM shrinkage remediation + Royalty settle & pay, Central Kitchen supply order + Redpanda stream |

---

## Quickstart (One Command)

```bash
cp .env.example .env
make up
```

- **Multi-Tenant Franchise Console**: http://localhost:3003
- **NestJS API Health & RLS Proof**: http://localhost:8087/health

Run test layers via `Makefile`:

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
