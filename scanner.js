// Gọi luồng nền xử lý ảnh (scan-worker.js). Máy không có luồng nền đủ tính năng
// thì nạp bộ xử lý ngay trên trang (chậm hơn nhưng vẫn chạy).
const Scanner = (() => {
  let worker = null, seq = 0, mainReady = null, useMain = false;
  const wait = new Map();
  let backend = 'cvlite';
  const listeners = [];

  function start() {
    if (worker || useMain) return;
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || !('convertToBlob' in OffscreenCanvas.prototype)) { useMain = true; return; }
    try {
      worker = new Worker('scan-worker.js');
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'backend') { backend = m.backend; listeners.forEach((f) => f(backend, m.error)); return; }
        const w = wait.get(m.id); if (!w) return;
        wait.delete(m.id); clearTimeout(w.t); progress = Date.now();
        if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
      };
      worker.onerror = (ev) => { // luồng nền bị lỗi / bị hệ thống tắt (hết bộ nhớ) -> khởi động lại, KHÔNG chạy trên trang (sẽ đơ)
        if (ev && ev.preventDefault) ev.preventDefault();
        restart('worker');
      };
      worker.postMessage({ id: 0, op: 'init' });
    } catch (e) { worker = null; useMain = true; }
  }

  // tắt luồng nền đang treo / hỏng, báo lỗi các việc đang chờ, mở luồng mới
  let restarts = 0, progress = Date.now(), dog = 0;
  // canh treo: luồng nền làm lần lượt từng việc; việc đứng đầu hàng chạy quá lâu mà không có tiến triển -> khởi động lại
  function watch() {
    if (!wait.size) { clearInterval(dog); dog = 0; return; }
    const head = wait.values().next().value;
    if (Date.now() - progress > head.ms) restart('timeout');
  }
  function restart(why) {
    try { worker && worker.terminate(); } catch (e) { /* ignore */ }
    worker = null;
    wait.forEach((w) => { clearTimeout(w.t); w.reject(new Error(why)); }); wait.clear();
    if (++restarts > 6) { useMain = true; return; } // hỏng liên tục mới chuyển sang chạy trên trang
    progress = Date.now();
    start();
  }
  // thời gian tối đa mỗi việc (điện thoại chậm vẫn đủ); quá hạn = coi như treo
  const LIMIT = { render: 120000, refine: 45000, autodetect: 45000, detect: 15000, normalize: 45000 };

  function loadMain() {
    if (!mainReady) {
      mainReady = ['cvlite.js', 'detector.js', 'ops.js'].reduce((p, src) => p.then(() => new Promise((res, rej) => {
        const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s);
      })), Promise.resolve());
    }
    return mainReady;
  }

  async function call(op, args, transfer, timeoutMs) {
    start();
    if (useMain) { await loadMain(); return self.Ops[op](args); }
    return new Promise((resolve, reject) => {
      const id = ++seq;
      if (!wait.size) progress = Date.now();
      wait.set(id, { resolve, reject, t: 0, op, ms: timeoutMs || LIMIT[op] || 60000 });
      if (!dog) dog = setInterval(watch, 2000);
      worker.postMessage({ id, op, args }, transfer || []);
    });
  }

  return { start, call, backend: () => (useMain ? 'cvlite' : backend), onBackend: (f) => listeners.push(f) };
})();
