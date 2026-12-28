# ChainCore — Kết quả: đơn cung ứng và ngưỡng hao hụt

- **Ngày:** 2026-12-28
- **Nền:** `main` tại `7ecafb9` (đã gộp phần lịch sử thanh toán hoá đơn)
- **Phạm vi:** U2-5, BUG-11 và phần còn lại của U2-7 (ngưỡng riêng từng nguyên liệu). Quyết định thiết kế: [ADR-007](../adr/007-checked-deliveries-and-limits-per-ingredient.md).

## 1. Tóm tắt

Trước đợt này, xác nhận giao hàng luôn cộng đủ số đã đặt vào kho, kể cả khi hàng về thiếu. Phần thiếu đó sau này hiện thành hao hụt của cửa hàng. Nay cửa hàng ghi số **thực nhận**, và HQ kiểm tra phần thiếu trước khi chốt tháng. Đơn cũng huỷ được.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| Giao hàng luôn cộng đủ số đã đặt | Ghi số thực nhận từng dòng; nhận thiếu phải nêu lý do |
| Xác nhận nhầm không sửa được | HQ sửa được khi tháng chưa chốt; số cửa hàng đã khai vẫn hiện bên cạnh |
| Không huỷ được đơn | Huỷ kèm lý do. Khi hàng đã xuất kho thì chỉ HQ huỷ được |
| Mọi nguyên liệu đặt tối thiểu 100 | Mỗi nguyên liệu có mức riêng |
| Mọi nguyên liệu dùng chung ngưỡng 8% và 5% | Mỗi nguyên liệu có ngưỡng cảnh báo và ngưỡng được rebate riêng, hiện ngay trong bảng phân tích |

Mức mặc định giữ nguyên như cũ, nên không có số liệu nào đổi khi nâng cấp.

**Vì sao HQ phải kiểm tra phần thiếu.** Lượng dùng = tồn đầu + nhận − tồn cuối. Cửa hàng khai nhận ít hơn thực tế thì lượng dùng trông thấp đi, hao hụt thật bị che và cửa hàng được rebate, trong khi mọi số đếm trên kệ đều đúng. Trong một ví dụ thử, cách này đem lại 1.866.000đ. Vì vậy tháng còn phiếu thiếu chưa được HQ kiểm tra thì **chưa chốt được**.

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API, unit web, typecheck | 20/20 (coverage 99,32%), 8/8, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 57/57, trong đó 6 test mới |
| Tải đồng thời | 4/4 |
| E2E trên Chromium, trên bản cài mới | 5/5, có nhận thiếu, HQ sửa số và huỷ đơn |
| Nâng cấp từ `main` có một đơn đã giao và một đơn đang đi | Không mất dòng nào; phân tích của 3 cửa hàng × 2 tháng không đổi, chỉ thêm hai trường ngưỡng |
| API bản cũ còn chạy trên cơ sở dữ liệu đã nâng cấp | Lệnh giao hàng kiểu cũ bị từ chối, đơn không đổi |
| Test có bắt được lỗi không | Phá 9 chỗ khác nhau, lần nào test cũng hỏng |

**Đánh giá độc lập** hai lượt, không có lỗi nặng. Những điểm đáng kể, đều đã sửa trừ điểm 5:

1. Cửa hàng khai nhận thiếu để được rebate (nêu ở mục 2). Bước kiểm tra của HQ ra đời từ đây.
2. Sau khi nhận hàng, tab phân tích có thể hiện số liệu của cửa hàng khác, và lần kiểm kê tiếp theo lưu nhầm chỗ.
3. Ngưỡng có hai số lẻ (5,25%) không bao giờ khớp đúng, vì mức chênh được làm tròn một số lẻ. Nay ngưỡng chỉ nhận một số lẻ.
4. Biểu mẫu kiểm tra mở từ trước có thể xoá số mà đồng nghiệp vừa sửa. Nay yêu cầu đó bị từ chối.
5. Cửa hàng **không xác nhận** đơn thì không bị chặn. Xem mục 5.

Lượt thứ hai cũng chạy 80 vòng kiểm tra, chốt, huỷ và kiểm kê cùng lúc: tồn kho luôn đúng.

## 4. Lưu ý khi nâng cấp

- **Sao lưu trước.** Bản cũ không xác nhận được giao hàng trên cơ sở dữ liệu đã nâng cấp.
- Đơn đã giao từ trước được coi là nhận đủ, vì bản cũ đã cộng đủ vào kho.
- Đối tác tự chốt tháng có thể gặp thông báo phải chờ HQ kiểm tra phiếu thiếu.
- Đổi ngưỡng áp dụng cho **mọi tháng chưa chốt**, nên có thể đổi kết quả rebate. Tháng đã chốt giữ ngưỡng cũ.
- Ngưỡng cảnh báo cũng áp dụng khi dùng **ít hơn** định mức: nới ngưỡng này là nới cả hai chiều.
- Client khác gọi API: `/deliver` không kèm dòng hàng vẫn là nhận đủ như trước; có thêm `/cancel` và `/check`; CSV phân tích có thêm 2 cột ở cuối.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Đơn đã giao mà cửa hàng không xác nhận | Hàng được cộng vào tháng xác nhận. Xác nhận muộn làm tháng này trông tốt hơn và tháng sau xấu đi. HQ thấy đơn còn `DISPATCHED` nhưng hệ thống không nhắc |
| Nhận nhiều hơn số đặt | Phải tạo đơn riêng cho phần dư |
| Giao một đơn làm nhiều chuyến | Chỉ xác nhận được một lần |
| Giá vốn nguyên liệu theo tháng | Đổi giá vốn áp dụng cho mọi tháng chưa chốt |
| Nhật ký thay đổi giá, định mức, ngưỡng trong cơ sở dữ liệu (U3-6) | Chỉ có trong log của API |

Chưa chạy: CI trên GitHub với các thay đổi này.
