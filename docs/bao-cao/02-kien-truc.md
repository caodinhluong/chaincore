# 02 — Báo cáo kiến trúc ChainCore

> Phân tích tại commit `e5c162f`, ngày 2026-12-26. Đường dẫn tính từ gốc dự án `chaincore/`.
> Phần PostgreSQL/Redpanda trong báo cáo này dựa trên đọc mã; không có PostgreSQL hay Redpanda trên máy phân tích nên không chạy được các kịch bản runtime.

## 1. Sơ đồ ngữ cảnh

```mermaid
flowchart LR
    HQ["Giám đốc HQ"] --> WEB
    PT["Chủ master franchise"] --> WEB
    ST["Quản lý cửa hàng"] --> WEB
    WEB["ChainCore Web Console<br/>(Next.js, chạy trên trình duyệt)"] -->|"REST + Bearer JWT"| API["ChainCore API<br/>(NestJS)"]
    API -->|"SSE"| WEB
    API --> PG[("PostgreSQL 16")]
    API <--> RP[("Redpanda / Kafka")]
```

Không có tích hợp ngoài nào khác (không email, không cổng thanh toán, không POS thật). POS được nhập tay qua form hoặc gọi API.

## 2. Sơ đồ thành phần

```mermaid
flowchart TB
    subgraph Browser["Trình duyệt"]
        AG["AuthGate.tsx"]
        CC["ChainCoreConsole.tsx<br/>(4 tab, toàn bộ state)"]
        AL["lib/api.ts<br/>(fetch + localStorage)"]
        CC --> AL
        AG --> AL
    end
    subgraph Api["apps/api (1 process NestJS)"]
        CTL["AppController<br/>22 endpoint"]
        ENG["engines/*<br/>auth, bom, royalty, supply, csv (thuần)"]
        RLS["RlsDbService<br/>adminPool + appPool"]
        KFK["KafkaStreamService<br/>producer + consumer"]
        SSE["SseEventService<br/>Map client trong bộ nhớ"]
        CTL --> ENG
        CTL --> RLS
        CTL --> KFK
        CTL --> SSE
        KFK --> RLS
        KFK --> SSE
    end
    AL -->|"HTTP JSON"| CTL
    SSE -->|"text/event-stream"| CC
    RLS -->|"appPool: chaincore_app"| PG[("PostgreSQL")]
    RLS -->|"adminPool: chaincore (superuser)"| PG
    KFK <-->|"kafkajs"| RP[("Redpanda")]
```

## 3. Cấu trúc thư mục

```
chaincore/
├── .env.example               # 9 biến cho docker compose
├── .github/workflows/ci.yml   # 2 job: unit-and-build, fullstack-rls-redpanda-stress-e2e
├── Makefile                   # up/down/logs + 5 target test
├── docker-compose.yml         # postgres, redpanda, api, web
├── docs/
│   ├── architecture.md        # tài liệu v1 (đã lỗi thời một phần)
│   └── adr/001-*.md, 002-*.md
└── apps/
    ├── api/                   # NestJS, không dùng Nest CLI
    │   ├── src/
    │   │   ├── main.ts                # bootstrap, CORS *
    │   │   ├── app.module.ts          # 1 module, 1 controller, 3 provider
    │   │   ├── app.controller.ts      # 1.005 dòng: toàn bộ HTTP + SQL + điều phối
    │   │   ├── db/rls.service.ts      # 591 dòng: DDL, policy, seed, withTenant
    │   │   ├── engines/               # hàm thuần, không I/O
    │   │   │   ├── auth.engine.ts     # PBKDF2, JWT HS256 tự viết
    │   │   │   ├── bom.engine.ts      # BOM explosion + variance
    │   │   │   ├── royalty.engine.ts  # công thức royalty
    │   │   │   ├── supply.engine.ts   # định giá đơn + bảng chuyển trạng thái
    │   │   │   ├── csv.engine.ts      # CSV RFC 4180 + chống formula injection
    │   │   │   └── engines.spec.ts    # 11 unit test
    │   │   ├── kafka/kafka.service.ts # producer, consumer, fallback DB
    │   │   └── events/sse.service.ts  # quản lý kết nối SSE
    │   └── tests/
    │       ├── integration.spec.ts    # 4 test (cần PG + Redpanda)
    │       └── stress.spec.ts         # 3 test (cần PG + Redpanda)
    └── web/                   # Next.js App Router, 1 trang
        ├── src/app/{layout,page}.tsx, globals.css
        ├── src/components/AuthGate.tsx          # 166 dòng
        ├── src/components/ChainCoreConsole.tsx  # 1.170 dòng
        ├── src/lib/api.ts                       # 334 dòng: client API + kiểu
        ├── src/lib/chaincore-helpers.ts         # 41 dòng: helper thuần
        ├── src/lib/__tests__/chaincore.test.ts  # 3 unit test
        └── tests/chaincore.e2e.ts               # 3 test Playwright
```

Không có `package.json` ở gốc: hai ứng dụng là hai dự án npm độc lập, không workspace, không gói dùng chung. Kiểu dữ liệu API được khai báo lại bằng tay ở `apps/web/src/lib/api.ts:98-218`.

### Trách nhiệm từng module API

