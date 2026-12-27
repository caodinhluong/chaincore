# 01 — Báo cáo nghiệp vụ ChainCore

> Phân tích tại commit `e5c162f`, ngày 2026-12-26. Mọi nhận định dưới đây dựa trên mã nguồn đã đọc; đường dẫn tính từ gốc dự án `chaincore/`.
> Các con số ví dụ trong mục 6 đã được kiểm lại bằng cách chạy trực tiếp các engine thuần (`bom.engine`, `royalty.engine`) với dữ liệu seed.

## 1. Bối cảnh và bài toán

ChainCore mô phỏng hệ thống vận hành cho **một chuỗi F&B nhượng quyền (trà sữa)** có ba tầng: Franchisor HQ → Regional Master Partner → cửa hàng. Bài toán nghiệp vụ gồm bốn mảng:

1. **Kiểm soát thất thoát nguyên liệu**: bên nhượng quyền ban hành định mức (BOM) cho từng món. Từ số lượng bán ra (POS), hệ thống tính lượng nguyên liệu *lẽ ra* phải tiêu hao, so với lượng *thực tế* tiêu hao suy ra từ kiểm kê (tồn đầu + nhập − tồn cuối). Lệch dương lớn là thất thoát/hao hụt; lệch âm lớn là pha thiếu định lượng.
2. **Tính và thu phí nhượng quyền (royalty)** hàng tháng trên doanh thu thuần của từng cửa hàng, cộng quỹ marketing, trừ khoản thưởng tuân thủ thương hiệu.
3. **Cung ứng nguyên liệu từ bếp trung tâm** (Central Kitchen) tới cửa hàng: đặt hàng → HQ xuất kho → cửa hàng xác nhận nhận hàng → cộng vào lượng "nhập trong kỳ" của kiểm kê.
4. **Cô lập dữ liệu giữa các đối tác**: partner Sài Gòn không được thấy doanh thu, hoá đơn, đơn hàng của partner Hà Nội.

**Người dùng mục tiêu** (theo `apps/api/src/db/rls.service.ts:531-580` và `apps/web/src/components/AuthGate.tsx:11-52`): giám đốc HQ, chủ master franchise vùng, quản lý cửa hàng.

**Lưu ý về phạm vi "multi-tenant"**: hệ thống chỉ phục vụ **một thương hiệu/franchisor duy nhất**. "Tenant" ở đây là partner và cửa hàng *bên trong* một chuỗi; vai trò `HQ` không gắn với tenant nào và nhìn thấy toàn bộ (`rls.service.ts:199`). Không có khái niệm brand/organization để chạy nhiều chuỗi trên cùng một cài đặt.

## 2. Vai trò và ma trận quyền (theo đúng mã)

Ba vai trò được định nghĩa tại `apps/api/src/engines/auth.engine.ts:3` và ràng buộc CHECK ở `rls.service.ts:51`.

| Vai trò | Gắn với | Phạm vi dữ liệu (RLS) |
| :-- | :-- | :-- |
| `HQ` | không có `partner_id`, `store_id` | Tất cả hàng của 7 bảng có RLS |
| `PARTNER` | `partner_id` | Hàng có `partner_id` trùng (bảng `stores`: `partner_id`; bảng `partners`: `id`) |
| `STORE` | `partner_id` + `store_id` | Hàng có `store_id` trùng (bảng `partners`: `id = partner_id` của mình) |

Ma trận hành động × vai trò. "RLS" nghĩa là không có kiểm tra vai trò ở tầng ứng dụng, chỉ bị giới hạn bởi policy của PostgreSQL.

