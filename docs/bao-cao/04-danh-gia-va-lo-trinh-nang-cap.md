# 04 — Đánh giá và lộ trình nâng cấp ChainCore

> Phân tích tại commit `e5c162f`, ngày 2026-12-26. Đường dẫn tính từ gốc dự án `chaincore/`.
>
> **Mức độ kiểm chứng.** Unit test, typecheck và build web đã chạy thật (xem `03-cong-nghe.md` mục 4). Máy phân tích không có PostgreSQL hay Redpanda và không được dùng Docker, nên mọi lỗi liên quan tới cơ sở dữ liệu và Kafka dưới đây được xác nhận bằng **đọc mã kết hợp ngữ nghĩa đã được tài liệu hoá của PostgreSQL/kafkajs**, chưa tái hiện ở runtime. Những lỗi thuộc engine thuần được đánh dấu "đã chạy thử" vì đã kiểm bằng script gọi trực tiếp engine.

> **Bổ sung 2026-12-27: đã tái hiện ở runtime** trên PostgreSQL 16 và Redpanda v24.2 thật, cùng commit `e5c162f`. Các mục SEC-01, SEC-02, SEC-03, SEC-07, BUG-01, BUG-02, BUG-03, BUG-04, BUG-05, BUG-12, BUG-13 đều xảy ra đúng như mô tả, số tiền khớp phần tính tay. Riêng BUG-03 nặng hơn: khi broker treo, request chưa trả lời sau 30 giây dù dữ liệu đã ghi, và `/health` vẫn báo `redpandaConnected: true`. Layer 3 (4/4) và Layer 4 (3/3) chạy đạt trên cùng hạ tầng; Layer 5 chưa chạy.

> **Trạng thái 2026-12-27:** toàn bộ Đợt 1 (U1-1 đến U1-8) cùng phần "chỉ HQ xác nhận đã thu" của U2-4 đã làm xong. Các mục SEC-01, 02, 03, 04, 07, BUG-01, 02, 04, 05, 12, 13 đã sửa; SEC-09 và BUG-10 sửa một phần. Chi tiết và bằng chứng: [05 — Kết quả nâng cấp Đợt 1](05-ket-qua-nang-cap-dot-1.md). U2-1 và U2-2 của Đợt 2 cũng đã xong: [06 — Kết quả nâng cấp Đợt 2, phần nền](06-ket-qua-nang-cap-dot-2.md). Phần phiên đăng nhập và token của U2-8, U3-1 cho đối tác, cửa hàng và tài khoản, cùng việc thu hồi phiên của U3-7 đã xong: [07 — Tài khoản, phiên đăng nhập và quản trị](07-ket-qua-tai-khoan-va-phien.md). U2-7 (trừ ngưỡng hao hụt riêng từng nguyên liệu), phần còn lại của U3-1 và BUG-08 đã xong: [08 — Danh mục, giá và định mức theo tháng](08-ket-qua-danh-muc-va-dinh-muc-theo-thang.md). Phần còn lại của U2-4 và BUG-09 đã xong (2026-12-28): [09 — Lịch sử thanh toán hoá đơn](09-ket-qua-lich-su-thanh-toan-hoa-don.md). U2-5, BUG-11 và ngưỡng riêng từng nguyên liệu của U2-7 đã xong (2026-12-28): [10 — Đơn cung ứng và ngưỡng hao hụt](10-ket-qua-don-cung-ung-va-nguong-hao-hut.md). Số dòng trong file này là của commit `e5c162f`.

## 1. Đối chiếu README ↔ mã thực tế