| File | Trách nhiệm | Ghi chú |
| :-- | :-- | :-- |
| `main.ts` | Tạo app, bật CORS `origin: '*'`, lắng nghe `0.0.0.0:API_PORT` | Không `ValidationPipe`, không `enableShutdownHooks`, không helmet |
| `app.controller.ts` | Xác thực token, kiểm tra vai trò, validate tay, viết SQL, gọi engine, publish Kafka, map lỗi PG | Không có tầng service/repository; không có Guard hay DTO |
| `db/rls.service.ts` | Tạo role, bảng, sequence, index, policy, GRANT mỗi lần khởi động; seed; `withTenant` | DDL nằm trong một hằng chuỗi 268 dòng (`:13-280`) |
| `engines/*.ts` | Logic miền thuần, không phụ thuộc Nest/PG | Phần duy nhất được đo coverage |
| `kafka/kafka.service.ts` | Tạo topic, producer, consumer; ghi `stream_events_log`; đẩy SSE | Có nhánh fallback ghi DB khi không kết nối được broker lúc khởi động |
| `events/sse.service.ts` | Giữ `Map<id, {tenant, res}>`, heartbeat 15 giây, lọc theo tenant | Trạng thái trong bộ nhớ của một process |

## 4. Mô hình dữ liệu vật lý

Toàn bộ schema nằm trong `apps/api/src/db/rls.service.ts:13-280` và được thực thi bằng `adminPool` **mỗi lần API khởi động** (`:308`) và mỗi lần `resetAndReseed` (`:380`). Không có công cụ migration, không có bảng phiên bản schema. Không dùng extension, không có trigger, không có view, không có function.

### 4.1 Bảng

| Bảng | Cột (kiểu, ràng buộc) | Khoá / index | RLS |
| :-- | :-- | :-- | :-: |
| `partners` (`:27-35`) | `id SERIAL PK`; `code TEXT UNIQUE NOT NULL`; `name`, `region TEXT NOT NULL`; `royalty_rate DOUBLE PRECISION NOT NULL DEFAULT 0.06`; `marketing_rate DOUBLE PRECISION NOT NULL DEFAULT 0.02`; `min_royalty_floor_vnd BIGINT NOT NULL DEFAULT 5000000` | PK, UNIQUE(code) | Có |
| `stores` (`:37-44`) | `id SERIAL PK`; `partner_id INT NOT NULL → partners ON DELETE CASCADE`; `code TEXT UNIQUE NOT NULL`; `name`, `city`, `manager_name TEXT NOT NULL` | PK, UNIQUE(code) | Có |
| `users` (`:46-55`) | `id SERIAL PK`; `email TEXT UNIQUE NOT NULL`; `display_name`, `password_hash TEXT NOT NULL`; `role TEXT CHECK IN (HQ, PARTNER, STORE)`; `partner_id → partners ON DELETE SET NULL`; `store_id → stores ON DELETE SET NULL`; `created_at TIMESTAMPTZ DEFAULT NOW()` | PK, UNIQUE(email) | **Không** |
| `ingredients` (`:57-63`) | `id SERIAL PK`; `code UNIQUE`; `name`, `unit TEXT`; `unit_cost_vnd INT NOT NULL` | PK, UNIQUE(code) | Không |
| `menu_items` (`:65-71`) | `id SERIAL PK`; `code UNIQUE`; `name`, `category TEXT`; `retail_price_vnd INT NOT NULL` | PK, UNIQUE(code) | Không |
| `bom_recipes` (`:73-78`) | `menu_item_id → menu_items CASCADE`; `ingredient_id → ingredients CASCADE`; `qty_per_unit DOUBLE PRECISION NOT NULL` | PK(menu_item_id, ingredient_id) | Không |
| `pos_sales` (`:80-90`) | `id SERIAL PK`; `partner_id → partners CASCADE`; `store_id → stores CASCADE`; `period_ym TEXT NOT NULL`; `menu_item_id → menu_items`; `qty_sold INT CHECK (> 0)`; `gross_vnd BIGINT NOT NULL`; `promo_discount_vnd BIGINT DEFAULT 0`; `recorded_at TIMESTAMPTZ DEFAULT NOW()` | Chỉ PK | Có |
| `inventory_audits` (`:92-103`) | `id SERIAL PK`; `partner_id`, `store_id` (FK CASCADE); `period_ym TEXT`; `ingredient_id → ingredients`; `opening_qty`, `received_qty`, `closing_qty DOUBLE PRECISION NOT NULL`; `audited_at TIMESTAMPTZ` | PK, UNIQUE(store_id, period_ym, ingredient_id) | Có |
| `royalty_invoices` (`:105-125`) | `id SERIAL PK`; `invoice_code TEXT UNIQUE`; `partner_id`, `store_id` (FK CASCADE); `period_ym`; `status TEXT DEFAULT 'ISSUED' CHECK IN (ISSUED, PAID, DISPUTED, VOIDED)`; `dispute_reason TEXT`; `settled_by TEXT DEFAULT 'hq@chaincore.dev'`; `paid_at TIMESTAMPTZ`; 7 cột tiền `BIGINT NOT NULL`; `brand_compliant BOOLEAN`; `max_shrinkage_pct DOUBLE PRECISION`; `settled_at TIMESTAMPTZ` | PK, UNIQUE(invoice_code), **unique index một phần** `ux_royalty_active_period (store_id, period_ym) WHERE status <> 'VOIDED'` (`:132-134`) | Có |
| `supply_orders` (`:136-149`) | `id SERIAL PK`; `order_code TEXT UNIQUE`; `partner_id`, `store_id` (FK CASCADE); `period_ym`; `status TEXT DEFAULT 'PENDING' CHECK IN (PENDING, DISPATCHED, DELIVERED, CANCELLED)`; `total_cost_vnd BIGINT`; `notes TEXT`; `created_by TEXT NOT NULL`; `created_at`, `dispatched_at`, `delivered_at TIMESTAMPTZ` | PK, UNIQUE(order_code) | Có |
| `supply_order_items` (`:151-158`) | `id SERIAL PK`; `supply_order_id → supply_orders CASCADE`; `ingredient_id → ingredients`; `qty_ordered DOUBLE PRECISION CHECK (> 0)`; `unit_cost_vnd INT`; `subtotal_vnd BIGINT` | Chỉ PK | **Không** |
| `stream_events_log` (`:160-169`) | `id SERIAL PK`; `topic`, `event_key TEXT NOT NULL`; `partner_id INT`, `store_id INT` (không FK); `payload_json JSONB NOT NULL`; `transport TEXT DEFAULT 'redpanda'`; `consumed_at TIMESTAMPTZ` | Chỉ PK | Có |