| Hành động (endpoint) | Chưa đăng nhập | STORE | PARTNER | HQ | Nơi kiểm tra |
| :-- | :-: | :-: | :-: | :-: | :-- |
| `GET /health` | ✔ | ✔ | ✔ | ✔ | Không yêu cầu token (`app.controller.ts:152`) |
| `POST /v1/auth/login` | ✔ | ✔ | ✔ | ✔ | `app.controller.ts:179` |
| `GET /v1/auth/me` | ✘ 401 | ✔ | ✔ | ✔ | `requireAuth` (`app.controller.ts:53`) |
| Xem cửa hàng `GET /v1/stores` | ✘ | 1 cửa hàng | cửa hàng của partner | tất cả | RLS |
| Xem catalog/BOM `GET /v1/catalog` | ✘ | ✔ | ✔ | ✔ | Chỉ cần token; dữ liệu dùng chung |
| Sửa định mức `PATCH /v1/catalog/bom` | ✘ | ✘ 403 | ✘ 403 | ✔ | `isHqRole` (`app.controller.ts:288`) |
| Xem BOM variance + CSV | ✘ | cửa hàng mình | cửa hàng của partner | tất cả | RLS → 404 nếu cửa hàng bị ẩn (`:92-94`) |
| Ghi POS `POST /v1/pos-sales` | ✘ | ✔ | ✔ | ✔ | RLS `WITH CHECK` (xem SEC-01/02 ở báo cáo 04) |
| Nộp kiểm kê `PUT /v1/stores/:id/inventory-audits` | ✘ | ✔ | ✔ | ✔ | RLS `WITH CHECK` |
| Chốt royalty `POST /v1/stores/:id/royalties/settle` | ✘ | ✘ 403 | ✔ | ✔ | `canSettleOrPayRoyalty` (`:512`) |
| Xem hoá đơn + CSV | ✘ | của cửa hàng | của partner | tất cả | RLS |
| Đánh dấu đã trả `POST /v1/royalties/:id/pay` | ✘ | ✘ 403 | ✔ | ✔ | `:640` |
| Khiếu nại `POST /v1/royalties/:id/dispute` | ✘ | ✔ | ✔ | ✔ | **Không kiểm tra vai trò** (`:689-693`), chỉ RLS |
| Huỷ hoá đơn `POST /v1/royalties/:id/void` | ✘ | ✘ 403 | ✘ 403 | ✔ | `:725` |
| Xem đơn cung ứng | ✘ | của cửa hàng | của partner | tất cả | RLS |
| Tạo đơn cung ứng `POST /v1/supply-orders` | ✘ | ✔ | ✔ | ✔ | RLS `WITH CHECK` |
| Xuất kho `POST /v1/supply-orders/:id/dispatch` | ✘ | ✘ 403 | ✘ 403 | ✔ | `:881` |
| Xác nhận nhận hàng `POST /v1/supply-orders/:id/deliver` | ✘ | ✔ | ✔ | ✔ | **Không kiểm tra vai trò** (`:914-915`), chỉ RLS |
| Xem log sự kiện / SSE | ✘ | theo `store_id` | theo `partner_id` | tất cả | RLS (`:987`) / lọc trong bộ nhớ (`sse.service.ts:53-59`) |

Nhận xét nghiệp vụ về ma trận:

- **PARTNER vừa là bên nợ vừa tự xác nhận đã trả**: partner được phép chốt royalty cho cửa hàng của chính mình và tự bấm "Mark Paid" (`auth.engine.ts:148-150`). Không có bước HQ xác nhận tiền đã về. Đây là vi phạm nguyên tắc tách nhiệm vụ (segregation of duties) trong công nợ.
- HQ có thể vừa xuất kho vừa tự xác nhận nhận hàng thay cửa hàng.
- Không có vai trò kế toán, kiểm toán, hay nhân viên bếp trung tâm; không có quản trị người dùng (không endpoint tạo/sửa user, partner, store).

## 3. Mô hình miền

### 3.1 Sơ đồ quan hệ thực thể

```mermaid
erDiagram
    PARTNERS ||--o{ STORES : "sở hữu"
    PARTNERS ||--o{ USERS : "partner_id"
    STORES ||--o{ USERS : "store_id"
    MENU_ITEMS ||--o{ BOM_RECIPES : "định mức"
    INGREDIENTS ||--o{ BOM_RECIPES : "thành phần"
    STORES ||--o{ POS_SALES : "bán"
    MENU_ITEMS ||--o{ POS_SALES : "món"
    STORES ||--o{ INVENTORY_AUDITS : "kiểm kê"
    INGREDIENTS ||--o{ INVENTORY_AUDITS : "nguyên liệu"
    STORES ||--o{ ROYALTY_INVOICES : "bị tính phí"
    STORES ||--o{ SUPPLY_ORDERS : "đặt hàng"
    SUPPLY_ORDERS ||--|{ SUPPLY_ORDER_ITEMS : "gồm"
    INGREDIENTS ||--o{ SUPPLY_ORDER_ITEMS : "nguyên liệu"

    PARTNERS {
        int id PK
        text code UK
        float royalty_rate "mặc định 0.06"
        float marketing_rate "mặc định 0.02"
        bigint min_royalty_floor_vnd "mặc định 5000000"
    }
    STORES {
        int id PK
        int partner_id FK
        text code UK
        text manager_name
    }
    USERS {
        int id PK
        text email UK
        text role "HQ PARTNER STORE"
        int partner_id FK
        int store_id FK
    }
    BOM_RECIPES {
        int menu_item_id PK
        int ingredient_id PK
        float qty_per_unit
    }
    POS_SALES {
        int id PK
        int partner_id FK
        int store_id FK
        text period_ym
        int qty_sold
        bigint gross_vnd
        bigint promo_discount_vnd
    }
    INVENTORY_AUDITS {
        int id PK
        int store_id FK
        text period_ym
        int ingredient_id FK
        float opening_qty
        float received_qty
        float closing_qty
    }
    ROYALTY_INVOICES {
        int id PK
        text invoice_code UK
        int store_id FK
        text period_ym
        text status
        bigint total_due_vnd
        boolean brand_compliant
    }
    SUPPLY_ORDERS {
        int id PK
        text order_code UK
        int store_id FK
        text period_ym
        text status
        bigint total_cost_vnd
    }
    SUPPLY_ORDER_ITEMS {
        int id PK
        int supply_order_id FK
        int ingredient_id FK
        float qty_ordered
        int unit_cost_vnd
    }
```