| # | Tuyên bố (README / ADR) | Kết luận | Dẫn chứng |
| :-: | :-- | :-: | :-- |
| 1 | NestJS 11, PostgreSQL 16, Redpanda v24.2, Next.js 15 | ĐÚNG | `apps/api/package.json`; `docker-compose.yml:3`, `:20`; `apps/web/package.json` |
| 2 | Role `chaincore_app` là `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` | ĐÚNG | `apps/api/src/db/rls.service.ts:17-19` |
| 3 | 7 bảng `ENABLE` + `FORCE ROW LEVEL SECURITY`, có `USING` và `WITH CHECK` | ĐÚNG MỘT PHẦN | `rls.service.ts:175-275`. `partners` và `stores` chỉ khai báo `USING`. Còn 5 bảng không có RLS, trong đó `supply_order_items` chứa dữ liệu theo tenant và `users` chứa hash mật khẩu |
| 4 | "Execute every runtime API query through `chaincore_app`" (ADR-001), "connecting runtime pools exclusively as `chaincore_app`" (`docs/architecture.md:7`) | ĐÚNG MỘT PHẦN | Đăng nhập (`app.controller.ts:188`), `/health` (`:154`, `:159`) và ghi `stream_events_log` (`rls.service.ts:361`) dùng `adminPool` superuser |
| 5 | Header `X-Tenant-*` không được tin; ngữ cảnh lấy từ JWT | ĐÚNG | `app.controller.ts:53-71`; `integration.spec.ts:101-105` |
| 6 | "zero manual tenant WHERE predicates" | ĐÚNG MỘT PHẦN | Đúng với các truy vấn danh sách (`app.controller.ts:243-248`, `:602-607`, `:757-762`, `:987-990`); `supply_order_items` lọc tay (`:767-773`) |
| 7 | "Any cross-tenant write attempt ... is rejected directly by PostgreSQL with SQLSTATE 42501" | **ĐÚNG MỘT PHẦN — có lỗ hổng** | Chỉ đúng khi STORE ghi vào `store_id` khác. PARTNER ghi vào cửa hàng của partner khác và STORE gửi `partnerId` giả đều lọt. Xem SEC-01, SEC-02 |
| 8 | `SET LOCAL` trong transaction, không rò ngữ cảnh qua pool | ĐÚNG | `rls.service.ts:324-351` |
| 9 | PBKDF2-HMAC-SHA256 + HS256 JWT | ĐÚNG | `apps/api/src/engines/auth.engine.ts:27-134` (tự viết, 10.000 vòng) |
| 10 | BOM explosion; `> +8%` shrinkage, `< −8%` under-portion | ĐÚNG | `apps/api/src/engines/bom.engine.ts:66-114` |
| 11 | Rebate 1,5% khi peak shrinkage `≤ 5%` | ĐÚNG, kèm điều kiện README không nêu | `bom.engine.ts:142` còn yêu cầu không có dòng under-portion; thiếu kiểm kê cũng được tính là đạt (BUG-02) |
| 12 | Unique index một phần + `pg_advisory_xact_lock` → 1 hoá đơn active / (cửa hàng, kỳ) | ĐÚNG (theo mã) | `rls.service.ts:132-134`; `app.controller.ts:521-533` |
| 13 | `FOR UPDATE` cho `ISSUED → PAID / DISPUTED / VOIDED` | ĐÚNG | `app.controller.ts:647`, `:697`, `:731` |
| 14 | CSV RFC 4180, chống formula injection | ĐÚNG | `apps/api/src/engines/csv.engine.ts:3-24` |
| 15 | MOQ ≥ 100; HQ dispatch; deliver cộng `received_qty` đúng một lần | ĐÚNG MỘT PHẦN | Cơ chế khoá đúng (`app.controller.ts:918-959`), nhưng lượng đã cộng có thể bị ghi đè bởi lần nộp kiểm kê sau (BUG-01) |
| 16 | 5 topic Kafka thật qua `kafkajs` | ĐÚNG | `apps/api/src/kafka/kafka.service.ts:6-12` |
| 17 | Consumer ghi log vào bảng có RLS và đẩy SSE đúng tenant | ĐÚNG MỘT PHẦN | Lọc SSE đúng (`sse.service.ts:53-59`), nhưng phạm vi sự kiện lấy từ `partner_id` mà client có thể giả (SEC-02) |
| 18 | HQ có "BOM editor" | KHÔNG CÓ ở giao diện | Chỉ có API `PATCH /v1/catalog/bom` (`app.controller.ts:282`); `apps/web/src/lib/api.ts` không gọi; không có test |
| 19 | Layer 1: 11/11, coverage 97,87% (bom/csv/royalty/supply 100%, auth 93,38%) | ĐÚNG — đã chạy lại | Khớp từng con số. Lưu ý coverage chỉ đo `src/engines/**` |
| 20 | Layer 2: 3/3, 0 lỗi TypeScript, build 116 kB First Load JS | ĐÚNG — đã chạy lại | |
| 21 | Layer 3: 4/4; Layer 4: 3/3; Layer 5: 3/3 | CHƯA KIỂM CHỨNG ĐƯỢC | Số test case trong mã đúng là 4, 3, 3; không chạy được vì thiếu PostgreSQL/Redpanda |
| 22 | "15-way mixed-tenant pool storm (0 leaks)" chứng minh an toàn pool | ĐÚNG MỘT PHẦN | Test tồn tại (`stress.spec.ts:130-156`) nhưng 15 request trên pool 25 kết nối chưa ép tái sử dụng kết nối; tính an toàn đến từ thiết kế `withTenant`, không phải từ test này |
| 23 | `docs/architecture.md` liệt kê 3 topic | LỖI THỜI | Mã có 5 topic |
| 24 | "coverage gate (>= 85%)" | ĐÚNG | `apps/api/vitest.config.ts:12-16` (không có ngưỡng cho nhánh) |

## 2. Lỗi và rủi ro

### 2.1 Bảo mật

#### SEC-01 — PARTNER ghi được dữ liệu vào cửa hàng của partner khác · **Nghiêm trọng**

- **Vị trí**: policy `WITH CHECK` tại `rls.service.ts:219-223` (và tương tự `:232-236`, `:258-262`); logic suy `partner_id` tại `app.controller.ts:369-373`, `:833-837`.
- **Nguyên nhân**: với vai trò PARTNER, `WITH CHECK` chỉ so `partner_id` của dòng mới với `app.partner_id`; không kiểm tra `store_id` có thuộc partner đó không. Bảng không có khoá ngoại ghép `(store_id, partner_id)`. Khi controller tra cửa hàng mà bị RLS ẩn, nó không trả 404 mà gán `partnerId = tenant.partnerId ?? 1`.
- **Kịch bản**:
  1. Đăng nhập `saigon@chaincore.dev` (PARTNER 1).
  2. `POST /v1/pos-sales` với `{"storeId": 3, "menuItemId": 1, "qtySold": 1000}`.
  3. Dòng `:371` không tìm thấy cửa hàng 3 → `:372` gán `partnerId = 1` → chèn `(partner_id = 1, store_id = 3)`. `WITH CHECK` đạt vì `partner_id = 1`; khoá ngoại tới `stores(3)` hợp lệ.
- **Hậu quả**: truy vấn doanh số lọc theo `store_id` (`app.controller.ts:96-99`), nên HQ và STORE 3 nhìn thấy thêm 1.000 ly, còn PARTNER 2 thì không. Nếu HQ chốt royalty cửa hàng 3: doanh thu thuần từ 163.900.000 ₫ thành 225.900.000 ₫; tiêu hao lý thuyết trà tăng lên 62.500 g so với thực tế 43.400 g (−30,6%) → `UNDER_PORTION_ALERT` → mất rebate. Tổng phải trả từ 10.653.500 ₫ thành 18.072.000 ₫. Cùng một kỳ, số tiền khác nhau tuỳ ai bấm chốt.
- **Biến thể đơn cung ứng**: PARTNER 1 `POST /v1/supply-orders {"storeId": 3, ...}` tạo đơn `(partner_id = 1, store_id = 3)`. HQ thấy như đơn bình thường của cửa hàng 3; sau khi HQ dispatch, STORE 3 hoặc HQ bấm deliver sẽ cộng `received_qty` cho cửa hàng 3, đẩy shrinkage lên. (Nếu chính PARTNER 1 bấm deliver: đã có dòng kiểm kê của cửa hàng 3 thì PostgreSQL báo `42501` và API trả 500 vì handler này không ánh xạ lỗi; chưa có thì một dòng kiểm kê `(partner_id = 1, store_id = 3)` được tạo.)
- **Đường kiểm kê** (`PUT /v1/stores/3/inventory-audits`) không lọt, nhưng chỉ do tình cờ: `computeStoreAnalysis` ném 404 ở `:92-94` làm rollback cả transaction.
- **Test hiện có không bắt được**: `integration.spec.ts:122-153` chỉ thử STORE 1 ghi vào `storeId: 3`.
- **Hướng sửa**: (1) thêm `UNIQUE (id, partner_id)` trên `stores` và khoá ngoại ghép `(store_id, partner_id) → stores(id, partner_id)` cho 4 bảng; (2) bỏ `partnerId` khỏi body, luôn đọc từ `stores` trong `withTenant` và trả 404 khi không thấy; (3) siết `WITH CHECK` của PARTNER bằng `EXISTS (SELECT 1 FROM stores s WHERE s.id = store_id AND s.partner_id = <app.partner_id>)`; (4) thêm test tích hợp cho PARTNER → cửa hàng ngoài.

