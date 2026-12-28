# ChainCore — Kết quả: lịch sử thanh toán hoá đơn

- **Ngày:** 2026-12-28
- **Nền:** `main` tại `3263947` (đã gộp phần danh mục, giá và định mức theo tháng)
- **Phạm vi:** U2-4 và BUG-09. Quyết định thiết kế: [ADR-006](../adr/006-invoice-history-as-a-ledger.md).

## 1. Tóm tắt

Trước đợt này, "đã trả" chỉ là một cú bấm: không có số tiền, chứng từ hay tên người xác nhận, và bấm nhầm thì không sửa được. Nay mỗi hoá đơn có một sổ lịch sử **chỉ thêm, không sửa, không xoá**. Số tiền đã thu là tổng các dòng trong sổ.

## 2. Những gì đã đổi

| Trước | Sau |
| :-- | :-- |
| Bấm một nút là "đã trả" | HQ ghi số tiền, cách trả, mã giao dịch, ngày và ghi chú |
| Không ghi được khoản trả một phần | Ghi được nhiều lần; đủ tiền thì hoá đơn tự thành `PAID` |
| Bấm nhầm không sửa được | Ghi một khoản hoàn, hoá đơn mở lại. Cả hai dòng đều còn trong sổ |
| Huỷ hoá đơn đã trả làm mất dấu tiền đã thu | Còn giữ tiền thì không huỷ được; phải ghi khoản hoàn trước |
| Khiếu nại chỉ kết thúc bằng trả tiền hoặc huỷ | HQ bác được khiếu nại, kèm lý do |
| Chỉ giữ lý do khiếu nại cuối cùng | Giữ mọi lần khiếu nại, bác và huỷ, kèm người làm và thời điểm |
| Lý do khiếu nại gửi từ web luôn là một câu cố định | Người dùng tự nhập |
| Không có hạn trả | Mỗi đối tác có số ngày được trả (mặc định 15); hoá đơn quá hạn hiện màu đỏ |

**Cơ sở dữ liệu tự chặn**, không chỉ API: hoá đơn không thể thành "đã trả" khi tổng sổ chưa khớp, không thể huỷ khi còn giữ tiền, và đối tác hay cửa hàng chỉ khiếu nại được.

**Chống ghi trùng:** mỗi yêu cầu ghi tiền phải kèm dòng lịch sử cuối cùng mà người gửi đã thấy. Bấm hai lần, gửi lại sau khi mất mạng, hay hai người cùng nhập một sao kê thì chỉ lần đầu được ghi.

## 3. Bằng chứng

| Kiểm tra | Kết quả |
| :-- | :-- |
| Unit API, unit web, typecheck | 19/19 (coverage 99,27%), 8/8, đạt |
| Tích hợp trên PostgreSQL 16 và Redpanda thật | 51/51, trong đó 6 test mới về thanh toán |
| Tải đồng thời | 4/4; 10 lần ghi cùng lúc chỉ một lần được nhận |
| E2E trên Chromium, chạy với stack vừa nâng cấp | 5/5, có thu tiền làm hai đợt và xem lịch sử |
| Nâng cấp từ `main` có một hoá đơn đã trả và một đang khiếu nại | Không mất dòng nào, số tiền và trạng thái giữ nguyên, cả hai có đủ lịch sử |
| API bản cũ còn chạy trên cơ sở dữ liệu đã nâng cấp | Lệnh "đã trả" kiểu cũ bị từ chối, trạng thái không đổi |
| Chốt tháng đúng lúc huỷ hoá đơn | 200 lượt, 122 lượt chốt lọt vào đúng lúc đó, không lượt nào dùng tỉ lệ phí cũ |
| Test có bắt được lỗi không | Phá 8 chỗ khác nhau, lần nào test cũng hỏng |

Sau lần diễn tập và E2E cuối còn một sửa nhỏ trong trigger (chỉ kiểm khi trạng thái đổi). Toàn bộ test API đã chạy lại sau sửa đó; diễn tập và E2E thì chưa.

**Đánh giá độc lập** không tìm ra lỗi nặng, có 3 lỗi vừa và 6 lỗi nhẹ. Tất cả đã sửa:

1. **Hoàn một khoản ghi nhầm làm khiếu nại biến mất.** Nay hoá đơn trở lại trạng thái khiếu nại.
2. **API bản cũ có thể đánh dấu "đã trả" mà không có tiền** trong lúc nâng cấp. Nay cơ sở dữ liệu từ chối.
3. **Hoá đơn cũ có số tiền bằng 0 không bao giờ kết thúc được.** Nay thành `PAID` khi nâng cấp.
4. Thu rồi hoàn cùng số tiền thì yêu cầu cũ gửi lại vẫn được nhận. Đã đổi cách đối chiếu.
5. Đối tác có thể sửa trạng thái hoá đơn ngoài luồng khiếu nại nếu vượt qua được API. Cơ sở dữ liệu nay chặn.
6. Chốt tháng đúng lúc huỷ hoá đơn có thể dùng lại số liệu cũ. Lỗi này có từ trước đợt này.
7. Ba điểm nhỏ khác: thiếu test cho hoá đơn cũ đã trả, nút Cancel bấm được khi đang gửi, ADR-002 còn nhắc API đã bỏ.

## 4. Lưu ý khi nâng cấp

- **Sao lưu trước.** Bản cũ không ghi được thanh toán trên cơ sở dữ liệu đã nâng cấp.
- Hoá đơn đã trả từ trước được coi là đã thu **đủ số tiền**. Cách trả, mã giao dịch và tên người ghi để trống vì bản cũ không lưu.
- **Xem log của bước `migrate`.** Nó liệt kê hoá đơn đã trả rồi bị huỷ ở bản cũ. Với mỗi hoá đơn, hãy ghi khoản hoàn để nói rõ tiền đã đi đâu.
- Hoá đơn cũ không có hạn trả, nên không bao giờ hiện "quá hạn".
- Client khác gọi API: `POST /v1/royalties/:id/pay` được thay bằng `/payments`; `/void` bắt buộc có `reason`; CSV hoá đơn có thêm 3 cột ở cuối.

## 5. Chưa làm

| Việc | Hậu quả hiện tại |
| :-- | :-- |
| Thu dư | Không ghi được quá số còn nợ. Phần dư phải ghi vào hoá đơn khác |
| Bù trừ giữa hai hoá đơn | Phải ghi tay hai dòng; hệ thống không kiểm dòng thứ hai có tồn tại |
| Nhắc nợ | Chỉ hiện trên màn hình, chưa gửi thông báo |
| Huỷ đơn, nhận hàng thiếu (U2-5) | Đơn chỉ đi một chiều |
| Ngưỡng hao hụt riêng cho từng nguyên liệu (U2-7) | Mọi nguyên liệu dùng chung ngưỡng 8% và 5% |
| Nhật ký thay đổi giá, định mức trong cơ sở dữ liệu (U3-6) | Chỉ có trong log của API |

Chưa chạy: CI trên GitHub với các thay đổi này.
