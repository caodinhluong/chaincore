# ChainCore — Kết quả nâng cấp Đợt 2, phần nền

- **Ngày:** 2026-12-27
- **Nền:** `main` tại `54b42d0` (đã gộp Đợt 1)
- **Phạm vi:** U2-1 (tách migration, bỏ quyền chủ cơ sở dữ liệu khỏi API), U2-2 (outbox cho sự kiện), nâng phiên bản action trong CI, cùng các phần của U2-9 đụng đến cùng file

## 1. Tóm tắt

Trước đợt này, Redpanda treo thì thao tác ghi treo theo quá 30 giây dù dữ liệu đã lưu, và API giữ tài khoản có toàn quyền trên cơ sở dữ liệu. Nay thao tác ghi không chờ Redpanda, sự kiện không mất và không trùng, còn API chỉ có đúng những quyền nó dùng.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| API tự tạo và sửa bảng mỗi lần khởi động, bằng tài khoản superuser | Bước `migrate` chạy một lần rồi thoát, giữ tài khoản chủ. API chỉ có `APP_DATABASE_URL` và không chịu khởi động bằng tài khoản mạnh hơn |
| Cấu trúc bảng nằm trong mã, không có phiên bản | 3 file SQL trong `apps/api/migrations`, có ghi nhận đã chạy và phát hiện file bị sửa |
| Mật khẩu của role `chaincore_app` nằm trong mã nguồn | Lấy từ `APP_DB_PASSWORD`, `make env` tự sinh. Bản nâng cấp tự thay mật khẩu cũ |
| Role của API đọc được bảng `users`, xoá được hoá đơn | Quyền cấp theo từng bảng, từng cột. Đăng nhập qua hai hàm chỉ trả về một tài khoản theo email |
| Dòng hàng của đơn cung ứng không có RLS | Ai thấy đơn mới thấy dòng hàng |
| Gửi sự kiện sau khi lưu, ngay trong request | Sự kiện lưu cùng giao dịch với dữ liệu, gửi sau. Redpanda hỏng thì sự kiện chờ |
| Cơ sở dữ liệu lỗi thì bên nhận bỏ luôn sự kiện, gửi lại thì ghi trùng | Nhận lại cho đến khi ghi được, mỗi sự kiện chỉ ghi một lần. Tin nhắn hỏng được bỏ qua và ghi log |
| Chạy nhiều API thì chỉ một API đẩy sự kiện ra màn hình | Mọi API đều nhận và đẩy |
| `/health` luôn báo Redpanda tốt | Kiểm tra thật mỗi 10 giây, kèm số sự kiện đang chờ (`eventsPending`) |
| Khiếu nại hoá đơn, tạo đơn, xuất hàng không phát sự kiện | Đều phát, màn hình khác tự cập nhật |
| Test tích hợp xoá sạch cơ sở dữ liệu đang dùng | Mỗi bộ test tự tạo và xoá cơ sở dữ liệu riêng |
| Image API chạy bằng root, mang theo thư viện phát triển | Chạy bằng người dùng `node`, chỉ còn thư viện cần thiết |
| Next.js 15.1.7 có lỗ hổng nghiêm trọng, gồm cả chạy mã từ xa trên máy chủ web | Next.js 15.5.31. `npm audit --omit=dev` không còn cảnh báo ở cả API và web |

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API, unit web, typecheck, build | 16/16, 5/5, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 25/25 |
| Tải đồng thời | 4/4 |
| E2E trên Chromium, chạy với stack `make demo` | 3/3 |
| Test có bắt được lỗi không | Phá lần lượt 4 phần (chống trùng, nhận lại, quyền, RLS dòng hàng), lần nào test cũng hỏng |

**Diễn tập trên Docker Compose thật:**