#### SEC-02 — STORE gửi `partnerId` giả: giấu doanh thu khỏi partner chủ quản và bơm sự kiện sang tenant khác · **Cao**

- **Vị trí**: `app.controller.ts:344`, `:369`, `:414`, `:444`, `:797`, `:833` (nhận `partnerId` từ body); `rls.service.ts:222` (`WITH CHECK` của STORE chỉ kiểm `store_id`); `kafka.service.ts:115`; `sse.service.ts:53-59`.
- **Kịch bản**: đăng nhập `sgn01@chaincore.dev`, `POST /v1/pos-sales {"partnerId": 2, "storeId": 1, "menuItemId": 1, "qtySold": 500}` → chèn `(partner_id = 2, store_id = 1)`, đạt `WITH CHECK`.
- **Hậu quả**:
  - PARTNER 1 không còn thấy dòng doanh số này. Nếu PARTNER 1 chốt royalty cho cửa hàng 1, 31.000.000 ₫ doanh thu không vào hoá đơn (giảm 1.860.000 ₫ royalty và 620.000 ₫ marketing). HQ chốt thì lại có.
  - Sự kiện `chaincore.pos.recorded` mang `partnerId = 2` (`app.controller.ts:393`, `:400`), được đẩy SSE tới PARTNER 2 và ghi vào `stream_events_log` với `partner_id = 2`. PARTNER 2 đọc được doanh số và email người thao tác của cửa hàng 1 qua `GET /v1/events`.
- **Hướng sửa**: như SEC-01 (bỏ `partnerId` khỏi body + khoá ngoại ghép).

#### SEC-03 — Secret JWT mặc định công khai · **Nghiêm trọng** (nếu chạy với cấu hình mặc định)

- **Vị trí**: `auth.engine.ts:19`, `:24`; `docker-compose.yml:58`; `.env.example:9`.
- **Kịch bản** (đã chạy thử ở mức engine): không đặt `JWT_SECRET`, ký một token `{role: "HQ"}` bằng chuỗi `chaincore-v2-dev-jwt-secret-change-in-prod` → `verifyJwt` chấp nhận. Người đọc được repo có toàn quyền HQ trên mọi bản triển khai dùng mặc định.
- **Hướng sửa**: bỏ giá trị mặc định trong mã; dừng khởi động nếu `JWT_SECRET` thiếu hoặc ngắn hơn 32 byte; compose yêu cầu biến bằng cú pháp `${JWT_SECRET:?}`.

#### SEC-04 — Tài khoản demo có mật khẩu công khai, bật mặc định và tự phục hồi · **Cao**

- **Vị trí**: `rls.service.ts:309-311` (seed khi `AUTO_SEED` khác `false`), `:414-419` (đã có dữ liệu vẫn gọi `seedUsersIfMissing`), `:531-589`; `apps/web/src/components/AuthGate.tsx:11-56` (mật khẩu nằm trong bundle; form điền sẵn tài khoản HQ).
- **Hậu quả**: xoá `hq@chaincore.dev` thì lần khởi động sau tài khoản được tạo lại với mật khẩu `HqAdmin@2026` đã in trong README.
- **Hướng sửa**: `AUTO_SEED` mặc định `false`; tách seed demo thành lệnh riêng; nút đăng nhập nhanh chỉ hiển thị khi có cờ build demo.

#### SEC-05 — Process API giữ quyền superuser lúc runtime · **Cao**

- **Vị trí**: `rls.service.ts:296` (mở `adminPool`), `:308` (DDL mỗi lần khởi động), `:361` (ghi sự kiện); `app.controller.ts:154`, `:159`, `:188`; `rls.service.ts:17` và `docker-compose.yml:55` (mật khẩu `chaincore_app` hard-code, không đổi được qua biến môi trường vì nhánh `ALTER ROLE` ở `:19` không đặt lại mật khẩu).
- **Hậu quả**: lớp RLS chỉ bảo vệ chừng nào process API không bị chiếm; một lỗi RCE hoặc lộ biến môi trường là mất toàn bộ. Điều này đi ngược tuyên bố trung tâm của dự án.
- **Hướng sửa**: tách bước migrate chạy một lần bằng tài khoản owner; runtime chỉ có `APP_DATABASE_URL`. Đăng nhập: dùng hàm `SECURITY DEFINER` trả về đúng một user theo email, hoặc bật RLS cho `users` với policy riêng. Ghi sự kiện: `INSERT` qua `appPool` trong ngữ cảnh hệ thống riêng hoặc outbox.

#### SEC-06 — Bảng nhạy cảm không có RLS nhưng được cấp toàn quyền DML · **Trung bình**

- **Vị trí**: `rls.service.ts:46-55` (`users`), `:151-158` (`supply_order_items`), `:278` (`GRANT ... ON ALL TABLES`).
- **Hậu quả**: `chaincore_app` đọc/sửa được `users.password_hash`, `users.role`; `supply_order_items` của mọi tenant đọc được nếu một truy vấn quên lọc theo `supply_order_id`. Hiện chưa có đường khai thác vì mọi truy vấn tham số hoá và đều lọc đúng.
- **Hướng sửa**: RLS cho `supply_order_items` qua `EXISTS` tới `supply_orders`; thu hồi quyền trên `users`; cấp quyền theo bảng thay vì `ALL TABLES`; policy gắn `TO chaincore_app` và tách theo lệnh (ví dụ không cho `DELETE` trên `royalty_invoices`).