Bảng `stream_events_log` (nhật ký sự kiện) không có khoá ngoại nên không vẽ vào sơ đồ.

### 3.2 Thuật ngữ

| Thuật ngữ | Ý nghĩa trong dự án | Nơi định nghĩa |
| :-- | :-- | :-- |
| BOM (Bill of Materials) | Định mức nguyên liệu cho 1 đơn vị món (`qty_per_unit`), do HQ ban hành, dùng chung toàn chuỗi | `rls.service.ts:73-78` |
| BOM explosion | Nhân số lượng bán của từng món với định mức để ra tiêu hao lý thuyết theo nguyên liệu | `bom.engine.ts:56-77` |
| Theoretical consumed | Tiêu hao lý thuyết = Σ (số bán × định mức) | `bom.engine.ts:75` |
| Actual consumed | Tiêu hao thực tế = tồn đầu + nhập − tồn cuối | `bom.engine.ts:93-95` |
| Shrinkage | Thực tế vượt lý thuyết (thất thoát, hao hụt, đổ bỏ, trộm) | `bom.engine.ts:109` |
| Under-portioning | Thực tế thấp hơn lý thuyết (pha thiếu định lượng) | `bom.engine.ts:112` |
| Brand compliant | Cửa hàng đạt chuẩn: shrinkage lớn nhất ≤ 5% và không có dòng cảnh báo | `bom.engine.ts:142` |
| Period (`period_ym`) | Kỳ tháng dạng chuỗi `YYYY-MM` (không có ràng buộc định dạng) | `rls.service.ts:84` |
| Royalty | Phí nhượng quyền = % doanh thu thuần, có mức sàn | `royalty.engine.ts:33-35` |
| Marketing fund | Quỹ marketing = % doanh thu thuần | `royalty.engine.ts:36` |
| Compliance rebate | Khoản giảm 1,5% doanh thu thuần cho cửa hàng brand compliant | `royalty.engine.ts:37` |
| Settle | Chốt số liệu kỳ và phát hành hoá đơn royalty | `app.controller.ts:505-594` |
| Central Kitchen | Bếp trung tâm của HQ, nguồn cung nguyên liệu | `supply.engine.ts` |
| MOQ | Số lượng đặt tối thiểu 100 đơn vị mỗi nguyên liệu | `supply.engine.ts:32` |

### 3.3 Dữ liệu seed (bối cảnh demo)

- 2 partner: `PTN-SGN` (id 1), `PTN-HAN` (id 2); cả hai royalty 6%, marketing 2%, sàn 5.000.000 ₫ (`rls.service.ts:428-432`).
- 3 cửa hàng: `STR-SGN-01`, `STR-SGN-02` thuộc partner 1; `STR-HAN-01` thuộc partner 2 (`:435-440`).
- 4 nguyên liệu, 3 món, 6 dòng BOM (`:443-465`).
- POS và kiểm kê cho kỳ `2026-12`; cửa hàng 1 được cài sẵn thất thoát trân châu +14,5% (`:467-503`).
- 1 đơn cung ứng `SUP-2026-0001` ở trạng thái `DISPATCHED`, 5.000 g trân châu cho cửa hàng 1 (`:505-518`).

## 4. Quy trình nghiệp vụ

### 4.1 Ghi nhận doanh số POS

1. Người dùng gửi `storeId`, `menuItemId`, `qtySold`, tuỳ chọn `promoDiscountVnd`, `periodYm` (`app.controller.ts:340-357`).
2. Hệ thống lấy giá bán lẻ hiện hành của món và tự tính `gross = giá × số lượng` (`:362-375`). Client không gửi được giá.
3. Chèn một dòng `pos_sales`; PostgreSQL kiểm tra `WITH CHECK` (`:379-384`).
4. Phát sự kiện `chaincore.pos.recorded` (`:388-401`).

Đây là ghi nhận **theo lô tổng hợp** (mỗi dòng = số lượng một món), không phải từng hoá đơn bán lẻ. Không có trả hàng/hoàn tiền vì `qty_sold > 0` (`rls.service.ts:86`).

### 4.2 Kiểm kê và "khắc phục thất thoát"

