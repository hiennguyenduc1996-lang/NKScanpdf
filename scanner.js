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
        wait.delete(m.id); clearTimeout(w.t);
        if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
      };
      worker.onerror = () => { // luồng nền không chạy được -> làm trên trang
        worker = null; useMain = true;
        wait.forEach((w) => w.reject(new Error('worker'))); wait.clear();
      };
      worker.postMessage({ id: 0, op: 'init' });
    } catch (e) { worker = null; useMain = true; }
  }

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
      const t = timeoutMs ? setTimeout(() => { if (wait.has(id)) { wait.delete(id); reject(new Error('timeout')); } }, timeoutMs) : 0;
      wait.set(id, { resolve, reject, t });
      worker.postMessage({ id, op, args }, transfer || []);
    }).catch(async (e) => {
      if (useMain) { await loadMain(); return self.Ops[op](args); }
      throw e;
    });
  }

  return { start, call, backend: () => (useMain ? 'cvlite' : backend), onBackend: (f) => listeners.push(f) };
})();
