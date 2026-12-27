# ChainCore — Kết quả: tài khoản, phiên đăng nhập và quản trị

- **Ngày:** 2026-12-27
- **Nền:** `main` tại `d4ad8e9` (đã gộp Đợt 2 phần nền và bản vá Next.js)
- **Phạm vi:** phần phiên đăng nhập và token của U2-8, U3-1 (đối tác, cửa hàng, tài khoản), phần thu hồi phiên của U3-7

## 1. Tóm tắt

Trước đợt này, khoá hay xoá một tài khoản thì phiên cũ vẫn dùng được tối đa 12 giờ, và muốn thêm đối tác hay tài khoản phải viết SQL. Nay phiên bị chấm dứt ngay ở yêu cầu kế tiếp, và HQ làm mọi việc đó trên màn hình.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| Token mang sẵn vai trò, có hiệu lực 12 giờ bất kể chuyện gì | Token chỉ là mã phiên. Vai trò và phạm vi đọc từ cơ sở dữ liệu ở mỗi yêu cầu |
| "Đăng xuất" chỉ xoá token ở trình duyệt | Đăng xuất xoá phiên trên máy chủ. Các tab khác của trình duyệt cũng thoát theo |
| Token nằm trên URL của luồng sự kiện trực tiếp | Token chỉ đi trong header |
| Phiên hết hạn thì màn hình báo lỗi rời rạc | Về màn hình đăng nhập, có lời giải thích |
| Không đổi được mật khẩu | Ai cũng tự đổi được; các phiên khác của tài khoản đó kết thúc |
| Thêm đối tác, cửa hàng, tài khoản bằng SQL | Tab **Administration** cho HQ: thêm, sửa, đặt lại mật khẩu, khoá và mở tài khoản |
| Không có cách tạo tài khoản HQ đầu tiên | `make admin EMAIL=...`, dùng được cả khi HQ quên mật khẩu |
| Tài khoản thiếu đối tác hoặc cửa hàng vẫn đăng nhập được | Cơ sở dữ liệu không cho phép |

Tài khoản mới nhận **mật khẩu tạm**, chỉ hiện một lần. Đăng nhập bằng mật khẩu này chỉ làm được một việc là đặt mật khẩu mới (từ 12 ký tự).

Cơ sở dữ liệu tự chặn, không chỉ API: chỉ HQ ghi được đối tác, cửa hàng, tài khoản. API không bao giờ đọc được mã băm mật khẩu ngoài lúc đăng nhập và đổi mật khẩu.

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API, unit web, typecheck, build | 17/17, 6/6, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 38/38, trong đó 13 test mới |
| Tải đồng thời | 4/4 |
| E2E trên Chromium, chạy với stack `make demo` | 4/4, thêm một kịch bản đi từ tạo đối tác đến khoá tài khoản |
| Test có bắt được lỗi không | Phá 9 chỗ khác nhau, lần nào test cũng hỏng |
| Nâng cấp từ `main` đang có dữ liệu (Docker Compose) | Không mất dòng nào; token cũ bị từ chối, phải đăng nhập lại |
| Cơ sở dữ liệu trống, `make up` rồi `make admin` | Tạo được HQ đầu tiên và đăng nhập được |

**Đánh giá độc lập** tìm ra 7 điểm, đã xử lý hết:

1. **Có thể làm sập API.** Một trình duyệt ngừng đọc luồng trực tiếp rồi đăng xuất thì sự kiện kế tiếp làm cả API dừng. Đã sửa.
2. **Tài khoản HQ vừa bị khoá vẫn kịp chiếm quyền.** Yêu cầu "đặt lại mật khẩu" gửi ngay trước lúc bị khoá vẫn chạy xong và trả về mật khẩu tạm của HQ khác. Nay mọi thay đổi quản trị kiểm tra lại phiên ngay trước khi ghi.
3. Đăng xuất ở một tab, tab khác vẫn hiện dữ liệu cũ và mọi thao tác đều lỗi. Đã sửa.
4. Sửa tên một tài khoản trên màn hình làm người đó bị đăng xuất, và có thể trả lại vai trò cũ nếu màn hình chưa tải lại. Nay chỉ gửi những ô đã sửa.
5. Đăng nhập đúng lúc HQ sửa tài khoản đó đôi khi trả lỗi 500 do hai bên khoá chéo nhau. Đã sửa.
6. Thông báo lỗi của phiên cũ có thể hiện ra sau khi đăng nhập lại. Đã sửa, chưa có test riêng.
7. Xoá cửa hàng hoặc đối tác bằng SQL sẽ bị từ chối nếu còn tài khoản. Giữ nguyên, đã ghi vào tài liệu kiến trúc.

## 4. Lưu ý khi nâng cấp

- **Mọi người phải đăng nhập lại** một lần.
- Đọc log của `chaincore-migrate`: tài khoản cũ không có đối tác hoặc cửa hàng sẽ bị khoá và được liệt kê. HQ gán lại rồi mở.
- Nếu có hai tài khoản chỉ khác nhau ở chữ hoa, chữ thường của email, bước `migrate` dừng và nêu email đó. Dữ liệu không đổi; sửa một trong hai rồi chạy lại.
- Client khác gọi API: `/v1/events/stream` không còn nhận `?token=`, phải gửi header `Authorization`.
- Đổi tỉ lệ phí của đối tác áp dụng cho **mọi tháng chưa chốt**, kể cả tháng đã qua. Hoá đơn đã phát hành không đổi.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Màn hình món, nguyên liệu, định mức (phần còn lại của U3-1) | Ngoài chế độ demo phải thêm bằng SQL |
| Lịch sử thanh toán hoá đơn (U2-4) | Huỷ một hoá đơn đã trả không ghi lại khoản đã thu |
| Huỷ đơn, nhận hàng thiếu (U2-5) | Đơn chỉ đi một chiều |
| BOM có phiên bản (U2-7) | HQ đổi định mức thì phân tích tháng cũ hiển thị khác |
| Nhật ký thay đổi trong cơ sở dữ liệu (U3-6) | Thao tác quản trị chỉ ghi vào log của API |
| Token trong cookie `httpOnly`, xác thực hai lớp (U3-7) | Mã độc chèn vào trang có thể đọc token |
| Tách các tab còn lại của web, tách `app.controller.ts` (U2-3, U2-8) | Hai file này vẫn lớn |

Luồng trực tiếp của một phiên đã kết thúc đóng sau tối đa khoảng 10 giây, không phải ngay lập tức.

Chưa chạy: CI trên GitHub với các thay đổi này.