```mermaid
sequenceDiagram
    actor M as Quản lý cửa hàng
    participant API as API
    participant DB as PostgreSQL
    participant K as Redpanda
    M->>API: PUT /v1/stores/1/inventory-audits (ingredientId, opening, received, closing)
    API->>DB: BEGIN + set_config tenant
    API->>DB: INSERT ... ON CONFLICT (store, period, ingredient) DO UPDATE
    API->>DB: Đọc lại POS + BOM + audits để tính variance
    DB-->>API: analysis (brandCompliant, maxShrinkagePct, royaltyPreview)
    API->>DB: COMMIT
    API->>K: chaincore.audit.updated
    alt còn dòng SHRINKAGE_ALERT
        API->>K: chaincore.shrinkage.alert
    end
    API-->>M: audit + analysis
```

Mỗi (cửa hàng, kỳ, nguyên liệu) chỉ có **một** dòng kiểm kê; nộp lại sẽ **ghi đè** cả ba con số (`app.controller.ts:452-459`). Không lưu lịch sử, không có bước duyệt. "Khắc phục thất thoát" trong README thực chất là sửa lại số tồn cuối: trong test, cửa hàng 1 đổi tồn cuối trân châu từ 12.560 g lên 21.560 g và lập tức trở thành "BRAND COMPLIANT" (`apps/api/tests/integration.spec.ts:164-173`).

### 4.3 Chốt royalty và vòng đời hoá đơn

```mermaid
sequenceDiagram
    actor P as HQ hoặc Partner
    participant API as API
    participant DB as PostgreSQL
    participant K as Redpanda
    P->>API: POST /v1/stores/:id/royalties/settle?period=2026-12
    API->>API: Kiểm tra vai trò HQ/PARTNER
    API->>DB: BEGIN + set_config tenant
    API->>DB: pg_advisory_xact_lock(77000 + storeId)
    API->>DB: Tính analysis (POS, BOM, audits, tỉ lệ của partner)
    API->>DB: SELECT hoá đơn active cùng (store, period)
    alt đã có hoá đơn chưa VOIDED
        API-->>P: 409 Conflict
    else chưa có
        API->>DB: nextval(royalty_invoice_seq)
        API->>DB: INSERT royalty_invoices (status ISSUED, snapshot so lieu)
        API->>DB: COMMIT
        API->>K: chaincore.royalty.settled (action ISSUED)
        API-->>P: 201 invoice
    end
```

Máy trạng thái hoá đơn (theo `app.controller.ts:654`, `:704`, `:738`):

```mermaid
stateDiagram-v2
    [*] --> ISSUED: settle (HQ, PARTNER)
    ISSUED --> PAID: pay (HQ, PARTNER)
    ISSUED --> DISPUTED: dispute (mọi vai trò thấy hoá đơn)
    ISSUED --> VOIDED: void (HQ)
    DISPUTED --> PAID: pay (HQ, PARTNER)
    DISPUTED --> VOIDED: void (HQ)
    PAID --> [*]
    VOIDED --> [*]
```

Điểm cần lưu ý:

- Hoá đơn là **ảnh chụp** số liệu tại thời điểm chốt (doanh thu, phí, rebate, `brand_compliant`, `max_shrinkage_pct`). Sau khi chốt, POS và kiểm kê của kỳ đó vẫn sửa được nhưng hoá đơn không đổi.
- `DISPUTED` chỉ có hai lối ra: trả tiền hoặc HQ huỷ. Không có chuyển `DISPUTED → ISSUED` (bác khiếu nại) và không có điều chỉnh số tiền.
- Khi trả tiền, `dispute_reason` bị xoá về `NULL` (`app.controller.ts:658`) nên mất dấu vết khiếu nại.
- `PAID` là trạng thái cuối, không hoàn tiền, không ghi nhận người trả/số tiền/chứng từ.
- Sau `VOIDED`, cùng (cửa hàng, kỳ) được chốt lại vì unique index chỉ áp cho `status <> 'VOIDED'` (`rls.service.ts:132-134`).
- Chỉ `settle` và `pay` phát sự kiện Kafka; `dispute` và `void` không phát.

### 4.4 Đơn cung ứng bếp trung tâm

```mermaid
sequenceDiagram
    actor S as Cửa hàng
    actor H as HQ
    participant API as API
    participant DB as PostgreSQL
    S->>API: POST /v1/supply-orders (storeId, items)
    API->>API: calculateSupplyOrder (gộp dòng, MOQ 100, tính tiền)
    API->>DB: INSERT supply_orders PENDING + supply_order_items
    H->>API: POST /v1/supply-orders/:id/dispatch
    API->>DB: SELECT ... FOR UPDATE, kiểm tra PENDING
    API->>DB: UPDATE status DISPATCHED
    S->>API: POST /v1/supply-orders/:id/deliver
    API->>DB: SELECT ... FOR UPDATE, kiểm tra DISPATCHED
    loop từng dòng hàng theo ingredient_id tăng dần
        API->>DB: UPSERT inventory_audits received_qty += qty_ordered
    end
    API->>DB: UPDATE status DELIVERED
    API-->>S: order + creditedLines
```