| Tình huống | Kết quả |
| :-- | :-- |
| Nâng cấp từ bản Đợt 1 đang có dữ liệu | Không mất dòng nào, mật khẩu role được thay |
| Redpanda treo | 23 thao tác ghi đều thành công, chậm nhất 176 ms |
| Khởi động lại API trong lúc Redpanda treo | API vẫn chạy, ghi bình thường |
| Redpanda chạy lại | 31 sự kiện chờ được gửi hết trong 2 giây, đủ và không trùng |
| Redpanda bị tắt hẳn rồi bật lại | Đủ và không trùng, hết hàng chờ sau 4 giây |
| PostgreSQL khởi động lại khi có màn hình đang mở | Màn hình tiếp tục nhận sự kiện |
| Khởi động lại API | Dừng trong 0,8–1,5 giây, sự kiện chạy tiếp sau chưa đến 1 giây |
| Dừng API khi Redpanda đang treo | 2 đến 7 giây |
| Cơ sở dữ liệu trống, `make up` | Không có tài khoản nào, bản web không chứa mật khẩu demo |

**Đánh giá độc lập** chạy thật API qua một proxy gây lỗi và ba API cùng lúc, với 32.793 đơn bán: không sự kiện nào mất hay trùng. Có 7 điểm cần sửa, đã sửa hết. Ba điểm nặng nhất:

1. Khởi động lại API làm sự kiện đứng khoảng 26 giây, vì bên nhận cũ rời nhóm quá chậm.
2. API không dừng được khi có một kết nối gửi yêu cầu liên tục. Lỗi này có từ trước.
3. Lần `make up` đầu tiên có thể hỏng vì bước `migrate` chạy khi PostgreSQL còn đang khởi tạo. Đây là suy luận từ mã, chưa tái hiện được.

## 4. Lưu ý khi nâng cấp

- **Dừng bản cũ trước.** Bản cũ tự sửa bảng khi khởi động nên không chạy song song với bản mới được.
- **Chạy `make env` hoặc `make up`** để có `APP_DB_PASSWORD`. Thiếu biến này Docker Compose sẽ báo lỗi và không chạy.
- Đọc log của `chaincore-migrate` ở lần đầu. Các cảnh báo về dữ liệu cũ nay nằm ở đó.
- Không dùng Docker Compose thì phải tự chạy `npm run migrate` trước khi chạy API.
- Client khác gọi API: các câu trả lời không còn `eventTransport`; trong `/health`, `rlsPoliciesActive` đổi thành `rlsProtectedTables`.
- Sau này thêm bảng mới thì file migration phải tự cấp quyền cho `chaincore_app`.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Thu hồi token, bỏ token trên URL của SSE (U2-8) | Token còn hiệu lực đến khi hết hạn 12 giờ |
| Màn hình tạo đối tác, cửa hàng, tài khoản, đổi mật khẩu (U3-1) | Ngoài chế độ demo phải thêm bằng SQL |
| Lịch sử thanh toán hoá đơn (U2-4) | Huỷ một hoá đơn đã trả không ghi lại khoản đã thu |
| Huỷ đơn, nhận hàng thiếu (U2-5) | Đơn chỉ đi một chiều, nhận đủ hoặc không nhận |
| BOM có phiên bản (U2-7) | HQ đổi định mức thì phân tích tháng cũ hiển thị khác, hoá đơn đã chốt không đổi |
| Cảnh báo thất thoát khi doanh số thay đổi (BUG-07) | Cảnh báo chỉ phát khi nộp kiểm kê |
| Tách module API, thêm lint (U2-3, một phần U2-9) | `app.controller.ts` vẫn là một file lớn |
| Nâng `vitest` lên bản 5 | Công cụ test còn cảnh báo bảo mật. Nó không có trong bản chạy thật |
| Dọn `stream_events_log` | Bảng lớn dần, chưa có thời hạn lưu |

RLS tin vào vai trò mà API đặt cho mỗi giao dịch. Nó chặn lỗi quên bộ lọc, không chặn được người chạy được SQL tuỳ ý bằng `chaincore_app`.

Chưa chạy: CI trên GitHub với các thay đổi này.