Sequence: `royalty_invoice_seq`, `supply_order_seq` (`:24-25`) dùng để sinh phần số của mã chứng từ.

"Migration" duy nhất là bốn lệnh `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` cho `royalty_invoices` (`:127-130`) và hai lệnh cho `stream_events_log` (`:171-172`), nhằm nâng cấp từ schema v1.

Nhận xét về mô hình vật lý:

- `partner_id` được **phi chuẩn hoá** vào `pos_sales`, `inventory_audits`, `royalty_invoices`, `supply_orders` để policy PARTNER lọc nhanh, nhưng **không có ràng buộc nào bảo đảm `partner_id` khớp với partner của `store_id`** (không có khoá ngoại ghép `(store_id, partner_id) → stores(id, partner_id)`). Đây là gốc rễ của lỗ hổng ghi chéo tenant (mục 7).
- Tỉ lệ phí và số lượng dùng `DOUBLE PRECISION`; tiền dùng `BIGINT` (đồng). Phép nhân tỉ lệ được làm tròn bằng `Math.round` trong engine.
- Thiếu index cho các truy vấn chính: `pos_sales (store_id, period_ym)` (dùng ở `app.controller.ts:96-99`), `supply_order_items (supply_order_id)` (`:767-773`, `:932-935`), và các cột `partner_id`/`store_id` mà policy RLS lọc trên mọi truy vấn.
- `period_ym` không có CHECK định dạng.

### 4.2 Row-Level Security

Bảy bảng được `ENABLE` và `FORCE ROW LEVEL SECURITY` (`rls.service.ts:175-194`). Mỗi bảng một policy không chỉ định lệnh (áp cho `ALL`) và không chỉ định role (áp cho mọi role).

| Policy | `USING` | `WITH CHECK` |
| :-- | :-- | :-- |
| `rls_partners` (`:196-202`) | HQ: tất cả; PARTNER: `id = app.partner_id`; STORE: `id = app.partner_id` | Không khai báo (PostgreSQL dùng lại `USING`) |
| `rls_stores` (`:204-210`) | HQ; PARTNER: `partner_id = app.partner_id`; STORE: `id = app.store_id` | Không khai báo |
| `rls_pos_sales`, `rls_inventory_audits`, `rls_royalty_invoices`, `rls_supply_orders`, `rls_stream_events_log` (`:212-275`) | HQ; PARTNER: `partner_id = app.partner_id`; STORE: `store_id = app.store_id` | Giống hệt `USING` |

Giá trị ngữ cảnh đọc bằng `current_setting('app.tenant_role', true)` và `NULLIF(current_setting('app.partner_id', true), '')::int`. Khi GUC chưa được đặt (hoặc là chuỗi rỗng sau khi transaction trước kết thúc), biểu thức cho kết quả `NULL`/`false`, tức **mặc định là từ chối**.

Quyền: `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO chaincore_app` (`:278`) — áp cho cả 12 bảng, kể cả `users`.

## 5. Danh mục API

Tất cả endpoint nằm trong `apps/api/src/app.controller.ts`. "Auth" = cần header `Authorization: Bearer <JWT>`. Lỗi 401 chung: thiếu token hoặc token sai/hết hạn (`:53-63`).