```mermaid
stateDiagram-v2
    [*] --> PENDING: tạo đơn (mọi vai trò)
    PENDING --> DISPATCHED: dispatch (HQ)
    DISPATCHED --> DELIVERED: deliver (mọi vai trò thấy đơn)
    PENDING --> CANCELLED: khai báo trong engine, KHÔNG có endpoint
    DISPATCHED --> CANCELLED: khai báo trong engine, KHÔNG có endpoint
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Trạng thái `CANCELLED` có trong CHECK constraint (`rls.service.ts:142`), trong bảng chuyển trạng thái (`supply.engine.ts:94-95`) và trong badge giao diện (`apps/web/src/lib/chaincore-helpers.ts:36`) nhưng **không có endpoint nào đưa đơn về trạng thái này**.

Khi nhận hàng, lượng hàng được cộng vào kiểm kê của **kỳ ghi trên đơn** (`current.period_ym`, `app.controller.ts:948`), không phải kỳ của ngày nhận thực tế. Nếu chưa có dòng kiểm kê thì tạo mới với tồn đầu = 0, tồn cuối = 0 (`:940-941`).

### 4.5 Sự kiện thời gian thực

Năm loại sự kiện: `pos.recorded`, `audit.updated`, `shrinkage.alert`, `royalty.settled`, `supply.delivered` (`apps/api/src/kafka/kafka.service.ts:6-12`). Mỗi sự kiện mang `partnerId` và `storeId`; HQ nhận tất cả, partner nhận theo `partnerId`, cửa hàng nhận theo `storeId` (`sse.service.ts:53-59`). Giao diện nhận được sự kiện thì tải lại toàn bộ danh sách (`ChainCoreConsole.tsx:161-173`).

## 5. Danh mục quy tắc nghiệp vụ và bất biến

| Mã | Quy tắc | Ngưỡng / công thức | Nơi hiện thực | Test phủ |
| :-- | :-- | :-- | :-- | :-- |
| BR-01 | Phạm vi nhìn thấy theo 3 tầng HQ/PARTNER/STORE | Xem mục 2 | 7 policy tại `rls.service.ts:196-275` | `integration.spec.ts:91-120`, `stress.spec.ts:130-156` (chưa chạy được) |
| BR-02 | Chỉ HQ sửa định mức; định mức phải dương | `qtyPerUnit > 0` | `app.controller.ts:288-294` | Không có test |
| BR-03 | Doanh thu gộp do server tính | `gross = retail_price_vnd × qtySold` | `app.controller.ts:375` | Gián tiếp qua E2E |
| BR-04 | Số lượng bán phải dương | `qty_sold > 0` | `app.controller.ts:355`, CHECK `rls.service.ts:86` | Không có test trực tiếp |
| BR-05 | Tiêu hao lý thuyết | `Σ qtySold × qtyPerUnit`, làm tròn 2 chữ số | `bom.engine.ts:66-77`, `:92` | `engines.spec.ts:48-71` |
| BR-06 | Tiêu hao thực tế, không âm | `max(0, opening + received − closing)` | `bom.engine.ts:93-95` | `engines.spec.ts:53-63` |
| BR-07 | Tỉ lệ lệch | `round(varianceQty / theoretical × 1000) / 10`; nếu `theoretical = 0` thì 0% | `bom.engine.ts:97-99` | `engines.spec.ts:93-98` |
| BR-08 | Phân loại cảnh báo | `> +8%` → `SHRINKAGE_ALERT`; `< −8%` → `UNDER_PORTION_ALERT`; còn lại `NORMAL` | `bom.engine.ts:108-114` | `engines.spec.ts:64-69` |
| BR-09 | Brand compliant | `maxShrinkagePct ≤ 5,0` **và** mọi dòng `NORMAL` | `bom.engine.ts:142` | `engines.spec.ts:70`, `:83` |
| BR-10 | Thiếu kiểm kê thì coi thực tế = lý thuyết | Variance 0% | `bom.engine.ts:93-95` | `engines.spec.ts:73-91` |
| BR-11 | Trần khuyến mãi được khấu trừ | `min(promo, 10% × gross)`, promo âm tính là 0 | `royalty.engine.ts:29-30` | `engines.spec.ts:102-117` |
| BR-12 | Royalty có mức sàn | `max(round(net × royalty_rate), min_royalty_floor_vnd)` | `royalty.engine.ts:33-35` | `engines.spec.ts:119-131` |
| BR-13 | Quỹ marketing | `round(net × marketing_rate)` (không có sàn) | `royalty.engine.ts:36` | `engines.spec.ts:114` |
| BR-14 | Rebate tuân thủ | `round(net × 0,015)` nếu brand compliant, ngược lại 0 | `royalty.engine.ts:37` | `engines.spec.ts:115`, `:130` |
| BR-15 | Tổng phải trả không âm | `max(0, royalty + marketing − rebate)` | `royalty.engine.ts:38` | `engines.spec.ts:116`, `:131` |
| BR-16 | Một hoá đơn active cho mỗi (cửa hàng, kỳ) | Unique index một phần + advisory lock + kiểm tra tường minh | `rls.service.ts:132-134`, `app.controller.ts:521-533` | `integration.spec.ts:193-198`, `stress.spec.ts:79-97` (chưa chạy được) |
| BR-17 | Chỉ HQ/PARTNER chốt và đánh dấu đã trả | — | `auth.engine.ts:148-150`, `app.controller.ts:512`, `:640` | `engines.spec.ts:187-189`, `integration.spec.ts:175-180` |
| BR-18 | Chỉ trả hoá đơn `ISSUED` hoặc `DISPUTED` | Khác → 409 | `app.controller.ts:654-656` | `stress.spec.ts:104-111` |
| BR-19 | Khiếu nại cần lý do và chỉ khi `ISSUED` | Lý do ≥ 3 ký tự sau khi trim | `app.controller.ts:690-693`, `:704-706` | `integration.spec.ts:204-211` (nhánh hợp lệ) |
| BR-20 | Chỉ HQ huỷ; không huỷ `PAID`/`VOIDED` | — | `app.controller.ts:725`, `:738-740` | **Không có test** |
| BR-21 | Mã hoá đơn | `ROY-{storeCode}-{period}-{seq 4 chữ số}` | `app.controller.ts:535-536` | `integration.spec.ts:223` (tiền tố) |
| BR-22 | MOQ bếp trung tâm | ≥ 100 đơn vị mỗi nguyên liệu, tính **sau khi gộp** các dòng trùng | `supply.engine.ts:32`, `:47-54`, `:65` | `engines.spec.ts:199-229` |
| BR-23 | Giá đơn chốt lúc tạo | `subtotal = round(qty × unit_cost_vnd)`, lưu `unit_cost_vnd` vào dòng | `supply.engine.ts:70-71`, `app.controller.ts:858-863` | `engines.spec.ts:211-215` |
| BR-24 | Chuyển trạng thái đơn cung ứng | `PENDING→DISPATCHED→DELIVERED`; không nhảy cóc | `supply.engine.ts:93-105` | `engines.spec.ts:225-228` |
| BR-25 | Nhận hàng cộng `received_qty` đúng một lần | Khoá hàng `FOR UPDATE` + kiểm tra trạng thái | `app.controller.ts:918-959` | `integration.spec.ts:290-303`, `stress.spec.ts:113-127` (chưa chạy được) |
| BR-26 | Số kiểm kê không âm | `opening, received, closing ≥ 0` và hữu hạn | `app.controller.ts:430-440` | Không có test nhánh lỗi |
| BR-27 | Sự kiện chỉ tới đúng tenant | HQ: tất cả; PARTNER: `partnerId`; STORE: `storeId` | `sse.service.ts:53-59`, policy `rls.service.ts:264-275` | `integration.spec.ts:314-322` (chưa chạy được) |
| BR-28 | CSV chống formula injection | Tiền tố `'` cho ô bắt đầu bằng `= + - @ TAB CR`, trừ số âm thuần | `csv.engine.ts:3-16` | `engines.spec.ts:233-239` |
| BR-29 | Phiên đăng nhập | JWT HS256, hạn 12 giờ; mật khẩu PBKDF2-SHA256 10.000 vòng | `auth.engine.ts:20`, `:71` | `engines.spec.ts:136-177` |

