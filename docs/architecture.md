# ChainCore Architecture — PostgreSQL RLS, BOM Variance & Redpanda Streaming

## 1. Defense-in-Depth Multi-Tenancy (PostgreSQL `FORCE ROW LEVEL SECURITY`)

Relying purely on application-level `WHERE store_id = $1` filters is fragile: a single missed predicate in a reporting endpoint leaks rival franchisees' revenue. ChainCore enforces tenant boundaries inside the PostgreSQL query planner itself:

1. **Role Separation**: The `migrate` step runs as `chaincore` (owner) and exits. The API has one connection string, for `chaincore_app` (`NOSUPERUSER`), and refuses to start with a role that is a superuser, may bypass RLS or owns the tables.
2. **Transaction-Scoped Context**: `RlsDbService.withTenant` wraps every query in `BEGIN ... COMMIT` and binds session settings with `is_local = true` (`set_config('app.tenant_role', ..., true)`), preventing cross-request state bleeding across pooled connections!
3. **Read (`USING`) & Write (`WITH CHECK`) Enforcement**: A row outside the tenant raises PostgreSQL `SQLSTATE 42501`.
4. **One Owner per Store**: A policy sees only its own columns, so on its own it would let a partner write `(own partner_id, rival store_id)`. Composite foreign keys `(store_id, partner_id) → stores (id, partner_id)` on `pos_sales`, `inventory_audits`, `royalty_invoices` and `supply_orders` make that pair impossible (`23503`).
5. **The API Never Takes a Partner From the Request**: `requireStore` reads the store through RLS and uses its owner. A hidden store answers `404`, like one that does not exist.

6. **Few Rights**: Grants are per table and column. The API can move an invoice to another status but not change its amounts or its history, and it can delete nothing but sent outbox rows, sessions and plans for later months. It can write password hashes and never read them; sign-in and sessions use `SECURITY DEFINER` functions (`auth_*`), each for one account or session.

RLS trusts `app.tenant_role`, which the API sets from the account of the session. It protects against a forgotten filter, not against somebody who can run SQL as `chaincore_app`: they can call themselves HQ.

### Accounts and sessions

- The token holds an account id and a session id, signed and valid for 12 hours. `AuthService.require` reads the session and its account from the database on every request, so role, scope and state are always the current ones.
- A row in `sessions` is one sign-in. Sign-out deletes it; a new password deletes the others of the account; a reset, a change of role or scope and disabling delete all of them. Every 10 seconds each API instance closes the live streams whose session is gone.
- Sign-in opens a session only if the password hash it checked is still the current one. Whoever ends sessions locks the account first and its sessions second.
- `/v1/admin` is for HQ. Each change takes the advisory lock `76998` and checks again that the caller's session is open, so a request already on its way ends with the account that sent it. Nobody can disable the own account or change its role, so one HQ account always remains.
- `users` and `sessions` have RLS without `FORCE`: the functions run as the owner and must see every account. In `partners`, `stores`, `users` and `sessions` only HQ can write.
- An account that is enabled needs the scope of its role (`users_scope_check`). To delete a store or partner by SQL, disable or move its accounts first.
- The browser keeps the token in `localStorage` and sends it as a header, also for the live stream, which it reads with `fetch` because `EventSource` cannot send headers.

### The catalog

- `ingredients`, `menu_items`, `menu_item_prices` and `bom_recipes` are the same for everybody. Every role reads them, and policies let only HQ write them. They have RLS without `FORCE`, like `users`.
- Changes run like those of `/v1/admin`: under the advisory lock `76998`, after another look at the session.
- `invoice_analyses` follows its invoice: who may see the invoice sees the analysis, and only a settlement by HQ or the partner adds one.
- `invoice_entries` follows it too. HQ adds every kind of entry, a partner or store only a dispute, and a settlement its first one.

### Migrations

`apps/api/migrations/*.sql` run in name order, each in one transaction, under one advisory lock, and are recorded with a checksum in `schema_migrations`. A changed file is an error. `0001` and `0002` also accept a database that an earlier release created by itself. The API checks at start that every migration it knows is there.

## 2. BOM Explosion & Shrinkage Formula

For each ingredient $i$ across all menu items $m$ sold in period $p$:

$$\text{Theoretical}_i = \sum_{m} Q^{\text{POS}}_m \cdot R_{m,i}, \qquad \text{Actual}_i = \text{Opening}_i + \text{Received}_i - \text{Closing}_i$$

$$\text{Variance\%}_i = \frac{\text{Actual}_i - \text{Theoretical}_i}{\text{Theoretical}_i} \times 100$$

Each ingredient has an alert limit (`alert_pct`, by default 8) and a rebate limit (`rebate_pct`, by default 5).

- Above `+alert_pct`: `SHRINKAGE_ALERT` (emits `chaincore.shrinkage.alert` to Redpanda & disqualifies store from the `1.5%` brand compliance rebate).
- Below `-alert_pct`: `UNDER_PORTION_ALERT` (flags recipe skimping).
- No count for a recipe ingredient: `MISSING_AUDIT`. A delivery alone leaves `closing_qty` empty, which is not a count.
- Nothing sold but stock used up: `UNEXPECTED_USAGE` (also raises the alert).