#### SEC-07 — Không chống dò mật khẩu; PBKDF2 10.000 vòng · **Trung bình**

- **Vị trí**: `app.controller.ts:179-198`; `auth.engine.ts:20`.
- **Chi tiết**: không rate limit, không khoá tài khoản; email không tồn tại trả 401 ngay mà không băm nên phân biệt được qua thời gian. Một lần băm đo được khoảng 8 ms (đã chạy thử), rẻ cho tấn công offline nếu lộ hash.
- **Hướng sửa**: `@nestjs/throttler` cho `/v1/auth/login`; băm giả khi không tìm thấy user; chuyển sang `scrypt`/`argon2` hoặc nâng số vòng PBKDF2 (định dạng hash đã lưu số vòng nên nâng cấp dần được, `auth.engine.ts:40`).

#### SEC-08 — Vòng đời token yếu · **Trung bình**

- **Vị trí**: `app.controller.ts:999-1002` và `apps/web/src/lib/api.ts:332-334` (JWT trên query string); `api.ts:35-38` (`localStorage`); `sse.service.ts:17-44` (không kiểm lại `exp`); `auth.engine.ts:71` (12 giờ, không thu hồi).
- **Hậu quả**: token lọt vào access log/proxy; kết nối SSE mở trước khi hết hạn tiếp tục nhận sự kiện vô thời hạn; đổi vai trò/xoá user không có hiệu lực trong 12 giờ.
- **Hướng sửa**: cấp "ticket" SSE ngắn hạn dùng một lần hoặc đọc SSE bằng `fetch` + header; đóng kết nối SSE khi `exp` tới; access token ngắn + refresh token; kiểm tra user còn tồn tại ở `/v1/auth/me`.

#### SEC-09 — Cấu hình HTTP lỏng · **Thấp–Trung bình**

- `main.ts:7` CORS `origin: '*'`; không helmet; không `ValidationPipe`; không giới hạn độ dài `notes`, `reason`, `periodYm`.
- `/health` công khai, lộ tên role, số policy, số cửa hàng và truy vấn bằng superuser (`app.controller.ts:152-177`).
- `app.controller.ts:333-336`: `period` chèn thẳng vào `Content-Disposition`; ký tự `"` làm hỏng tên file, ký tự xuống dòng làm Node ném lỗi và trả 500.

### 2.2 Lỗi chức năng

#### BUG-01 — Lượng nhập kho đã cộng bị ghi đè bởi lần nộp kiểm kê sau · **Cao**

- **Vị trí**: cộng dồn tại `app.controller.ts:940-944`; ghi đè tuyệt đối tại `:452-459`; giao diện giữ `auditReceived` cũ tại `apps/web/src/components/ChainCoreConsole.tsx:76-78`, `:185-198`, `:268-273`, và không nạp lại sau deliver tại `:389-402`.
- **Kịch bản**: HQ mở cửa hàng 1, nguyên liệu trân châu (form nạp `received = 70.000`). Sang tab Supply, bấm "Confirm Delivery" cho `SUP-2026-0001` → DB `received_qty = 75.000`. Quay lại tab BOM, sửa "Closing Qty" rồi "Update Audit" → request mang `receivedQty: 70000` → DB quay về 70.000. Đơn vẫn `DELIVERED` nhưng 5.000 g hàng đã nhận biến mất khỏi sổ, làm tiêu hao thực tế thấp đi 5.000 g và có thể biến cửa hàng thành "compliant" sai.
- **Hướng sửa**: `PUT` kiểm kê không nhận `receivedQty`; `received_qty` chỉ thay đổi qua deliver (hoặc tốt hơn là tính từ sổ nhập kho). Tạm thời: `DO UPDATE` không đụng `received_qty`.

#### BUG-02 — Thiếu kiểm kê được coi là tuân thủ hoàn hảo · **Cao** (đã chạy thử)

- **Vị trí**: `bom.engine.ts:93-95`, `:99`, `:142`.
- **Kịch bản đã thử**: (a) doanh số cửa hàng 1, không có dòng kiểm kê nào → mọi dòng `NORMAL`, `brandCompliant = true` → được rebate 1.866.000 ₫. (b) Không bán gì, kiểm kê cho thấy tiêu hao 95.000 g trân châu → `variancePct = 0`, `NORMAL`, `brandCompliant = true`.
- **Hướng sửa**: thêm trạng thái `MISSING_AUDIT` và `UNEXPECTED_USAGE`; cả hai làm `brandCompliant = false`. Sửa test `engines.spec.ts:73-98` đang khẳng định hành vi cũ.

#### BUG-03 — Publish Kafka sau COMMIT: lỗi broker trả 500 dù dữ liệu đã ghi · **Cao**

- **Vị trí**: `kafka.service.ts:96-100` (cờ `connected` chỉ đặt lúc khởi động), `:125-131`; các điểm gọi `app.controller.ts:388`, `:468`, `:484`, `:574`, `:665`, `:963`.
- **Kịch bản**: API khởi động khi Redpanda sống, sau đó Redpanda dừng. `POST /v1/pos-sales` commit xong, `producer.send` thử lại rồi ném lỗi → client nhận 500 sau nhiều giây → người dùng bấm lại → hai dòng doanh số. Tương tự, `pay` trả 500 trong khi hoá đơn đã `PAID`.
- **Hướng sửa**: bảng `outbox` ghi trong cùng transaction nghiệp vụ; relay nền đẩy sang Kafka có retry; endpoint không còn `await` broker. Thêm idempotency key cho `POST /v1/pos-sales`.

#### BUG-04 — Không khoá kỳ và không kiểm tra định dạng kỳ · **Cao**