| # | Method + Path | Auth / vai trò | Request | Response thành công | Mã lỗi riêng | Dòng |
| :-: | :-- | :-- | :-- | :-- | :-- | :-: |
| 1 | `GET /health` | Công khai | — | `{status, version, database, rlsPoliciesActive, appRole, appRoleIsSuperuser, appRoleBypassRls, redpandaConnected, storesCount}` | — | 152 |
| 2 | `POST /v1/auth/login` | Công khai | `{email, password}` | 200 `{token, user}` | 400 thiếu trường; 401 sai thông tin | 179 |
| 3 | `GET /v1/auth/me` | Auth | — | `{user}` (lấy từ claims, không đọc DB) | — | 222 |
| 4 | `GET /v1/stores` | Auth | — | `{tenantContext, rlsProof, stores[]}` | — | 237 |
| 5 | `GET /v1/catalog` | Auth | — | `{menuItems[], ingredients[], bomRecipes[]}` | — | 263 |
| 6 | `PATCH /v1/catalog/bom` | HQ | `{menuItemId, ingredientId, qtyPerUnit}` | `{recipe}` | 403; 400; 404 | 282 |
| 7 | `GET /v1/stores/:storeId/bom-variance?period=` | Auth | `period` mặc định `2026-12` | `{store, period, audits[], explosion, royaltyPreview}` | 404 cửa hàng bị ẩn/không có; 400 `storeId` không phải số | 309 |
| 8 | `GET /v1/stores/:storeId/bom-variance/export.csv?period=` | Auth | như trên | `text/csv` | 404 | 320 |
| 9 | `POST /v1/pos-sales` | Auth | `{storeId, menuItemId, qtySold, partnerId?, periodYm?, promoDiscountVnd?}` | 201 `{sale, eventTransport}` | 400; 404 món không tồn tại; 403 (SQLSTATE 42501) | 340 |
| 10 | `PUT /v1/stores/:storeId/inventory-audits` | Auth | `{ingredientId, openingQty, receivedQty, closingQty, partnerId?, periodYm?}` | 200 `{audit, analysis, eventTransport}` | 400; 403 (42501); 404 | 409 |
| 11 | `POST /v1/stores/:storeId/royalties/settle?period=` | HQ, PARTNER | — | 201 `{invoice, eventTransport}` | 403; 404; 409 đã có hoá đơn active | 505 |
| 12 | `GET /v1/royalties` | Auth | — | `{tenantContext, invoices[]}` | — | 596 |
| 13 | `GET /v1/royalties/export.csv` | Auth | — | `text/csv` | — | 612 |
| 14 | `POST /v1/royalties/:id/pay` | HQ, PARTNER | — | 200 `{invoice, eventTransport}` | 403; 404; 409 sai trạng thái | 633 |
| 15 | `POST /v1/royalties/:id/dispute` | Auth (mọi vai trò) | `{reason}` ≥ 3 ký tự | 200 `{invoice}` | 400; 404; 409 | 682 |
| 16 | `POST /v1/royalties/:id/void` | HQ | — | 200 `{invoice}` | 403; 404; 409 | 718 |
| 17 | `GET /v1/supply-orders` | Auth | — | `{tenantContext, orders[{..., items[]}]}` | — | 751 |
| 18 | `POST /v1/supply-orders` | Auth | `{storeId, items[{ingredientId, qtyOrdered}], partnerId?, periodYm?, notes?}` | 201 `{order}` | 400 (MOQ, nguyên liệu lạ, số lượng sai); 403 (42501); 409 (23505) | 793 |
| 19 | `POST /v1/supply-orders/:id/dispatch` | HQ | — | 200 `{order}` | 403; 404; 409 | 874 |
| 20 | `POST /v1/supply-orders/:id/deliver` | Auth (mọi vai trò) | — | 200 `{order, creditedLines, eventTransport}` | 404; 409 | 908 |
| 21 | `GET /v1/events` | Auth | — | `{redpandaConnected, tenantContext, events[≤40]}` | — | 981 |
| 22 | `GET /v1/events/stream?token=` | Auth qua header **hoặc** query `token` | — | `text/event-stream`: `connected`, `chaincore_event`, comment keepalive | — | 996 |

Lỗi PostgreSQL chỉ được ánh xạ cho hai mã: `42501 → 403` và `23505 → 409` (`:73-84`), và chỉ ở các endpoint 9, 10, 11, 18. Mọi mã khác (ví dụ `23503` vi phạm khoá ngoại, `22P02` sai kiểu số) trả về 500.

Không có phân trang ở bất kỳ danh sách nào; `GET /v1/events` giới hạn cứng 40 dòng (`:989`). Không có OpenAPI/Swagger.

## 6. Các luồng kỹ thuật then chốt

### 6.1 Xác thực và gắn ngữ cảnh tenant

```mermaid
sequenceDiagram
    participant W as Web
    participant C as AppController
    participant A as auth.engine
    participant AP as adminPool (chaincore)
    participant PP as appPool (chaincore_app)
    W->>C: POST /v1/auth/login {email, password}
    C->>AP: SELECT ... FROM users WHERE LOWER(email) = $1
    C->>A: verifyPassword (PBKDF2 10000 vòng, timingSafeEqual)
    C->>A: signJwt {sub, email, displayName, role, partnerId, storeId, iat, exp +12h}
    C-->>W: {token, user}
    Note over W: lưu token vào localStorage
    W->>C: GET /v1/stores (Authorization Bearer)
    C->>A: verifyJwt (HMAC-SHA256, kiểm tra exp và role)
    C->>PP: BEGIN
    C->>PP: SELECT set_config('app.tenant_role', role, true), ... partner_id, store_id
    C->>PP: SELECT ... FROM stores JOIN partners (không WHERE tenant)
    C->>PP: COMMIT
    C-->>W: stores đã được RLS lọc
```

Điểm kỹ thuật quan trọng:

- JWT và băm mật khẩu **tự hiện thực bằng `node:crypto`** (`auth.engine.ts:27-134`), không dùng thư viện. `verifyJwt` luôn tính HMAC-SHA256 bất kể header `alg`, nên không bị tấn công `alg: none` (đã thử: trả `null`).
- Claims được tin hoàn toàn trong 12 giờ; `GET /v1/auth/me` không đọc lại DB (`app.controller.ts:222-235`). Đổi vai trò hoặc xoá user không có hiệu lực cho tới khi token hết hạn; không có cơ chế thu hồi.
- Bước đăng nhập dùng `adminPool` (superuser) vì bảng `users` không qua `withTenant` (`app.controller.ts:188`).