A store is compliant only without any of these and with no ingredient above its rebate limit. Sales in a month without any recipe cannot be checked and earn no rebate either.

$R_{m,i}$ is the recipe of month $p$. An item that is not sold in $p$ does not make a store count its ingredients, unless the store has sales of it.

### Months

A period is a month `YYYY-MM` in Asia/Ho_Chi_Minh. The active (not `VOIDED`) invoice of a month closes it: sales and counts answer `409`. Everything that books into a month takes the shared advisory lock `77000 + storeId`, a settlement takes it exclusively, so a sale is either in the invoice or refused. A delivery is booked into the month in which it is confirmed, whatever month the order names.

Earlier releases could settle a month that was still running. HQ can void such an invoice like any other.

### Invoices and money

```
ISSUED or DISPUTED ── payments reach the amount due ──► PAID ── refund ──► ISSUED, or DISPUTED if the dispute was still open
ISSUED ── dispute ──► DISPUTED ── reject-dispute ──► ISSUED
ISSUED, DISPUTED or PAID with nothing received ── void ──► VOIDED
```

- `invoice_entries` is the history. The API role can add rows and not change them. The money received is the sum of the amounts; refunds are negative.
- Every step locks the invoice `FOR UPDATE`, then reads the sum, then writes the entry and the status. Payments and refunds name the last entry the sender knows, so a repeated request answers `409`.
- The trigger `check_invoice_status` refuses a status that does not agree with the money. `start_invoice_history` adds the first entry with the invoice.
- `due_on` is the business day of the settlement plus the `payment_term_days` of the partner. `overdue` is calculated when the invoices are read.

### Supply orders

```
PENDING ── dispatch (HQ) ──► DISPATCHED ── deliver ──► DELIVERED ── check (HQ, repeatable)
PENDING ── cancel ──► CANCELLED        DISPATCHED ── cancel (HQ) ──► CANCELLED
```

- `qty_received` is what the store confirmed, `qty_checked` what HQ found. The stock holds `COALESCE(qty_checked, qty_received)`; a check adds the difference to `inventory_audits.received_qty` in the month of the delivery.
- A settlement answers `409` while the month has a delivery with a shortage that HQ has not checked. A delivery that HQ confirms itself is checked.
- The trigger `check_supply_order` allows only these steps and only for these roles, and no `DELIVERED` without quantities. The policy `receive_dispatched_items` closes the lines after the delivery for everybody but HQ.

### Prices, recipes and months

`menu_item_prices` and `bom_recipes` have a column `effective_from`. The row with the latest month up to $p$ applies to $p$; 0 means not sold, or taken out. A sale takes the price of its own month, also when it is entered later. The trigger `keep_ended_months` lets the API write only the running month and later ones, and withdraw only later ones.

Costs, names, limits and rates have no month and apply to everything that is not settled. A settlement stores its analysis in `invoice_analyses`; the analysis and its CSV of a settled month come from there until the invoice is voided. Invoices of releases before this one have none and are calculated with today's costs and rates (`storedAtSettlement: false`).

## 3. Events

1. The transaction of a change also inserts its event into `event_outbox`. Both exist or neither.
2. After the commit, and every 2 seconds, a relay sends waiting events in order and deletes them once the broker has confirmed. An advisory lock lets one instance work at a time.
3. The consumer writes to `stream_events_log`. A copy (lost confirmation, restart) has a known `event_id` and is dropped. If the database fails, Kafka delivers again; a message that can never be stored is logged and skipped.
4. The insert sends `NOTIFY chaincore_events`. Every API instance listens, and passes the event to its own live streams within the tenant hierarchy. An instance that lost its connection catches up from the last id.

Without the broker, requests work as usual, events wait, and `/health` shows `redpandaConnected: false` and `eventsPending`. `KAFKA_DISABLED=true` writes events straight to the log. `KAFKA_TOPIC_PREFIX` lets several environments share a broker.

| Topic | Trigger | Key |
| :--- | :--- | :--- |
| `chaincore.pos.recorded` | New store POS sale recorded | `store-{id}` |
| `chaincore.audit.updated` | Stock count submitted | `store-{id}` |
| `chaincore.shrinkage.alert` | A submitted count shows shrinkage above the alert limit or unexplained loss | `store-{id}` |
| `chaincore.royalty.settled` | Royalty invoice changed; `action` is `ISSUED`, `PARTLY_PAID`, `PAID`, `REFUNDED`, `DISPUTED`, `DISPUTE_REJECTED` or `VOIDED` | `{invoiceCode}` |
| `chaincore.supply.updated` | Supply order changed; `action` is `CREATED`, `DISPATCHED`, `CANCELLED` or `CHECKED` | `{orderCode}` |
| `chaincore.supply.delivered` | Delivery confirmed | `{orderCode}` |
