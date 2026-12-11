// Luồng nền xử lý ảnh: nhận diện mép giấy, nắn phẳng, làm nét, mã hoá JPEG.
// Toàn bộ viết bằng JavaScript (cvlite.js + detector.js), không cần tải thêm thư viện nào -> mở app nhanh.
importScripts('cvlite.js', 'detector.js', 'ops.js');

const backend = 'js';

// Làm LẦN LƯỢT từng việc (không chạy nhiều trang cùng lúc -> không nhân bộ nhớ, không bị hệ thống tắt).
// Riêng nhận diện khung hình camera (nhỏ, nhanh) được chạy ngay để khung xanh không bị khựng.
let chain = Promise.resolve();
async function run(id, op, args) {
  try {
    const result = await Ops[op](args);
    self.postMessage({ id, result, backend });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
}
self.onmessage = (e) => {
  const { id, op, args } = e.data;
  if (op === 'init') { self.postMessage({ type: 'backend', backend }); self.postMessage({ id, result: { backend } }); return; }
  if (op === 'detect') { run(id, op, args); return; }
  chain = chain.then(() => run(id, op, args));
};