### 6.2 `withTenant` — ranh giới transaction và RLS

`RlsDbService.withTenant` (`rls.service.ts:324-351`): lấy một client từ `appPool`, `BEGIN`, một lệnh `SELECT set_config(..., true)` cho ba GUC, chạy callback, `COMMIT`; lỗi thì `ROLLBACK`; luôn `release`.

Đánh giá:

- `set_config(name, value, is_local = true)` tương đương `SET LOCAL`, chỉ có hiệu lực trong transaction hiện tại và nằm **sau `BEGIN`** → đúng. Khi kết nối quay lại pool, GUC đã hết hiệu lực; truy vấn tiếp theo trên kết nối đó nếu không đặt lại sẽ bị policy từ chối toàn bộ.
- Giá trị được truyền bằng tham số `$1..$3`, không nối chuỗi → không SQL injection vào GUC.
- Mọi truy vấn tới bảng có RLS trong controller đều đi qua `withTenant`. Hai chỗ dùng `appPool.query` trực tiếp (`app.controller.ts:266-274`, `:812-814`) chỉ đọc bảng không có RLS (`menu_items`, `ingredients`, `bom_recipes`).
- Kết luận về rò rỉ qua connection pool: **thiết kế đúng, không thấy đường rò ngữ cảnh giữa các request**.

### 6.3 Chốt royalty (giao dịch ghi quan trọng nhất)

Xem sơ đồ tại `01-nghiep-vu.md` mục 4.3. Thứ tự trong một transaction (`app.controller.ts:519-572`): advisory lock theo cửa hàng → đọc và tính toán → kiểm tra hoá đơn active → `nextval` → `INSERT`. Publish Kafka diễn ra **sau khi COMMIT** (`:574-588`).

### 6.4 Nhận hàng cung ứng

Xem `01-nghiep-vu.md` mục 4.4. Trong một transaction (`app.controller.ts:917-961`): `SELECT ... FOR UPDATE` đơn hàng → kiểm tra chuyển trạng thái → đọc các dòng hàng theo `ingredient_id` tăng dần → từng dòng `INSERT ... ON CONFLICT DO UPDATE SET received_qty = received_qty + EXCLUDED.received_qty` → `UPDATE` trạng thái.

### 6.5 Sự kiện: Kafka → log → SSE

```mermaid
sequenceDiagram
    participant C as AppController
    participant K as KafkaStreamService
    participant R as Redpanda
    participant AP as adminPool (superuser)
    participant S as SseEventService
    participant W as Web (EventSource)
    W->>C: GET /v1/events/stream?token=JWT
    C->>S: subscribe(tenant, res)
    S-->>W: event connected
    Note over C: transaction nghiệp vụ đã COMMIT
    C->>K: publish(topic, key, payload, scope)
    alt connected = true
        K->>R: producer.send
        R-->>K: eachMessage (consumer cùng process)
        K->>AP: INSERT stream_events_log (transport redpanda)
        K->>S: publishToTenant
    else không kết nối được lúc khởi động
        K->>AP: INSERT stream_events_log (transport local_fallback)
        K->>S: publishToTenant
    end
    S-->>W: event chaincore_event (nếu isAuthorized)
    W->>C: refreshAll (5 request GET)
```

API vừa là producer vừa là consumer của chính nó. Kafka ở đây đóng vai trò đường vòng giữa hai nửa của cùng một process; không có service thứ hai nào tiêu thụ.

## 7. Tính nhất quán và tương tranh

### 7.1 Cô lập tenant — kết luận theo từng câu hỏi

| Câu hỏi | Kết luận | Dẫn chứng |
| :-- | :-- | :-- |
| Role runtime có phải superuser/owner không? | `chaincore_app` được tạo `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` và không sở hữu bảng → chịu RLS. **Nhưng** process API còn giữ `adminPool` đăng nhập bằng `POSTGRES_USER` (superuser trong image `postgres` chính thức) và dùng nó lúc runtime cho: đăng nhập, `/health`, ghi `stream_events_log`, DDL khi khởi động. | `rls.service.ts:17-19`, `:296`, `:361`; `app.controller.ts:154`, `:159`, `:188` |
| `FORCE RLS` có tác dụng với `adminPool` không? | Không. Superuser luôn bỏ qua RLS kể cả khi bảng `FORCE`. Chú thích "FORCE ROW LEVEL SECURITY applies even to table owner" (`rls.service.ts:424`) đúng với owner thường nhưng không đúng với superuser; các lệnh `set_config('app.tenant_role', 'HQ', true)` trên `adminPool` là thừa trong cấu hình mặc định. | `rls.service.ts:364`, `:384`, `:425` |
| `SET LOCAL` có nằm trong transaction không? | Có. | `rls.service.ts:330-341` |
| Pool có rò ngữ cảnh tenant không? | Không thấy đường rò. Mặc định từ chối khi GUC trống. | Mục 6.2 |
| Đọc chéo tenant? | Bị chặn ở 7 bảng. Bảng `supply_order_items` và `users` **không có RLS**; hiện an toàn chỉ vì truy vấn ứng dụng lọc theo `supply_order_id` đã qua RLS. | `rls.service.ts:151-158`, `app.controller.ts:767-773` |
| Ghi chéo tenant? | **Không được chặn đầy đủ.** Policy `WITH CHECK` của PARTNER chỉ kiểm `partner_id`, của STORE chỉ kiểm `store_id`; không ai kiểm cặp `(partner_id, store_id)` có khớp nhau. Controller lại lấy `partner_id` từ body hoặc rơi về `tenant.partnerId ?? 1` khi cửa hàng bị RLS ẩn. | `rls.service.ts:219-223`; `app.controller.ts:369-373`, `:444-448`, `:833-837` |

