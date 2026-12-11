# NKScanpdf

Ứng dụng web (PWA) scan tài liệu trên điện thoại: quét nhiều trang liên tiếp, tự nhận mép giấy bằng OpenCV, nắn phẳng, làm nét, chụp CCCD 2 mặt trên 1 trang A4 và xuất PDF. Chạy offline, ảnh chỉ xử lý trên máy.

Từ v15, cách nhận diện mép giấy và luồng làm việc (Thư viện → Quét → Xem lại → Tài liệu → Xuất) làm theo dự án [OpenScan](https://github.com/alexeygrigorev/openscan) của Alexey Grigorev, chạy bằng [OpenCV.js](https://opencv.org/) 4.12.

**Cài lên điện thoại:** mở trang GitHub Pages của repo này
- Android (Chrome): bấm **Cài app**.
- iPhone (Safari): nút Chia sẻ → **Thêm vào MH chính**.

**Cập nhật phiên bản mới:** tải đè các tệp lên repo; tăng `APP_VERSION` trong `app.js` và số `CACHE` trong `sw.js` cùng một số (vd. 16.0 ↔ `nkscanpdf-v16`). Số phiên bản hiện trên thanh tiêu đề, dòng tác giả và trong Hướng dẫn.

**Các tệp xử lý ảnh**
- `detector.js` – chuyển thể từ `ScanPipeline`, `CaptureRefine`, `QuadPlausibility`, `Perspective`, `FilterPixels` của OpenScan.
- `cv-opencv.js` – nối các bước với OpenCV.js; `cvlite.js` – bản JavaScript dự phòng khi OpenCV chưa nạp xong.
- `opencv-1.js` + `opencv-2.js` – OpenCV.js 4.12 (gói npm `@techstark/opencv-js`), chia đôi để tải lên GitHub; luồng nền ghép lại khi nạp.
- `ops.js`, `scan-worker.js`, `scanner.js` – chạy các bước trên ở luồng nền.

Giấy phép của phần mã bên thứ ba: xem `NOTICE`.

Tác giả: Nguyễn Đức Hiền · THCS & THPT Nguyễn Khuyến