- **Vị trí**: `app.controller.ts:359`, `:425`, `:508`, `:811`; `rls.service.ts:84`, `:96`, `:110`.
- **Kịch bản**: (a) chốt royalty kỳ `2026-12`, sau đó ghi thêm POS cho `2026-12` → hoá đơn không đổi, doanh thu thêm không bao giờ bị tính phí. (b) `POST /v1/stores/1/royalties/settle?period=2099-01` → hoá đơn 5.000.000 ₫ (mức sàn) cho một kỳ chưa tồn tại. (c) `period=abc` cũng tạo hoá đơn.
- **Hướng sửa**: CHECK `period_ym ~ '^\d{4}-(0[1-9]|1[0-2])$'`; từ chối settle kỳ chưa kết thúc; khi có hoá đơn chưa `VOIDED` thì chặn ghi POS/kiểm kê vào kỳ đó (kiểm tra trong cùng transaction, dùng chung advisory lock theo cửa hàng).

#### BUG-05 — Lỗi dữ liệu đầu vào trả 500 thay vì 4xx · **Trung bình**

- **Vị trí**: `app.controller.ts:73-84` chỉ ánh xạ `42501` và `23505`; `pay`, `dispute`, `void`, `dispatch`, `deliver` không bọc `mapPgError`.
- **Kịch bản**: HQ ghi POS với `storeId: 999` → vi phạm khoá ngoại `23503` → 500. `qtySold: 1.5` → `22P02` → 500. Kiểm kê với `ingredientId: 999` → 500. Deliver gặp `42501` (ví dụ đơn có `partner_id` lệch do SEC-01) → 500.
- **Hướng sửa**: DTO + `ValidationPipe` (số nguyên dương, định dạng kỳ, độ dài chuỗi); exception filter toàn cục ánh xạ `23503 → 404/400`, `22P02`/`23514 → 400`.

#### BUG-06 — Consumer nuốt lỗi, không khử trùng lặp, không chạy được nhiều instance · **Trung bình**

- **Vị trí**: `kafka.service.ts:51`, `:70-93`; `sse.service.ts:15`.
- **Chi tiết**: lỗi ghi DB trong `eachMessage` chỉ được log, offset vẫn tiến → mất sự kiện. Không có khoá duy nhất `(topic, partition, offset)` → tiêu thụ lại là chèn trùng. Hai instance cùng `groupId` → client SSE ở instance không nhận partition sẽ không thấy sự kiện.
- **Hướng sửa**: ném lại lỗi để kafkajs retry; thêm cột `partition`, `offset` và unique index; tách hai consumer group — một group chung để ghi log, một group riêng mỗi instance để fan-out SSE.

#### BUG-07 — `shrinkage.alert` chỉ phát khi nộp kiểm kê · **Thấp**

- **Vị trí**: `app.controller.ts:483-497`.
- **Chi tiết**: ghi POS, nhận hàng, sửa BOM đều làm thay đổi variance nhưng không phát cảnh báo; ngược lại mỗi lần nộp kiểm kê cho bất kỳ nguyên liệu nào đều phát lại cảnh báo nếu cửa hàng còn dòng vượt ngưỡng.

#### BUG-08 — Sửa BOM tác động hồi tố · **Trung bình**

- **Vị trí**: `app.controller.ts:295-301`; `computeStoreAnalysis` luôn đọc BOM hiện hành (`:102-105`).
- **Hậu quả**: sau khi HQ đổi định mức, variance của các kỳ đã chốt hiển thị khác với `brand_compliant`/`max_shrinkage_pct` đã lưu trong hoá đơn; không còn cách tái lập con số lúc chốt.
- **Hướng sửa**: BOM có `effective_from`; hoặc lưu snapshot các dòng variance kèm hoá đơn.

#### BUG-09 — Mất dấu vết trên hoá đơn · **Trung bình**

- `app.controller.ts:658`: trả tiền đặt `dispute_reason = NULL`.
- Không có cột `paid_by`, `voided_by`, `voided_at`, `disputed_by`, `disputed_at`.
- `dispute`, `void`, `dispatch`, tạo đơn cung ứng không phát sự kiện nên không xuất hiện trong `stream_events_log`.
- `rls.service.ts:113`: `settled_by` có giá trị mặc định là email HQ.

#### BUG-10 — Lỗi giao diện · **Thấp–Trung bình**

- `ChainCoreConsole.tsx:214-226`: nút "Test Cross-Tenant RLS Block" khi là HQ ghi thật 5 đơn vị POS vào cửa hàng 3 (hoặc cửa hàng 1), làm bẩn dữ liệu.
- `:778`, `:784`: nhãn "6%" và "2%" hard-code dù tỉ lệ nằm ở bảng `partners`.
- `:75-78`: form kiểm kê khởi tạo bằng số của trân châu cửa hàng 1; nếu cửa hàng/nguyên liệu đang chọn chưa có dòng kiểm kê thì form giữ số của lựa chọn trước (`:190-195`).
- `apps/web/src/lib/api.ts:59-68`: nhận 401 không tự đăng xuất; `EventSource` kết nối lại vô hạn với token hết hạn (`ChainCoreConsole.tsx:159-174`).
- Không có ô chọn kỳ; `period` cố định `2026-12` (`api.ts:225`, `:261`).
- `:329`: lý do khiếu nại cố định, người dùng không nhập được.

#### BUG-11 — Trạng thái `CANCELLED` không thể đạt tới · **Thấp**

- `supply.engine.ts:94-95`, `rls.service.ts:142`, `apps/web/src/lib/chaincore-helpers.ts:36` đều khai báo nhưng không có endpoint huỷ đơn. Đơn `PENDING` tạo nhầm tồn tại vĩnh viễn.

#### BUG-12 — Không tắt mềm · **Thấp**

- `main.ts` không gọi `app.enableShutdownHooks()`, nên `onModuleDestroy` của ba service (`rls.service.ts:319`, `kafka.service.ts:104`, `sse.service.ts:86`) không chạy khi container nhận SIGTERM.

#### BUG-13 — Bên nợ tự xác nhận thanh toán · **Trung bình** (lỗi thiết kế nghiệp vụ)

