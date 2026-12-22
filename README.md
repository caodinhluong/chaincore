# ChainCore — Hierarchical Multi-Tenant Franchise BOM, RLS Security & Royalty Platform

**ChainCore** is an enterprise F&B franchise operations engine built with **NestJS 11 (TypeScript)**, **PostgreSQL 16 Kernel Row-Level Security (RLS)**, **Redpanda (Kafka-compatible event streaming)**, and a **Next.js 15 Multi-Tenant Portal**.

Built for franchise networks with a strict 3-tier hierarchy (**Franchisor HQ → Regional Master Partners → Individual Branches**), ChainCore isolates tenant data at the **PostgreSQL kernel layer** using a dedicated `NOSUPERUSER` role (`chaincore_app`) and `FORCE ROW LEVEL SECURITY` policies, explodes menu POS sales through **HQ BOM recipes** to expose ingredient shrinkage/theft (`> +8%`) vs under-portioning (`< -8%`), computes contractual **Franchise Royalty + Marketing Fund + Compliance Rebate** settlements, and streams real-time alerts over **Redpanda/Kafka**.

---

## Core Engineering Highlights (Beyond CRUD)

1. **Unbypassable 3-Tier Hierarchical Multi-Tenancy via PostgreSQL RLS**
   - Every runtime query connects via `chaincore_app` (`NOSUPERUSER NOCREATEDB NOCREATEROLE`) wrapped in a transaction calling `set_config('app.tenant_role', ... , true)`, `set_config('app.partner_id', ..., true)`, and `set_config('app.store_id', ..., true)`.
   - `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` policies guard `partners`, `stores`, `pos_sales`, `inventory_audits`, and `royalty_invoices` for **both reads (`USING`) and writes (`WITH CHECK`)**:
     - `HQ` sees all 2 regional partners and 3 branches.
     - `PARTNER #1` sees strictly its own 2 branches (zero `WHERE` clause required in application SQL!).
     - `STORE #1` sees strictly itself; attempting to write a POS sale into rival `STORE #3` is rejected directly by PostgreSQL with **SQLSTATE `42501` (`403 Forbidden`)**.

2. **BOM (Bill of Materials) Recipe Explosion & Shrinkage Detection**
   - Explodes item-level POS volume through HQ standardized ingredient recipes (`bom_recipes`) to compute exact theoretical raw-material consumption, then reconciles against physical stock counts (`opening + received - closing = actual`).
   - Flags `SHRINKAGE_ALERT` (`> +8%` over-usage indicating spillage, theft, or unrecorded comps) and `UNDER_PORTION_ALERT` (`< -8%` skimping harming brand quality).

3. **Contractual Franchise Royalty & Brand Compliance Rebate Engine**
   - Caps deductible promo discounts at `10%` of gross sales to prevent royalty erosion.
   - Computes `6%` Royalty Fee (with minimum contractual floor), `2%` National Marketing Fund, and automatically awards a **`1.5%` Central Kitchen Compliance Rebate** ONLY when branch shrinkage stays within `<= 5%`!

4. **Redpanda (Kafka) Event Streaming Pipeline**
   - Publishes real domain events (`chaincore.pos.recorded`, `chaincore.shrinkage.alert`, `chaincore.royalty.settled`) to Redpanda via `kafkajs`, consumed asynchronously into the HQ Event Stream Audit Log.

---

## Architecture Overview

```mermaid
flowchart LR
    UI["Next.js 15 Multi-Tenant Portal (HQ / Partner / Store Switcher)"] -->|"X-Tenant-Role / Partner / Store"| API["NestJS 11 API"]
    API -->|"SET LOCAL app.tenant_role (chaincore_app NOSUPERUSER)"| PG[("PostgreSQL 16 FORCE RLS")]
    API --> BOM["BOM Recipe Explosion + Royalty Engine"]
    API -->|"kafkajs Producer"| RP[("Redpanda / Kafka Broker")]
    RP -->|"kafkajs Consumer"| API
```

See [docs/architecture.md](docs/architecture.md) for the complete RLS policy matrix, BOM variance formulas, and Kafka topic schemas.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Backend API** | NestJS 11, TypeScript, `pg`, `kafkajs` |
| **Database & Isolation** | PostgreSQL 16 (`FORCE ROW LEVEL SECURITY` + `NOSUPERUSER` app role) |
| **Event Streaming** | **Redpanda v24.2** (Kafka-compatible broker) |
| **Frontend Portal** | Next.js 15 App Router, React 19, TypeScript, Tailwind CSS v4, Lucide |
| **Testing & CI** | Vitest (BOM & Royalty unit tests), `tsc`, Next.js build, GitHub Actions |
| **Infrastructure** | Docker Compose (`postgres:5442`, `redpanda:19092`, `api:8087`, `web:3003`) |

---

## Quickstart (One Command)

```bash
cp .env.example .env
docker compose up --build
```

- **Multi-Tenant Franchise Console**: http://localhost:3003
- **NestJS API Health**: http://localhost:8087/health

---

## License

MIT
