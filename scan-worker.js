// Luồng nền xử lý ảnh: nhận diện (OpenCV.js như OpenScan), nắn, lọc, mã hoá JPEG.
// Trong lúc OpenCV.js (≈10 MB) đang tải, bộ nhận diện chạy tạm bằng cvlite.js.
importScripts('cvlite.js', 'detector.js', 'cv-opencv.js', 'ops.js');

let backend = 'cvlite';
let loading = null;

// Lưu ý: Module của OpenCV.js có hàm then() -> KHÔNG được resolve Promise bằng chính Module
// (Promise sẽ gọi then() mãi không dừng, treo luồng). Chỉ resolve true rồi dùng biến cv.
function waitReady(cv) {
  return new Promise((resolve, reject) => {
    if (cv && cv.Mat) { resolve(true); return; }
    let done = false;
    const finish = () => { if (!done && cv.Mat) { done = true; resolve(true); } };
    try { const prev = cv.onRuntimeInitialized; cv.onRuntimeInitialized = () => { if (prev) prev(); finish(); }; } catch (e) { /* ignore */ }
    const t0 = Date.now();
    const poll = setInterval(() => {
      if (cv.Mat) { clearInterval(poll); finish(); }
      else if (Date.now() - t0 > 60000) { clearInterval(poll); if (!done) { done = true; reject(new Error('timeout')); } }
    }, 50);
  });
}

function loadOpenCV() {
  if (loading) return loading;
  loading = (async () => {
    try {
      // opencv.js (≈11 MB) được chia làm 2 phần (giới hạn tải lên) -> ghép lại rồi nạp
      const parts = await Promise.all(['opencv-1.js', 'opencv-2.js'].map(async (u) => {
        const res = await fetch(u);
        if (!res.ok) throw new Error(u + ': HTTP ' + res.status);
        return res.blob();
      }));
      const url = URL.createObjectURL(new Blob(parts, { type: 'text/javascript' }));
      importScripts(url);
      URL.revokeObjectURL(url);
      let cv = self.cv;
      if (cv instanceof Promise) { const box = {}; await cv.then((m) => { box.m = m; }); cv = box.m; }
      await waitReady(cv);
      try { delete cv.then; } catch (e) { /* ignore */ }
      CVOpenCV.install(cv);
      backend = 'opencv';
    } catch (e) {
      backend = 'cvlite';
      self.postMessage({ type: 'backend', backend, error: String(e && e.message || e) });
      return backend;
    }
    self.postMessage({ type: 'backend', backend });
    return backend;
  })();
  return loading;
}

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
  if (op === 'init') { loadOpenCV(); self.postMessage({ id, result: { backend } }); return; }
  if (op === 'detect') { run(id, op, args); return; }
  chain = chain.then(() => run(id, op, args));
};