- `auth.engine.ts:148-150`, `app.controller.ts:512`, `:640`: PARTNER tự chốt và tự "Mark Paid" hoá đơn của mình; kết hợp với việc tự sửa kiểm kê (BUG-02, mục 6.3 của `01-nghiep-vu.md`) thì partner kiểm soát toàn bộ số tiền phải trả.

## 3. Nợ kỹ thuật

| Mã | Mô tả | Số liệu |
| :-- | :-- | :-- |
| DEBT-01 | Một controller chứa toàn bộ HTTP, phân quyền, validate, SQL, điều phối sự kiện | `app.controller.ts` 1.005 dòng, 22 endpoint, 44 lời gọi truy vấn, 20 lần lặp `requireAuth`; không có tầng service/repository |
| DEBT-02 | Một component React chứa toàn bộ giao diện | `ChainCoreConsole.tsx` 1.170 dòng, 26 `useState`, 12 handler, 4 `useEffect` |
| DEBT-03 | Schema là chuỗi SQL trong mã, chạy mỗi lần khởi động, không migration | 268 dòng DDL (`rls.service.ts:13-280`); 5 policy gần như giống hệt nhau chiếm 64 dòng (`:212-275`); 6 lệnh `ALTER TABLE ... IF NOT EXISTS` thay cho migration |
| DEBT-04 | Giá trị hard-code | `'2026-12'` ở 9 vị trí; `SUP-2026-` ở `app.controller.ts:840` và `rls.service.ts:507`; `?? 1` ở 3 vị trí (`:372`, `:447`, `:836`); 0,10 / 0,015 / 8 / 5 / 100 trong engine; id partner/cửa hàng 1, 2, 3 trong seed user (`rls.service.ts:553-578`) |
| DEBT-05 | Không DTO, không validation khai báo | Kiểu body khai báo nội tuyến ở 6 handler; không có `class-validator` |
| DEBT-06 | Coverage chỉ đo engine | 562/2.426 dòng mã API (≈ 23%); không ngưỡng nhánh; `tests/*.ts` không được typecheck |
| DEBT-07 | Không lint, không format | Không có ESLint/Prettier ở cả hai app |
| DEBT-08 | Mô hình dữ liệu | `DOUBLE PRECISION` cho tỉ lệ và số lượng; thiếu index trên `pos_sales(store_id, period_ym)`, `supply_order_items(supply_order_id)`, các cột `partner_id`/`store_id` dùng trong policy; `stream_events_log` không có khoá ngoại và không có chính sách dọn dẹp |
| DEBT-09 | Trùng lặp | Helper `apiJson`/`login` lặp ở 2 file test; kiểu dữ liệu API khai báo lại bằng tay ở `apps/web/src/lib/api.ts:98-218`; `canSettleOrPay` có ở cả API và web |
| DEBT-10 | Đóng gói và CI | `npm install` thay cho `npm ci` (`apps/api/Dockerfile:4`, `apps/web/Dockerfile:5`, `ci.yml:23`, `:32`, `:67`, `:98`); image API mang devDependencies; chạy root; `make down` kèm `-v` |
| DEBT-11 | Test phụ thuộc thứ tự và phá dữ liệu | Test tích hợp `TRUNCATE` database dev; E2E không chạy lại được trên cùng dữ liệu |
| DEBT-12 | Tài liệu lệch mã | `docs/architecture.md` (3 topic, "runtime chỉ dùng `chaincore_app`"); README "BOM editor"; không có tài liệu API |
| DEBT-13 | Vận hành | Không log có cấu trúc, không metrics, không timeout truy vấn; `/health` luôn `ok` kể cả khi Kafka rớt; kích thước pool cố định trong mã |

## 4. Lộ trình nâng cấp

Cỡ: **S** ≤ 1 ngày, **M** 2–4 ngày, **L** ≥ 1 tuần (ước lượng cho một người đã quen mã nguồn).

### Đợt 1 — Sửa cho đúng và an toàn

