# ChainCore — Kết quả nâng cấp Đợt 1

- **Ngày:** 2026-12-27
- **Nền:** `main` tại `e5c162f`
- **Phạm vi:** U1-1 đến U1-8, thêm quy tắc "chỉ HQ xác nhận đã thu tiền"

## 1. Tóm tắt

Trước đợt này, một đối tác có thể làm tăng hoá đơn của đối tác khác, ai đọc README cũng tự ký được token HQ, và số tiền phí có thể sai mà không ai biết. Các lỗi đó đã được tái hiện trên hệ thống thật, sửa, và khoá lại bằng test.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| PARTNER ghi được doanh số, đơn cung ứng vào cửa hàng của đối tác khác | API trả 404. Cơ sở dữ liệu tự từ chối bằng khoá ngoại ghép `(store_id, partner_id)`, kể cả khi API có lỗi |
| Client gửi `partnerId` giả để giấu doanh thu | API không nhận trường này nữa (400), luôn lấy đối tác từ cửa hàng |
| Có secret JWT mặc định nằm trong mã | Thiếu secret, secret dưới 32 ký tự hoặc secret cũ đã công khai thì API không khởi động. `make env` tự tạo secret riêng |
| Tài khoản demo luôn được tạo | Chỉ có khi chạy `make demo`. Bản web thường không chứa mật khẩu demo |
| Dò mật khẩu không giới hạn, băm 10.000 vòng | 5 lần/phút cho mỗi cặp địa chỉ và tài khoản, 30 lần/phút cho mỗi địa chỉ. Băm 600.000 vòng, mật khẩu cũ tự nâng cấp khi đăng nhập |
| Không kiểm kê vẫn được giảm phí 1,5% | Thiếu kiểm kê một nguyên liệu là không đạt (`MISSING_AUDIT`). Kho hao mà không bán gì cũng không đạt (`UNEXPECTED_USAGE`) |
| Nộp kiểm kê làm mất số hàng đã nhận | Số hàng nhận chỉ đổi khi xác nhận giao hàng |
| Chốt được kỳ `abc`, `2099-01`; ghi thêm doanh số sau khi chốt | Chỉ chốt tháng đã kết thúc (giờ Việt Nam). Tháng đã chốt từ chối doanh số và kiểm kê cho đến khi HQ huỷ hoá đơn |
| Đối tác tự bấm "đã trả" hoá đơn của mình | Chỉ HQ xác nhận |
| Dữ liệu sai trả lỗi 500 | Trả 400 hoặc 404. Cơ sở dữ liệu quá tải trả 503 |
| Truy vấn không giới hạn thời gian, tắt đột ngột | Giới hạn 15 giây, tắt mềm khi nhận SIGTERM |
| Giao diện cố định kỳ `2026-12` | Có ô chọn tháng, hiện rõ tháng đã khoá |

**Hàng về sau cuối tháng:** số lượng ghi vào tháng xác nhận nhận hàng, không phải tháng đặt hàng. Nếu ghi vào tháng đặt, hàng sẽ nằm sau lần kiểm kê cuối tháng và bị tính là thất thoát. Vì vậy cửa hàng cần xác nhận ngay ngày hàng về.

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API | 16/16, phủ 98,78% engine |
| Unit web, typecheck, build | 5/5, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 13/13 |
| Tải đồng thời, có cả doanh số ghi đúng lúc chốt kỳ | 4/4 |
| E2E trên Chromium, chạy với stack `make demo` | 3/3 |
| Chế độ thường trên cơ sở dữ liệu trống | Không có tài khoản nào, mật khẩu demo bị từ chối |
| Test có bắt được lỗi không | Bỏ lần lượt 5 phần sửa sau đánh giá, lần nào bộ test cũng hỏng |

**Diễn tập nâng cấp:** bản cũ tạo dữ liệu hỏng thật, rồi bản mới khởi động trên chính cơ sở dữ liệu đó. Không mất dòng nào. Dòng ghi chéo được trả về đúng chủ cửa hàng, hoá đơn `abc` và `2099-01` huỷ được, đăng nhập cũ vẫn dùng được.

**Đánh giá độc lập** tìm ra 15 điểm, đã sửa hết. Ba điểm nặng nhất:

1. Hoá đơn mà bản cũ chốt giữa tháng và đã trả sẽ khoá cửa hàng, không ai mở được. Nay HQ huỷ được riêng loại này.
2. Mất kết nối cơ sở dữ liệu giữa một request làm sập cả API.
3. Hàng về muộn bị cộng ngược vào tháng đã kiểm kê.

## 4. Lưu ý khi nâng cấp

- **Đọc cảnh báo của lần khởi động đầu tiên.** API liệt kê dòng ghi sai đối tác, hoá đơn chốt sớm cần huỷ, và tài khoản còn dùng mật khẩu demo.
- **Dừng bản cũ trước khi chạy bản mới**, vì lần khởi động đầu tiên thay đổi cấu trúc bảng.
- Mọi người phải đăng nhập lại vì secret đổi.
- `AUTO_SEED` trong `.env` cũ không còn tác dụng với Docker Compose; dùng `make demo` hoặc `DEMO=true`.
- Client khác gọi API phải bỏ `partnerId` và `receivedQty`.
- Địa chỉ web khác `localhost` phải khai trong `WEB_ORIGINS`. Có reverse proxy thì đặt `TRUSTED_PROXY_HOPS`.
- Nếu hoá đơn chốt sớm đã được trả tiền, huỷ nó không ghi lại khoản đã thu. HQ phải tự đối trừ khi chốt lại.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Outbox cho sự kiện (U2-2) | **Redpanda treo thì request ghi cũng treo theo**, dù dữ liệu đã lưu. `/health` vẫn báo tốt |
| Migration riêng, bỏ quyền superuser của API (U2-1) | API vẫn giữ tài khoản chủ cơ sở dữ liệu; mật khẩu role `chaincore_app` nằm trong mã |
| Màn hình tạo đối tác, cửa hàng, tài khoản, đổi mật khẩu | Ngoài chế độ demo phải thêm bằng SQL |
| Thu hồi token, bỏ token trên URL của SSE (U2-8) | Token còn hiệu lực đến khi hết hạn 12 giờ |
| BOM có phiên bản (U2-7) | HQ đổi định mức thì phân tích tháng cũ hiển thị khác, hoá đơn đã chốt không đổi |

Chưa chạy: CI trên GitHub (chưa đẩy mã), và giao diện trên Firefox thật.

Việc nên làm tiếp: U2-1 rồi U2-2.