Các cột "chưa chạy được" là test tích hợp cần PostgreSQL và Redpanda; trong phiên phân tích này không có dịch vụ đó nên chỉ đọc mã test.

## 6. Công thức và ví dụ tính tay

### 6.1 BOM variance — cửa hàng `STR-SGN-01`, kỳ 2026-12 (dữ liệu seed)

Doanh số: MNU-01 bán 1.200, MNU-02 bán 600, MNU-03 bán 400. Định mức: MNU-01 = 20 g trà + 40 ml sữa + 60 g trân châu; MNU-02 = 8 g matcha + 45 ml sữa; MNU-03 = 25 g trà.

| Nguyên liệu | Lý thuyết | Thực tế (đầu + nhập − cuối) | Lệch | % | Chi phí lệch | Trạng thái |
| :-- | --: | --: | --: | --: | --: | :-- |
| Trà (450 ₫/g) | 1.200×20 + 400×25 = 34.000 | 10.000 + 30.000 − 5.200 = 34.800 | +800 | +2,4% | 360.000 ₫ | NORMAL |
| Sữa (95 ₫/ml) | 1.200×40 + 600×45 = 75.000 | 20.000 + 65.000 − 8.200 = 76.800 | +1.800 | +2,4% | 171.000 ₫ | NORMAL |
| Trân châu (120 ₫/g) | 1.200×60 = 72.000 | 25.000 + 70.000 − 12.560 = 82.440 | +10.440 | +14,5% | 1.252.800 ₫ | SHRINKAGE_ALERT |
| Matcha (1.400 ₫/g) | 600×8 = 4.800 | 2.000 + 4.000 − 1.120 = 4.880 | +80 | +1,7% | 112.000 ₫ | NORMAL |