| Mã | Mục tiêu | File ảnh hưởng | Cách làm | Tiêu chí hoàn thành | Cỡ | Phụ thuộc |
| :-- | :-- | :-- | :-- | :-- | :-: | :-- |
| U1-1 | Bịt ghi chéo tenant (SEC-01, SEC-02) | `rls.service.ts` (DDL + policy), `app.controller.ts:340-407`, `:409-503`, `:793-872`, `apps/web/src/lib/api.ts`, `tests/integration.spec.ts` | Khoá ngoại ghép `(store_id, partner_id)`; bỏ `partnerId` khỏi body; tra `stores` trong `withTenant`, không thấy thì 404; siết `WITH CHECK` của PARTNER | Test mới: PARTNER 1 ghi POS/đơn cung ứng vào cửa hàng 3 → 404 hoặc 403, không có dòng nào được chèn; STORE 1 gửi `partnerId: 2` → dòng lưu vẫn có `partner_id = 1` | M | — |
| U1-2 | Bỏ secret và tài khoản mặc định (SEC-03, SEC-04) | `auth.engine.ts:19-25`, `rls.service.ts:309-311`, `:413-419`, `docker-compose.yml:58-59`, `.env.example`, `AuthGate.tsx` | Dừng khởi động khi thiếu `JWT_SECRET`; `AUTO_SEED` mặc định `false`; seed demo thành lệnh riêng; nút demo theo cờ build | Khởi động không có `JWT_SECRET` → process thoát với thông báo rõ; DB trống + `AUTO_SEED` không đặt → không có user nào | S | — |
| U1-3 | `received_qty` chỉ có một nguồn ghi (BUG-01) | `app.controller.ts:409-503`, `ChainCoreConsole.tsx:262-287`, `api.ts:241-259` | Bỏ `receivedQty` khỏi `PUT` kiểm kê; `DO UPDATE` chỉ đổi `opening_qty`, `closing_qty` | Test: deliver 5.000 rồi nộp kiểm kê → `received_qty` vẫn 75.000 | S | — |
| U1-4 | Thiếu kiểm kê không được tính là đạt (BUG-02) | `bom.engine.ts`, `engines.spec.ts`, `chaincore-helpers.ts`, `ChainCoreConsole.tsx` (badge) | Thêm `MISSING_AUDIT`, `UNEXPECTED_USAGE`; cập nhật `brandCompliant` | Unit test: có doanh số, không kiểm kê → `brandCompliant = false`; coverage engine vẫn ≥ 85% | S | — |
| U1-5 | Chuẩn hoá và khoá kỳ (BUG-04) | `rls.service.ts` (CHECK), `app.controller.ts` (6 chỗ mặc định kỳ, settle, POS, kiểm kê), `api.ts`, `ChainCoreConsole.tsx` | Validate `YYYY-MM`; bỏ mặc định `2026-12` (bắt buộc truyền hoặc lấy tháng hiện tại); chặn ghi vào kỳ có hoá đơn active; thêm ô chọn kỳ | `period=abc` → 400; ghi POS vào kỳ đã chốt → 409; `grep "2026-12"` trong `src/` chỉ còn ở seed | M | U1-1 |
| U1-6 | Validation và ánh xạ lỗi (BUG-05, SEC-09) | `main.ts`, `app.controller.ts`, thêm thư mục `dto/` | `ValidationPipe({ whitelist: true })` + DTO; exception filter cho mã lỗi PG; CORS theo danh sách; helmet | `qtySold: 1.5`, `storeId: 999`, `ingredientId: 999` đều trả 400/404, không còn 500 | M | — |
| U1-7 | Chống dò mật khẩu (SEC-07) | `app.controller.ts:179-220`, `auth.engine.ts`, `package.json` | Throttler cho login; băm giả; `scrypt` hoặc tăng vòng, tự nâng cấp hash khi đăng nhập | 6 lần sai liên tiếp trong 1 phút → 429; hash mới dùng tham số mới, hash cũ vẫn đăng nhập được | S | — |
| U1-8 | Tắt mềm và timeout (BUG-12, DEBT-13) | `main.ts`, `rls.service.ts:296`, `:314` | `enableShutdownHooks()`; `statement_timeout`, `lock_timeout` trên pool | Gửi SIGTERM → log cho thấy pool và consumer đóng | S | — |

### Đợt 2 — Hoàn thiện nghiệp vụ và kiến trúc

| Mã | Mục tiêu | File ảnh hưởng | Cách làm | Tiêu chí hoàn thành | Cỡ | Phụ thuộc |
| :-- | :-- | :-- | :-- | :-- | :-: | :-- |
| U2-1 | Tách migration, bỏ superuser khỏi runtime (SEC-05, SEC-06, DEBT-03) | `rls.service.ts`, thư mục `migrations/` mới, `docker-compose.yml`, `ci.yml`, `Makefile` | Chuyển DDL thành migration có phiên bản; service `migrate` chạy một lần; API chỉ còn `APP_DATABASE_URL`; RLS cho `supply_order_items`; đăng nhập qua hàm `SECURITY DEFINER`; mật khẩu role lấy từ biến môi trường | API khởi động được khi không có `ADMIN_DATABASE_URL`; `/health` báo đang chạy bằng `chaincore_app` duy nhất; test tích hợp xanh | L | U1-1 |
| U2-2 | Outbox cho sự kiện (BUG-03, BUG-06, BUG-07, BUG-09) | `kafka.service.ts`, `app.controller.ts` (6 điểm publish), DDL bảng `outbox`, `stream_events_log` | Ghi outbox trong transaction nghiệp vụ; relay có retry; consumer idempotent theo `(topic, partition, offset)`; phát sự kiện cho dispute/void/dispatch/create | Tắt Redpanda giữa chừng: request vẫn 2xx, bật lại thì sự kiện được phát đủ, không trùng | M | U2-1 |
| U2-3 | Tách module và phân quyền khai báo (DEBT-01, DEBT-05) | Toàn bộ `apps/api/src` | Module `auth`, `stores`, `bom`, `royalties`, `supply`, `events`; `JwtAuthGuard`, `@Roles()`, `@Tenant()`; service + repository nhận `PoolClient`; interceptor mở `withTenant` | Không file nào trong `src/` vượt 300 dòng; mọi route có Guard; bộ test hiện có vẫn xanh | L | U1-6 |
| U2-4 | Vòng đời royalty đầy đủ (BUG-09, BUG-13) | Module royalties, DDL, web tab Royalty | Bảng `royalty_payments` (số tiền, phương thức, chứng từ, người ghi); `due_date`; `DISPUTED → ISSUED` (bác khiếu nại, có ghi chú); chỉ HQ xác nhận đã thu; giữ lịch sử trạng thái trong bảng riêng | Partner bấm pay → 403; mỗi chuyển trạng thái có một dòng lịch sử với người thực hiện và thời điểm | M | U2-3 |
| U2-5 | Đơn cung ứng thực tế hơn (BUG-11) | Module supply, DDL, web tab Supply | Endpoint huỷ (PENDING/DISPATCHED); nhận hàng theo dòng với `qty_received`; ghi vào kỳ của ngày nhận; MOQ theo nguyên liệu | Huỷ đơn `PENDING` → `CANCELLED`; nhận thiếu 200 g → kiểm kê chỉ cộng số thực nhận | M | U1-3, U2-3 |
| U2-6 | Sổ kho thay cho một dòng kiểm kê mỗi kỳ | DDL `stock_movements`, `bom.engine.ts`, module bom | Mỗi nhập/kiểm kê/huỷ là một bút toán; tồn đầu kỳ N lấy từ tồn cuối kỳ N−1; kiểm kê có trạng thái `SUBMITTED → APPROVED` do partner/HQ duyệt | Sửa tồn cuối sau khi đã duyệt → 409; tồn đầu không nhập tay được | L | U1-3, U1-5 |
| U2-7 | BOM có phiên bản và ngưỡng theo nguyên liệu (BUG-08) | DDL `bom_recipes` (`effective_from`), `ingredients` (`tolerance_pct`), `bom.engine.ts`, giao diện sửa BOM | Tính variance theo BOM hiệu lực trong kỳ; lưu snapshot variance kèm hoá đơn; màn hình BOM cho HQ | Đổi định mức hôm nay không làm đổi variance kỳ đã chốt | M | U1-5 |
| U2-8 | Tái cấu trúc frontend (DEBT-02, BUG-10, SEC-08) | `apps/web/src` | Tách component theo tab; TanStack Query hoặc SWR; xử lý 401 tập trung; SSE qua ticket ngắn hạn; nhập lý do khiếu nại; hiển thị tỉ lệ thật của partner; nút probe RLS dùng endpoint dry-run | Không component nào vượt 250 dòng; token hết hạn → về màn hình đăng nhập; không còn JWT trên URL | M | U1-5 |
| U2-9 | Nâng chất lượng kiểm thử và CI (DEBT-06, DEBT-07, DEBT-10, DEBT-11) | `vitest.config.ts`, `tests/`, `ci.yml`, Dockerfile, thêm ESLint | Database test riêng (schema tạm hoặc Testcontainers); mỗi test tự dựng dữ liệu; coverage đo toàn `src/`; test cho void, PATCH BOM, nhánh 400; `npm ci` cứng; lint trong CI; upload artifact khi lỗi; image chạy non-root, `npm ci --omit=dev` | `make test-integration` không đụng database dev; chạy E2E hai lần liên tiếp đều xanh; CI có bước lint | M | U2-1 |

