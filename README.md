# NKScanpdf

Ứng dụng web (PWA) scan tài liệu trên điện thoại: quét nhiều trang liên tiếp, tự nhận mép giấy, nắn phẳng, làm nét, chụp CCCD 2 mặt trên 1 trang A4 và xuất PDF. Chạy offline, ảnh chỉ xử lý trên máy.

**Cài lên điện thoại:** mở trang GitHub Pages của repo này
- Android (Chrome): bấm **Cài app**.
- iPhone (Safari): nút Chia sẻ → **Thêm vào MH chính**.

**Cập nhật phiên bản mới:** tải đè các tệp lên repo; tăng `APP_VERSION` trong `app.js` và số `CACHE` trong `sw.js` cùng một số (vd. 16.0 ↔ `nkscanpdf-v16`). Số phiên bản hiện trên thanh tiêu đề, dòng tác giả và trong Hướng dẫn.

**Các tệp xử lý ảnh**
- `detector.js` – nhận diện mép giấy, nắn phẳng và bộ lọc Làm nét.
- `cvlite.js` – các phép xử lý ảnh cơ bản (lọc, tìm cạnh, tìm đường viền) viết bằng JavaScript.
- `ops.js`, `scan-worker.js`, `scanner.js` – chạy các bước trên ở luồng nền.

Giấy phép của phần mã bên thứ ba: xem `NOTICE`.

Tác giả: Nguyễn Đức Hiền · THCS & THPT Nguyễn Khuyến
