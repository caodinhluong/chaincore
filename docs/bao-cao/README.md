# ChainCore — Tóm tắt điều hành

- **Ngày phân tích**: 2026-12-26
- **Commit đã phân tích**: `e5c162f` (nhánh `main`, 2 commit)
- **Quy mô**: 46 file được theo dõi; khoảng 2.430 dòng mã API, 1.740 dòng mã web, 900 dòng test

## Dự án giải bài toán gì

ChainCore là nền tảng vận hành cho **một chuỗi F&B nhượng quyền ba tầng** (Franchisor HQ → Master Partner vùng → cửa hàng). Hệ thống làm bốn việc: (1) so tiêu hao nguyên liệu lý thuyết theo định mức BOM với tiêu hao thực tế từ kiểm kê để phát hiện thất thoát; (2) tính và theo dõi hoá đơn phí nhượng quyền hàng tháng; (3) quản lý đơn cung ứng từ bếp trung tâm; (4) cô lập dữ liệu giữa các partner bằng PostgreSQL Row-Level Security. Backend là NestJS + PostgreSQL + Redpanda, frontend là một trang Next.js.

## Trạng thái thực tế

| Hạng mục | Kết quả trong phiên phân tích |
| :-- | :-- |
| Unit test engine (11 test) + coverage | Đã chạy: 11/11 đạt, 97,87% dòng trên `src/engines/**` — khớp README |
| Unit test web (3 test), typecheck API và web, `next build` | Đã chạy: tất cả đạt; First Load JS 116 kB — khớp README |
| Integration (4), stress (3), E2E (3) | **Chưa kiểm chứng được**: cần PostgreSQL + Redpanda, máy phân tích không có và không được dùng Docker |
| Toàn bộ mã nguồn, cấu hình, CI, tài liệu | Đã đọc đầy đủ từng file |

> **Cập nhật 2026-12-27:** phần dưới mô tả commit `e5c162f`. Bốn vấn đề đầu trong "Năm vấn đề lớn nhất" đã sửa ở Đợt 1; vấn đề số 5 đã sửa ở Đợt 2 (phần nền). Phiên đăng nhập thu hồi được và màn hình quản trị: xem báo cáo 07. Danh mục, giá và định mức theo tháng: xem báo cáo 08.

Đây là một bản demo portfolio hoàn chỉnh về luồng, nhưng **chưa an toàn để dùng với dữ liệu thật** do các vấn đề nêu dưới.

## Năm điểm mạnh thật

1. **RLS phía đọc được làm đúng**: role runtime `chaincore_app` không superuser, không sở hữu bảng; ngữ cảnh tenant đặt bằng `set_config(..., true)` bên trong transaction; mặc định từ chối khi thiếu ngữ cảnh; không thấy đường rò qua connection pool (`apps/api/src/db/rls.service.ts:324-351`).
2. **Logic miền tách thành hàm thuần** (`apps/api/src/engines/`), có unit test với số liệu cụ thể và coverage cao.
3. **Tương tranh trên chứng từ được xử lý cẩn thận**: advisory lock + unique index một phần cho hoá đơn; `SELECT ... FOR UPDATE` cho mọi chuyển trạng thái (`apps/api/src/app.controller.ts:521-533`, `:647`, `:919`).
4. **Chi tiết an toàn nhỏ được chú ý**: truy vấn tham số hoá toàn bộ, so sánh hằng thời gian, CSV chống formula injection, doanh thu do server tính từ giá niêm yết.
5. **Có đủ khung kiểm thử 5 tầng và CI** chạy được end-to-end bằng Docker Compose (theo mã; chưa xác minh kết quả CI).

## Năm vấn đề lớn nhất