Kết quả: `maxShrinkagePct = 14,5`, `shrinkageAlertsCount = 1`, `brandCompliant = false`, tổng chi phí lệch 1.895.800 ₫.

### 6.2 Royalty — cùng cửa hàng

- Doanh thu gộp = 74.400.000 + 40.800.000 + 19.200.000 = **134.400.000 ₫**.
- Khuyến mãi khai báo = 6.000.000 + 3.000.000 + 1.000.000 = 10.000.000 ₫; trần 10% = 13.440.000 ₫ → được trừ đủ 10.000.000 ₫.
- Doanh thu thuần = **124.400.000 ₫**.
- Royalty 6% = 7.464.000 ₫ (lớn hơn sàn 5.000.000 ₫ nên không áp sàn).
- Marketing 2% = 2.488.000 ₫.
- Rebate = 0 ₫ (không compliant).
- **Tổng phải trả = 9.952.000 ₫.**

### 6.3 Tác động của việc sửa số kiểm kê

Nếu cửa hàng sửa tồn cuối trân châu thành 21.560 g: thực tế = 25.000 + 70.000 − 21.560 = 73.440 g, lệch +2,0%. Khi đó dòng lệch lớn nhất là trà/sữa (+2,4%) ≤ 5% → compliant → rebate = 124.400.000 × 1,5% = **1.866.000 ₫**, tổng phải trả còn **8.086.000 ₫**. Tức là chỉ cần đổi một con số tự khai (thêm 9.000 g tồn cuối), cửa hàng giảm được 1.866.000 ₫ tiền phải trả, không qua bước duyệt nào.

### 6.4 Hai cửa hàng còn lại (đã kiểm bằng engine)

| Cửa hàng | Doanh thu thuần | Max shrinkage | Compliant | Royalty | Marketing | Rebate | Tổng |
| :-- | --: | --: | :-: | --: | --: | --: | --: |
| STR-SGN-02 | 100.200.000 | 2,0% | Có | 6.012.000 | 2.004.000 | 1.503.000 | 6.513.000 |
| STR-HAN-01 | 163.900.000 | 2,1% | Có | 9.834.000 | 3.278.000 | 2.458.500 | 10.653.500 |

### 6.5 Đơn cung ứng

Đầu vào: trân châu 1.500 g, trà 500 g, trân châu 500 g. Gộp: trân châu 2.000 g, trà 500 g (cả hai ≥ 100). Thành tiền: trà 500 × 450 = 225.000 ₫; trân châu 2.000 × 120 = 240.000 ₫; tổng 465.000 ₫. (`engines.spec.ts:199-217`.)

Lưu ý: MOQ kiểm tra sau khi gộp nên hai dòng 60 g + 60 g cùng một nguyên liệu vẫn hợp lệ (120 g) — đã kiểm bằng engine.

## 7. Nghiệp vụ còn thiếu hoặc chưa đúng thực tế ngành

### 7.1 Sai lệch làm kết quả nghiệp vụ không đáng tin