Hệ quả của dòng cuối (chi tiết kịch bản ở `04-danh-gia-va-lo-trinh-nang-cap.md`, SEC-01 và SEC-02):

- PARTNER 1 gọi `POST /v1/pos-sales {storeId: 3, ...}`: tra `stores` id 3 bị ẩn → `partnerId` rơi về 1 → chèn `(partner_id = 1, store_id = 3)` → `WITH CHECK` của PARTNER đạt. HQ và STORE 3 sẽ thấy dòng này trong doanh số cửa hàng 3; PARTNER 2 thì không.
- STORE 1 gửi `{partnerId: 2, storeId: 1}`: `WITH CHECK` của STORE đạt. Dòng doanh số biến mất khỏi tầm nhìn của PARTNER 1 và sự kiện được gắn `partnerId = 2`.
- Test tích hợp chỉ thử trường hợp STORE 1 ghi vào `storeId: 3` (`integration.spec.ts:122-153`), nên không phát hiện hai trường hợp trên.

Giới hạn cố hữu của mô hình GUC: role `chaincore_app` tự gọi được `set_config('app.tenant_role', 'HQ', ...)`. RLS ở đây là lớp phòng thủ chống *quên điều kiện WHERE*, không phải lớp chống *SQL injection*. Hiện mọi truy vấn đều tham số hoá nên chưa có đường khai thác.

### 7.2 Ranh giới transaction và khoá

| Thao tác | Cơ chế | Đánh giá |
| :-- | :-- | :-- |
| Settle royalty | `pg_advisory_xact_lock(77000 + storeId)` + kiểm tra tường minh + unique index một phần | Đúng cho mục tiêu "1 hoá đơn active / (cửa hàng, kỳ)". Ở READ COMMITTED, câu `SELECT` sau khi lấy lock nhìn thấy hoá đơn đã commit. Unique index là lớp bảo vệ thứ hai. Lock lấy trước khi biết cửa hàng có nhìn thấy không; chờ lock không có timeout. |
| Pay / dispute / void | `SELECT ... FOR UPDATE` rồi kiểm tra trạng thái rồi `UPDATE` | Đúng; request thứ hai chờ, đọc lại trạng thái mới và nhận 409. |
| Dispatch / deliver | `SELECT ... FOR UPDATE` + `canTransitionSupplyOrder` | Đúng. Upsert `received_qty` cộng dồn nguyên tử; sắp theo `ingredient_id` để tránh deadlock giữa hai đơn cùng cửa hàng. |
| Upsert kiểm kê | Một câu `INSERT ... ON CONFLICT DO UPDATE` ghi đè tuyệt đối | **Kẽ hở**: không phối hợp với deliver. Deliver cộng 5.000 rồi một `PUT` mang `receivedQty` cũ sẽ ghi đè mất 5.000 (lost update ở mức nghiệp vụ). |
| Settle so với POS/kiểm kê | Không có khoá hay cờ đóng kỳ | **Kẽ hở**: POS ghi trong lúc hoặc sau khi settle không vào hoá đơn. |
| Sửa BOM | Một câu `UPDATE` | Không phiên bản; ảnh hưởng hồi tố mọi kỳ. |

Mức isolation: mặc định READ COMMITTED của PostgreSQL, không đặt ở đâu khác. Không đặt `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`.

### 7.3 Ghi kép DB + Kafka

Mọi lần phát sự kiện đều theo mẫu "COMMIT xong rồi `await kafka.publish`" (`app.controller.ts:388`, `:468`, `:484`, `:574`, `:665`, `:963`). Không có outbox.

- Process chết giữa COMMIT và publish → mất sự kiện.
- `producer.send` ném lỗi (broker rớt sau khi đã kết nối) → client nhận 500 dù dữ liệu đã ghi. Cờ `connected` chỉ được đặt lúc khởi động (`kafka.service.ts:96-100`) nên nhánh fallback không bao giờ được kích hoạt giữa chừng (`:125-131`). Với POS, người dùng thử lại sẽ tạo dòng doanh số trùng vì không có idempotency key.
- Consumer bắt mọi lỗi và chỉ ghi log (`kafka.service.ts:90-92`): lỗi ghi DB → sự kiện mất vĩnh viễn (offset vẫn tiến).
- Không khử trùng lặp: tiêu thụ lại sau rebalance sẽ chèn thêm dòng log.
- Chạy nhiều instance: cùng `groupId` thì mỗi sự kiện chỉ tới một instance → client SSE ở instance khác không nhận; khác `groupId` thì mỗi instance đều chèn một dòng log → trùng.

### 7.4 Idempotency

