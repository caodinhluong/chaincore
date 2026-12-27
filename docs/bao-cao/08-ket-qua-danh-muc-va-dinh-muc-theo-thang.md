# ChainCore — Kết quả: danh mục, giá và định mức theo tháng

- **Ngày:** 2026-12-27
- **Nền:** `main` tại `af6d8e2` (đã gộp phần tài khoản, phiên và quản trị)
- **Phạm vi:** U2-7 (định mức có hiệu lực theo tháng, lưu phân tích kèm hoá đơn, màn hình cho HQ) và phần còn lại của U3-1 (món, nguyên liệu). Sửa BUG-08. Ngưỡng hao hụt riêng cho từng nguyên liệu (`tolerance_pct`) trong U2-7 chưa làm.

## 1. Tóm tắt

Trước đợt này, thêm một món phải viết SQL, và đổi một định mức hôm nay làm đổi luôn phân tích của mọi tháng cũ. Nay HQ làm việc đó ở tab **Catalog**. Mỗi thay đổi về giá và định mức có hiệu lực **từ một tháng**, tháng đã qua giữ nguyên.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| Thêm món, nguyên liệu, dòng định mức bằng SQL | HQ thêm và sửa trên màn hình |
| Đổi định mức làm đổi phân tích của mọi tháng | Chỉ đổi từ tháng được chọn; có thể đặt trước tối đa 12 tháng và rút lại |
| Mỗi món có một giá duy nhất | Giá có hiệu lực theo tháng. Doanh số nhập muộn được tính theo giá của đúng tháng đó |
| Không có cách ngừng bán một món | Ngừng bán, bán lại từ một tháng. Cửa hàng không phải kiểm kê cho món không còn bán |
| Phân tích của tháng đã chốt được tính lại mỗi lần xem | Lưu cùng hoá đơn lúc chốt. Đổi giá vốn, tên hay tỉ lệ phí không ảnh hưởng nữa |
| Có doanh số mà không có định mức nào vẫn được rebate | Không được rebate, vì không có gì để đối chiếu |
| Ô chọn món và nguyên liệu mặc định theo mã số của dữ liệu demo | Lấy từ danh mục thật. Món đang chọn mà bị ngừng bán thì phải chọn lại, không tự nhảy sang món khác |

**Cơ sở dữ liệu tự chặn**, không chỉ API: chỉ HQ ghi được danh mục, và kể cả HQ cũng không sửa được giá hay định mức của tháng đã qua.

Nguyên liệu đang nằm trong định mức của món còn bán thì không ngừng dùng được. Nếu cho phép, cửa hàng phải kiểm kê thứ mà họ không đặt được.

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API, unit web, typecheck | 18/18, 7/7, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 45/45, trong đó 7 test mới |
| Tải đồng thời | 4/4 |
| E2E trên Chromium, chạy với stack vừa nâng cấp | 5/5, thêm kịch bản từ tạo nguyên liệu đến bán và ngừng bán một món |
| Nâng cấp từ `main` đang có dữ liệu và một hoá đơn đã chốt | Không mất dòng nào; phân tích của 3 cửa hàng × 2 tháng giống hệt trước khi nâng cấp |
| Test có bắt được lỗi không | Phá 8 chỗ khác nhau, lần nào test cũng hỏng |

**Đánh giá độc lập** tìm ra 13 điểm. Những điểm đáng kể:

1. **"Bán lại" một món làm đổi các tháng đã qua**, khiến cửa hàng mất rebate của tháng chưa chốt. Bản đầu chỉ ghi "ngừng bán từ tháng nào". Nay việc bán hay ngừng là một phần của giá theo tháng.
2. **Tháng không có định mức vẫn được rebate** dù không kiểm kê gì. Đã sửa.
3. **Đổi giá làm doanh số nhập muộn của tháng cũ tính theo giá mới.** Đã sửa.
4. Bán lại một món khi nguyên liệu của nó đã ngừng dùng. Nay bị từ chối, có nêu tên nguyên liệu.
5. "Ngừng bán" chỉ chọn được tháng đang chạy, nên cửa hàng không nhập được doanh số đầu tháng. Nay chọn được tháng, mặc định là tháng sau.
6. Kế hoạch đã đặt trước không rút lại được. Nay rút được, và màn hình nhắc khi còn kế hoạch phía sau.
7. Món đang chọn biến mất thì ô chọn tự nhảy sang món đầu tiên, dễ ghi nhầm doanh số. Đã sửa.

Lượt đánh giá thứ hai xác nhận các bản sửa và tìm thêm một lỗi mới: khi thêm món, từ nguyên liệu thứ hai trở đi màn hình gợi ý tháng sau, nên định mức tháng đầu bị thiếu. Đã sửa, có test.

Điểm **không sửa, giữ có chủ ý**: món không có định mức vẫn bán được, vì hàng bán lại như nước đóng chai vốn không có. Doanh số của món đó không được đối chiếu nhưng vẫn tính vào rebate. Màn hình nhắc HQ ở từng món như vậy.

## 4. Lưu ý khi nâng cấp

- **Sao lưu trước.** Bản cũ không chạy được trên cơ sở dữ liệu đã nâng cấp; muốn quay lại phải khôi phục bản sao lưu.
- Giá và định mức đang có được giữ nguyên cho mọi tháng. Món đang có giá 0 sẽ thành "không bán"; bước `migrate` liệt kê các món này trong log.
- Tháng đã chốt **trước** khi nâng cấp không có phân tích lưu kèm. Màn hình ghi rõ là tính theo giá vốn và tỉ lệ hôm nay. Hoá đơn không đổi.
- Món mới chỉ bán được từ tháng HQ thêm vào. Cửa hàng mới dùng hệ thống không nhập được doanh số của tháng trước đó.
- Client khác gọi API: đổi giá qua `PATCH /v1/admin/menu-items/:id/price`; `GET /v1/catalog` có thêm `menuPrices` và `plannedRecipes`.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Lịch sử thanh toán hoá đơn (U2-4) | Huỷ một hoá đơn đã trả không ghi lại khoản đã thu |
| Huỷ đơn, nhận hàng thiếu (U2-5) | Đơn chỉ đi một chiều |
| Giá vốn nguyên liệu theo tháng | Đổi giá vốn áp dụng cho mọi tháng chưa chốt. Số tiền trên hoá đơn không phụ thuộc giá vốn |
| Ngưỡng hao hụt riêng cho từng nguyên liệu (U2-7) | Mọi nguyên liệu dùng chung ngưỡng 8% và 5% |
| Nhật ký thay đổi trong cơ sở dữ liệu (U3-6) | Ai đổi giá, đổi định mức chỉ có trong log của API |
| Token trong cookie `httpOnly`, xác thực hai lớp (U3-7) | Mã độc chèn vào trang có thể đọc token |
| Tách `app.controller.ts` và các tab còn lại của web (U2-3, U2-8) | Hai file này vẫn lớn |

Đổi định mức ngay trong tháng đang chạy áp dụng cho **cả tháng**, kể cả doanh số đã nhập. Màn hình có cảnh báo và mặc định chọn tháng sau.

Chưa chạy: CI trên GitHub với các thay đổi này.