### Đợt 3 — Tính năng nâng tầm

| Mã | Mục tiêu | File ảnh hưởng | Cách làm | Tiêu chí hoàn thành | Cỡ | Phụ thuộc |
| :-- | :-- | :-- | :-- | :-- | :-: | :-- |
| U3-1 | Quản trị dữ liệu chủ | Module mới `admin`, web | CRUD partner, cửa hàng, user, món, nguyên liệu; mời user qua liên kết đặt mật khẩu | Dựng được một partner + cửa hàng + user mới hoàn toàn qua giao diện, không cần SQL | L | U2-3 |
| U3-2 | Nhập POS thực tế | Module `pos`, DDL | Bảng hoá đơn bán lẻ và dòng hàng; idempotency key; import CSV/webhook; trả hàng; giá bán thực | Gửi lại cùng một lô hai lần → chỉ ghi một lần; trả hàng làm giảm doanh thu thuần | L | U2-3, U1-5 |
| U3-3 | Phân tích và cảnh báo | Module `analytics`, web | Xu hướng shrinkage theo kỳ; xếp hạng cửa hàng; variance theo giá trị; gợi ý đặt hàng từ BOM × doanh số; cảnh báo một lần cho mỗi lần vượt ngưỡng | Biểu đồ 6 kỳ cho từng cửa hàng; gợi ý đặt hàng khớp phép tính tay trên dữ liệu seed | L | U2-6, U2-7 |
| U3-4 | Đa thương hiệu (SaaS thật) | Toàn bộ DDL + policy + JWT | Thêm `org_id` vào mọi bảng và mọi policy; HQ gắn với một org; catalog theo org | Hai org cùng database; HQ org A không thấy bất kỳ dữ liệu nào của org B (test tích hợp) | L | U2-1, U2-3 |
| U3-5 | Công nợ và chứng từ | Module `billing` | Hoá đơn mua hàng từ bếp trung tâm; rebate tính trên giá trị mua; đối soát công nợ theo partner; xuất PDF | Bảng đối soát cộng đúng royalty + mua hàng − rebate − đã trả cho dữ liệu mẫu | L | U2-4, U2-5 |
| U3-6 | Quan sát hệ thống và kiểm toán | `main.ts`, interceptor, DDL `audit_log` | Log JSON có request id; metrics Prometheus; OpenTelemetry; bảng `audit_log` ghi mọi thay đổi BOM/kiểm kê/hoá đơn | Mỗi request có một dòng log với user, tenant, thời lượng; truy được ai đổi định mức và giá trị trước/sau | M | U2-3 |
| U3-7 | Phiên đăng nhập hoàn chỉnh | Module `auth`, web | Access token ngắn + refresh token xoay vòng lưu DB; cookie `httpOnly` qua Route Handler của Next; thu hồi phiên; 2FA cho HQ | Đăng xuất làm vô hiệu refresh token; xoá user → request kế tiếp bị 401 | M | U2-3, U2-8 |

## 5. Năm việc nên làm đầu tiên

1. **U1-1 — Bịt ghi chéo tenant.** Cô lập tenant bằng RLS là lời hứa trung tâm của dự án, và hiện nó sai ở phía ghi: một partner làm thay đổi được hoá đơn của partner khác (SEC-01). Sửa trước mọi thứ khác và thêm test để chứng minh.
2. **U1-2 — Bỏ secret JWT và tài khoản demo mặc định.** Hai thay đổi nhỏ (cỡ S) loại bỏ con đường chiếm quyền HQ không cần kỹ thuật nào ngoài đọc README.
3. **U1-3 + U1-4 — Sửa `received_qty` và quy tắc thiếu kiểm kê.** Hai lỗi này làm sai trực tiếp con số compliance, tức sai tiền rebate. Cả hai đều nhỏ, nằm trong engine/một handler, và có test đơn vị kiểm được ngay.
4. **U1-5 — Chuẩn hoá và khoá kỳ, gỡ `2026-12` hard-code.** Không có khái niệm kỳ đã đóng thì hoá đơn không có ý nghĩa kế toán; đồng thời demo sẽ lỗi thời ngay khi sang tháng 01/2027.
5. **U2-1 — Tách migration và bỏ superuser khỏi runtime.** Đây là điều kiện để tuyên bố "runtime chỉ chạy bằng role bị RLS ràng buộc" trở thành đúng, và là nền cho mọi thay đổi schema ở Đợt 2 (outbox, sổ kho, BOM có phiên bản).

Ngay sau năm việc này nên làm U2-2 (outbox), vì BUG-03 là lỗi duy nhất còn lại khiến người dùng nhận 500 trên thao tác đã thành công.