Không endpoint nào nhận idempotency key. Các thao tác chuyển trạng thái (pay, void, dispatch, deliver) tự nhiên idempotent ở mức "lần hai nhận 409". `POST /v1/pos-sales` và `POST /v1/supply-orders` không idempotent.

## 8. Bảo mật

| Hạng mục | Hiện trạng | Dẫn chứng |
| :-- | :-- | :-- |
| Xác thực | JWT HS256 tự viết, hạn 12 giờ, không refresh, không thu hồi | `auth.engine.ts:68-134` |
| Secret JWT | Có giá trị mặc định công khai trong mã và trong compose; thiếu biến môi trường thì API vẫn chạy với secret đó | `auth.engine.ts:19`, `:24`; `docker-compose.yml:58`; `.env.example:9` |
| Băm mật khẩu | PBKDF2-HMAC-SHA256, 10.000 vòng, salt 16 byte, so sánh hằng thời gian; chạy đồng bộ trên event loop | `auth.engine.ts:20`, `:27-52` |
| Chống dò mật khẩu | Không rate limit, không khoá tài khoản; email không tồn tại trả về ngay không băm (lộ qua thời gian phản hồi) | `app.controller.ts:192-198` |
| Phân quyền | Kiểm tra vai trò rải rác bằng `if` trong controller; không có Guard/decorator | `app.controller.ts:288`, `:512`, `:640`, `:725`, `:881` |
| Validate đầu vào | Thủ công từng endpoint; không DTO, không `ValidationPipe`; `periodYm`, `notes`, `reason` không giới hạn độ dài/định dạng | `main.ts`; `app.controller.ts:355`, `:430`, `:807` |
| SQL injection | Mọi truy vấn tham số hoá | Toàn bộ `app.controller.ts` |
| CORS | `origin: '*'` | `main.ts:7` |
| Header bảo mật, rate limit | Không có | `main.ts` |
| Token trên URL | SSE nhận JWT qua `?token=` vì `EventSource` không gửi được header → token nằm trong access log, lịch sử trình duyệt | `app.controller.ts:999-1002`; `apps/web/src/lib/api.ts:332-334` |
| SSE | Không kiểm tra lại hạn token sau khi mở; không giới hạn số kết nối | `sse.service.ts:17-44` |
| Lưu token phía client | `localStorage` | `apps/web/src/lib/api.ts:35-38` |
| Tài khoản mặc định | 5 tài khoản demo với mật khẩu công bố trong README và hard-code trong bundle web; được seed khi `AUTO_SEED` khác `false` (mặc định là bật) và **được tạo lại mỗi lần khởi động nếu bị xoá** | `rls.service.ts:309-311`, `:414-419`, `:531-589`; `AuthGate.tsx:11-56` |
| Bí mật DB | Mật khẩu `chaincore_app` hard-code trong DDL và compose; process API giữ thông tin đăng nhập superuser | `rls.service.ts:17`; `docker-compose.yml:54-55` |
| Bề mặt công khai | `/health` không cần token, trả về tên role, số policy, số cửa hàng | `app.controller.ts:152-177` |
| Header phản hồi | `Content-Disposition` chèn trực tiếp tham số `period` | `app.controller.ts:333-336` |
| CSV | Có chống formula injection | `csv.engine.ts:3-16` |

## 9. Kiến trúc frontend

- **Một route** (`/`), `page.tsx` render `ChainCoreConsole` — một client component 1.170 dòng chứa toàn bộ: 4 tab, ~25 `useState`, 12 handler, toàn bộ JSX. `AuthGate` là component thứ hai. Không có thư mục component con, không có custom hook.
- **State**: toàn bộ là `useState` cục bộ; không Context, không thư viện state, không thư viện data-fetching. `refreshAll` gọi song song 5 API và dùng `refreshSeqRef` để bỏ kết quả cũ (`ChainCoreConsole.tsx:113-151`).
- **Gọi API**: `lib/api.ts` bọc `fetch`, tự đọc token từ `localStorage` mỗi lần gọi (`:45-70`). `NEXT_PUBLIC_API_URL` được nhúng lúc build.
- **Realtime**: `EventSource` tới `/v1/events/stream?token=`; mỗi sự kiện kích hoạt `refreshAll` sau 150 ms (`:153-179`). Bảng BOM của cửa hàng đang chọn không nằm trong `refreshAll` nên không tự cập nhật khi người khác ghi POS.
- **Xử lý lỗi**: mọi lỗi hiện ở một banner dùng chung. Lỗi 401 giữa phiên không tự đăng xuất (chỉ kiểm tra token lúc tải trang, `:98-111`). `EventSource` tự kết nối lại vô hạn với token đã hết hạn.
- **Giá trị hard-code**: nhãn "Royalty (6%)", "Marketing (2%)" (`:778`, `:784`) trong khi tỉ lệ nằm ở bảng `partners`; form kiểm kê khởi tạo sẵn số của trân châu cửa hàng 1 (`:75-78`); lý do khiếu nại cố định (`:329`); kỳ `2026-12` (`lib/api.ts:225`, `:261`).
- **Form kiểm kê** chỉ có ô "Closing Qty"; `openingQty` và `receivedQty` lấy từ state được nạp khi đổi cửa hàng/nguyên liệu (`:185-198`) và không được nạp lại sau khi nhận hàng (`:389-402`).
- Nút "Test Cross-Tenant RLS Block" khi đăng nhập HQ sẽ **ghi thật** 5 đơn vị POS vào cửa hàng 3 (`:214-226`).
- Không có i18n (`lang="en"`), không kiểm thử component.