| # | Vấn đề | Lý do cụ thể |
| :-- | :-- | :-- |
| 1 | **Không nộp kiểm kê thì được coi là hoàn hảo** | `bom.engine.ts:93-95` gán thực tế = lý thuyết khi thiếu dòng kiểm kê. Cửa hàng có doanh số nhưng không nộp kiểm kê nào vẫn `brandCompliant = true` và nhận rebate 1,5% (đã kiểm bằng engine). Thực tế phải ngược lại: thiếu kiểm kê là không đạt. |
| 2 | **Tiêu hao nguyên liệu không có doanh số bị bỏ qua** | Khi `theoretical = 0`, `variancePct = 0` (`bom.engine.ts:99`). Thử nghiệm: tiêu hao 95.000 g trân châu, không bán món nào → trạng thái `NORMAL`, vẫn compliant. |
| 3 | **Số kiểm kê tự khai, ghi đè, không duyệt** | Xem 6.3. Không có lịch sử thay đổi, không có người duyệt, không ràng buộc tồn đầu kỳ N = tồn cuối kỳ N−1. |
| 4 | **`received_qty` có hai nguồn ghi mâu thuẫn** | Nhận hàng thì *cộng dồn* (`app.controller.ts:943`), nộp kiểm kê thì *ghi đè tuyệt đối* (`:455-457`). Giao diện chỉ cho sửa tồn cuối nhưng gửi kèm `receivedQty` lấy từ state cũ (`ChainCoreConsole.tsx:268-273`), nên một lần nộp kiểm kê sau khi nhận hàng có thể xoá mất lượng vừa nhập. Chi tiết ở BUG-01 báo cáo 04. |
| 5 | **Không khoá kỳ** | Sau khi hoá đơn đã `ISSUED`/`PAID`, vẫn ghi thêm POS hoặc sửa kiểm kê cho kỳ đó; hoá đơn không được tính lại, không có cảnh báo. |
| 6 | **Kỳ là chuỗi tự do** | Chốt royalty cho kỳ `2099-01` hoặc `abc` đều tạo hoá đơn 5.000.000 ₫ (mức sàn) vì không có kiểm tra định dạng hay kiểm tra kỳ đã kết thúc. |
| 7 | **Bên nợ tự xác nhận đã trả** | Xem mục 2. |

### 7.2 Thiếu so với nghiệp vụ nhượng quyền F&B thực tế

- **POS**: không có hoá đơn bán lẻ, không có thời điểm/ca bán, không trả hàng, không topping/size/modifier, không idempotency key khi đẩy doanh số (gửi lại là ghi trùng doanh thu). Doanh thu luôn = giá niêm yết × số lượng, không phản ánh giá bán thực.
- **BOM**: một cấp, không bán thành phẩm (ví dụ trân châu nấu từ trân châu khô với tỉ lệ nở), không hệ số hao hụt cho phép, không quy đổi đơn vị, không phiên bản hoá theo ngày hiệu lực. Sửa định mức hôm nay làm thay đổi kết quả variance của **mọi kỳ đã qua**.
- **Ngưỡng variance**: 8% và 5% dùng chung cho mọi nguyên liệu (`bom.engine.ts:109-112`, `:142`). Thực tế nguyên liệu đắt (matcha 1.400 ₫/g) cần ngưỡng chặt hơn nguyên liệu rẻ, và thường đánh giá theo giá trị lệch.
- **Tồn kho**: chỉ có một dòng tổng hợp mỗi kỳ; không có sổ kho (nhập, xuất huỷ, chuyển kho, kiểm kê giữa kỳ).
- **Royalty**: tỉ lệ cố định theo partner (không bậc thang theo doanh thu), không VAT, không hạn thanh toán, không lãi chậm trả, không thanh toán từng phần, không ghi nhận chứng từ thanh toán, không credit note sau khi `PAID`. Trần khuyến mãi 10% và rebate 1,5% là hằng số trong mã (`royalty.engine.ts:29`, `:37`), không cấu hình theo hợp đồng. Cờ `minimumFloorApplied` được tính nhưng không lưu vào hoá đơn.
- **Rebate**: gọi là "Central Kitchen Brand Compliance Rebate" nhưng tính trên doanh thu thuần bán lẻ; trong thực tế rebate chuỗi cung ứng thường tính trên giá trị mua hàng từ bếp trung tâm.
- **Cung ứng**: không tồn kho bếp trung tâm, không giao thiếu/giao sai (nhận hàng luôn cộng đúng số đặt), không huỷ đơn, không công nợ mua hàng — `total_cost_vnd` chỉ để hiển thị, không đi vào hoá đơn nào. MOQ 100 áp chung bất kể đơn vị (100 g matcha và 100 ml sữa).
- **Dữ liệu chủ**: không có chức năng tạo partner, cửa hàng, người dùng, món, nguyên liệu; chỉ có dữ liệu seed. README nêu HQ có "BOM editor" nhưng giao diện không có màn hình sửa BOM (chỉ có API `PATCH /v1/catalog/bom`, và `apps/web/src/lib/api.ts` không gọi API này).
- **Kiểm toán**: không có bảng audit log (ai sửa BOM, ai sửa kiểm kê, ai huỷ hoá đơn, lúc nào). Hoá đơn chỉ lưu `settled_by`, không có `paid_by`, `voided_by`, `voided_at`.
- **Giao diện khoá cứng kỳ `2026-12`**: không có ô chọn kỳ; giá trị mặc định `2026-12` xuất hiện ở 9 vị trí trong mã API và web. Từ tháng 01/2027 demo sẽ luôn mở kỳ cũ.