1. **Ghi chéo tenant không bị chặn** (SEC-01, SEC-02): PARTNER ghi được doanh số/đơn cung ứng vào cửa hàng của partner khác; STORE gửi `partnerId` giả để giấu doanh thu khỏi partner chủ quản. Nguyên nhân: `WITH CHECK` chỉ kiểm một cột và controller tin `partnerId` từ body (`rls.service.ts:219-223`, `app.controller.ts:369-373`).
2. **Secret JWT và tài khoản HQ mặc định công khai** (SEC-03, SEC-04): thiếu `JWT_SECRET` thì API dùng chuỗi có sẵn trong mã; tài khoản demo được seed mặc định và tự tạo lại (`auth.engine.ts:19-25`, `rls.service.ts:309-311`).
3. **Con số tuân thủ (và tiền rebate) không đáng tin** (BUG-01, BUG-02): không nộp kiểm kê thì được coi là đạt; lượng nhập kho đã cộng bị ghi đè bởi lần nộp kiểm kê sau (`bom.engine.ts:93-95`, `app.controller.ts:455-457`).
4. **Không có khái niệm đóng kỳ** (BUG-04): kỳ là chuỗi tự do, chốt được kỳ tương lai; doanh số ghi sau khi chốt không bao giờ bị tính phí; kỳ `2026-12` hard-code ở 9 chỗ.
5. **Process API giữ quyền superuser và ghi kép DB + Kafka không outbox** (SEC-05, BUG-03): đăng nhập, `/health`, ghi log sự kiện và DDL đều chạy bằng superuser; broker lỗi giữa chừng làm request đã commit trả 500.

## Mục lục

| Báo cáo | Nội dung |
| :-- | :-- |
| [01 — Nghiệp vụ](01-nghiep-vu.md) | Vai trò và ma trận quyền, mô hình miền, quy trình, 29 quy tắc nghiệp vụ, ví dụ tính tay, khoảng trống nghiệp vụ |
| [02 — Kiến trúc](02-kien-truc.md) | Sơ đồ thành phần, mô hình dữ liệu vật lý và RLS, 22 API, luồng kỹ thuật, tương tranh, bảo mật, frontend, vận hành, đánh giá ADR |
| [03 — Công nghệ](03-cong-nghe.md) | Phiên bản chính xác, đánh giá cách dùng, chiến lược kiểm thử và kết quả chạy thật, CI, biến môi trường |
| [05 — Kết quả nâng cấp Đợt 1](05-ket-qua-nang-cap-dot-1.md) | Đã sửa gì, bằng chứng, lưu ý khi nâng cấp, phần còn lại |
| [06 — Kết quả nâng cấp Đợt 2, phần nền](06-ket-qua-nang-cap-dot-2.md) | Tách quyền cơ sở dữ liệu, outbox cho sự kiện, bằng chứng, lưu ý khi nâng cấp |
| [07 — Kết quả: tài khoản, phiên đăng nhập và quản trị](07-ket-qua-tai-khoan-va-phien.md) | Thu hồi phiên, đổi mật khẩu, màn hình quản trị của HQ, bằng chứng, phần còn lại |
| [08 — Kết quả: danh mục, giá và định mức theo tháng](08-ket-qua-danh-muc-va-dinh-muc-theo-thang.md) | Màn hình danh mục của HQ, giá và định mức có hiệu lực theo tháng, phân tích lưu kèm hoá đơn, bằng chứng, phần còn lại |
| [09 — Kết quả: lịch sử thanh toán hoá đơn](09-ket-qua-lich-su-thanh-toan-hoa-don.md) | Sổ thu, hoàn, khiếu nại và huỷ của từng hoá đơn, hạn trả, bằng chứng, lưu ý khi nâng cấp, phần còn lại |
| [10 — Kết quả: đơn cung ứng và ngưỡng hao hụt](10-ket-qua-don-cung-ung-va-nguong-hao-hut.md) | Nhận thiếu, HQ kiểm tra, huỷ đơn, ngưỡng riêng từng nguyên liệu, bằng chứng, phần còn lại |
| [04 — Đánh giá và lộ trình nâng cấp](04-danh-gia-va-lo-trinh-nang-cap.md) | Đối chiếu README ↔ mã, 9 mục bảo mật + 13 lỗi + 13 nợ kỹ thuật, lộ trình 3 đợt, 5 việc làm trước |