## 10. Triển khai và vận hành

| Thành phần | Cấu hình | Nhận xét |
| :-- | :-- | :-- |
| `postgres` | `postgres:16-alpine`, cổng host `5442`, volume `chaincore_pgdata`, healthcheck `pg_isready` | Mở cổng DB ra host với mật khẩu mặc định |
| `redpanda` | `redpanda:v24.2.10`, 1 core, 512 MB, cổng ngoài `19092`, healthcheck `rpk cluster health` | Không có volume → mất dữ liệu topic khi tạo lại container |
| `api` | Build từ `apps/api/Dockerfile`, chờ postgres và redpanda healthy, healthcheck gọi `/health` | Image runtime chứa cả devDependencies (`Dockerfile:13`), dùng `npm install` thay vì `npm ci` (`:4`), chạy bằng root; unit test chạy trong lúc build (`:6`) |
| `web` | Next standalone, build-arg `NEXT_PUBLIC_API_URL`, chờ api healthy | Đổi URL API phải build lại |

- **Khởi động API**: chờ PostgreSQL tối đa 20 giây (`rls.service.ts:297-306`) → chạy toàn bộ DDL (gồm `DROP POLICY`/`CREATE POLICY` cho 7 bảng, cần khoá `ACCESS EXCLUSIVE`) → seed → mở `appPool` → Kafka (thất bại thì chuyển fallback, không dừng).
- **Tắt**: `main.ts` không gọi `enableShutdownHooks()` nên các `onModuleDestroy` (đóng pool, ngắt consumer, kết thúc SSE) không chạy khi nhận SIGTERM.
- **Logging**: `Logger` mặc định của Nest và `console.log`; không có log có cấu trúc, không request id, không access log.
- **Observability**: không metrics, không tracing. `/health` kiểm DB và báo trạng thái Kafka nhưng luôn trả `status: 'ok'` kể cả khi Kafka không kết nối.
- **`make down`** chạy `docker compose down -v` (`Makefile:7`) → xoá luôn volume dữ liệu.
- **Test tích hợp/stress** gọi `resetAndReseed()` (`TRUNCATE` 12 bảng) trên chính database trong `ADMIN_DATABASE_URL`, mặc định là database dev ở cổng 5442.
- **CI**: xem `03-cong-nghe.md` mục 6.

## 11. Đánh giá các quyết định kiến trúc

| Quyết định | Được | Mất / rủi ro | Đánh giá |
| :-- | :-- | :-- | :-- |
| **ADR-001**: RLS + GUC gắn từ JWT, role runtime không superuser | Lọc đọc không phụ thuộc lập trình viên nhớ viết `WHERE`; mặc định từ chối; transaction-local nên an toàn với pool | Thêm 2 round-trip (`BEGIN`, `set_config`) mỗi request; policy lặp lại 7 lần; khó dùng với PgBouncer transaction mode nếu sau này tách câu lệnh | Hướng đi đúng và được hiện thực đúng ở phía **đọc**. ADR tuyên bố "mọi truy vấn runtime qua `chaincore_app`" là chưa đúng (còn `adminPool`). Phía **ghi** bị hổng do `partner_id` phi chuẩn hoá — ADR không đề cập. |
| **ADR-002 phần 1–2**: advisory lock + unique index một phần; `FOR UPDATE` cho chuyển trạng thái | Đơn giản, đúng, có hai lớp bảo vệ | Advisory lock theo `storeId` cộng hằng số 77000 có thể đụng khoá khác nếu sau này thêm | Tốt. Thiếu phần "đóng kỳ" nên bất biến tài chính mới chỉ đúng tại thời điểm chốt. |
| **ADR-002 phần 3**: Kafka + SSE | Minh hoạ được pipeline sự kiện | Ghi kép không outbox; consumer nuốt lỗi; SSE trong bộ nhớ không mở rộng ngang; thêm một hạ tầng nặng cho hệ thống một process | Với kiến trúc hiện tại (producer = consumer), Kafka chưa mang lại giá trị kỹ thuật ngoài trình diễn; `LISTEN/NOTIFY` hoặc outbox + polling đạt cùng kết quả với ít rủi ro hơn. Nếu giữ Kafka thì cần outbox và consumer idempotent. |
| Engine thuần tách khỏi I/O | Dễ test, coverage cao | — | Quyết định tốt nhất của mã nguồn. |
| Một controller chứa tất cả, SQL nội tuyến | Đọc một file là hiểu | 1.005 dòng; không tái sử dụng; không test đơn vị được phần điều phối | Cần tách khi mở rộng. |
| DDL chạy lúc khởi động | Không cần bước migrate | Cần quyền superuser trong process runtime; không quản lý được thay đổi schema; khoá bảng mỗi lần deploy | Nên thay bằng migration tách rời. |
| Tự viết JWT/PBKDF2 | Không phụ thuộc thư viện | Tự gánh rủi ro mật mã; tham số PBKDF2 thấp | Chấp nhận được cho mục đích minh hoạ; nên thay khi hướng tới dùng thật. |
| Hai app npm độc lập | Đơn giản | Trùng kiểu dữ liệu, không chia sẻ hằng số | Chấp nhận được ở quy mô này. |
