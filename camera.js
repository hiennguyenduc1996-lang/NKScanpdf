// Màn camera — làm theo OpenScan (BatchScanViewModel):
//  • cứ 160 ms dò khung giấy 1 lần bằng OpenCV (luồng nền)
//  • 2 lần dò liên tiếp lệch < 4,5% đường chéo và giấy chiếm ≥ 8% khung -> "đứng yên" (khung vàng)
//  • Tự chụp (bật trong Cài đặt, mặc định TẮT): đứng yên + đã qua 1,1 s từ lần chụp trước
//    + đã sang trang mới (giấy rời khỏi khung hoặc dời chỗ hẳn) -> chụp
//  • Nút chụp luôn dùng được; mỗi ảnh lưu kèm khung đang thấy, lọc lại kỹ ở bước Xem lại.
const Camera = (() => {
  const $ = (id) => document.getElementById(id);
  const supported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const ANALYSIS_INTERVAL_MS = 160, STABLE_FRAMES = 2, STABLE_DELTA = 0.045, MIN_AREA_FRAC = 0.08;
  const CAPTURE_COOLDOWN_MS = 1100, RESNAP_DELTA = 0.08, LIVE_DIM = 640;

  let stream = null, track = null, imageCapture = null, torchOn = false;
  let opened = false, capturing = false, analyzing = false, loopT = 0;
  let quad = null, lastQuad = null, stableCount = 0, stable = false, shown = null;
  let lastCaptureAt = 0, lostSinceCapture = true, capturedQuad = null, count = 0;
  let cb = {};
  const video = () => $('camVideo');
  const auto = () => localStorage.getItem('nk.auto') === '1';

  async function open(callbacks) {
    cb = callbacks || {};
    if (!supported) throw new Error('no-camera');
    $('camera').classList.remove('hidden');
    hint('Đang mở camera…');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 } },
      });
    } catch (e) { $('camera').classList.add('hidden'); throw e; }
    track = stream.getVideoTracks()[0];
    try {
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      $('camTorch').classList.toggle('hidden', !caps.torch);
    } catch (e) { $('camTorch').classList.add('hidden'); }
    imageCapture = 'ImageCapture' in window ? new ImageCapture(track) : null;
    const v = video();
    v.srcObject = stream;
    await v.play().catch(() => {});
    opened = true; capturing = false;
    quad = lastQuad = shown = null; stableCount = 0; stable = false;
    lastCaptureAt = 0; lostSinceCapture = true; capturedQuad = null;
    updateAutoBtn(); updateMode(); setCount(cb.count || 0);
    requestAnimationFrame(loop);
  }

  function close() {
    opened = false;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null; track = null; imageCapture = null; torchOn = false;
    $('camTorch').classList.remove('on');
    $('camera').classList.add('hidden');
  }

  const hint = (t) => { $('camHint').textContent = t; };

  function loop(ts) {
    if (!opened) return;
    requestAnimationFrame(loop);
    animate();
    if (analyzing || capturing || ts - loopT < ANALYSIS_INTERVAL_MS) return;
    const v = video();
    if (!v.videoWidth) return;
    loopT = ts;
    analyze(v);
  }

  async function analyze(v) {
    analyzing = true;
    let q = null;
    try {
      const k = Math.min(1, LIVE_DIM / Math.max(v.videoWidth, v.videoHeight));
      const bmp = await createImageBitmap(v, { resizeWidth: Math.round(v.videoWidth * k), resizeHeight: Math.round(v.videoHeight * k), resizeQuality: 'medium' });
      const r = await Scanner.call('detect', { bmp, live: true }, [bmp], 5000);
      q = r && r.quad;
    } catch (e) { q = null; }
    analyzing = false;
    if (!opened || capturing) return;
    onDetection(q);
  }

  const aspect = () => { const v = video(); return v.videoWidth / v.videoHeight || 1; };
  // khoảng cách góc lớn nhất, theo đường chéo khung hình (toạ độ 0..1 -> px tương đối)
  function maxCornerDelta(a, b) {
    const ar = aspect(), W = ar, H = 1, diag = Math.hypot(W, H);
    let m = 0;
    for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot((a[2 * i] - b[2 * i]) * W, (a[2 * i + 1] - b[2 * i + 1]) * H) / diag);
    return m;
  }
  function areaFrac(q) {
    let a = 0;
    for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; a += q[2 * i] * q[2 * j + 1] - q[2 * j] * q[2 * i + 1]; }
    return Math.abs(a) / 2;
  }

  function onDetection(q) {
    const isStable = !!(q && lastQuad && maxCornerDelta(q, lastQuad) <= STABLE_DELTA && areaFrac(q) >= MIN_AREA_FRAC);
    lastQuad = q;
    quad = q;
    if (!q) lostSinceCapture = true;
    stableCount = isStable ? stableCount + 1 : 0;
    stable = stableCount >= STABLE_FRAMES;
    const now = performance.now();
    const cooldownOver = now - lastCaptureAt >= CAPTURE_COOLDOWN_MS;
    const sceneChanged = lostSinceCapture || !capturedQuad || !q || maxCornerDelta(q, capturedQuad) > RESNAP_DELTA;
    if (!q) hint('Đưa tài liệu vào khung hình');
    else if (!stable) hint('Giữ yên máy…');
    else if (!auto()) hint('Đã khoá khung – bấm nút chụp');
    else if (!sceneChanged) hint('Đã chụp trang này – lật sang trang mới');
    else hint('Đang chụp…');
    if (auto() && stable && cooldownOver && sceneChanged) shoot();
  }

  // vẽ khung (video hiển thị trọn khung hình: object-fit: contain)
  function animate() {
    const c = $('camOverlay'), v = video();
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth * dpr, H = c.clientHeight * dpr;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    if (!quad) { shown = null; return; }
    shown = shown ? shown.map((s, i) => s + (quad[i] - s) * 0.45) : quad.slice();
    if (!v.videoWidth) return;
    const s = Math.min(W / v.videoWidth, H / v.videoHeight);
    const ox = (W - v.videoWidth * s) / 2, oy = (H - v.videoHeight * s) / 2;
    const pts = [0, 1, 2, 3].map((i) => [ox + shown[2 * i] * v.videoWidth * s, oy + shown[2 * i + 1] * v.videoHeight * s]);
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p))); ctx.closePath();
    ctx.fillStyle = stable ? 'rgba(242,196,109,.28)' : 'rgba(47,116,214,.22)'; ctx.fill();
    ctx.lineWidth = 3 * dpr; ctx.strokeStyle = stable ? '#F2C46D' : '#4C90F0'; ctx.stroke();
    pts.forEach((p) => { ctx.beginPath(); ctx.arc(p[0], p[1], 6 * dpr, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 2.5 * dpr; ctx.stroke(); });
  }

  // ---- chụp 1 ảnh tĩnh độ phân giải cao ----
  async function shoot() {
    if (!opened || capturing) return;
    capturing = true;
    lastCaptureAt = performance.now();
    const q = quad ? quad.slice() : null, v = video(), vAspect = aspect();
    capturedQuad = q; lostSinceCapture = false; stableCount = 0; stable = false;
    const fl = $('camFlash'); fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
    let blob = null;
    if (imageCapture) { // ảnh đầy đủ của cảm biến (Chrome Android)
      try {
        blob = await Promise.race([
          imageCapture.takePhoto(torchOn ? { fillLightMode: 'flash' } : {}),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
        ]);
      } catch (e) { blob = null; }
    }
    if (!blob) {
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    }
    capturing = false;
    if (blob && cb.onShot) cb.onShot(blob, q, vAspect);
  }

  async function toggleTorch() {
    if (!track) return;
    torchOn = !torchOn;
    try { await track.applyConstraints({ advanced: [{ torch: torchOn }] }); } catch (e) { torchOn = false; }
    $('camTorch').classList.toggle('on', torchOn);
  }
  function updateAutoBtn() {
    $('camAuto').classList.toggle('on', auto());
    $('camAuto').querySelector('b').textContent = auto() ? 'Tự chụp: Bật' : 'Tự chụp: Tắt';
  }
  const isCard = () => localStorage.getItem('nk.card') === '1';
  function updateMode() {
    $('camModeDoc').classList.toggle('on', !isCard());
    $('camModeCard').classList.toggle('on', isCard());
  }
  function setCount(n, thumbUrl) {
    count = n;
    $('camDone').textContent = n ? `Xong (${n})` : 'Đóng';
    const t = $('camThumb');
    if (thumbUrl) { t.style.backgroundImage = `url("${thumbUrl}")`; }
    if (!n) t.style.backgroundImage = '';
    t.classList.toggle('hidden', !n);
    $('camCount').textContent = n;
  }

  function bind() {
    $('camShutter').onclick = () => shoot();
    $('camClose').onclick = () => { close(); cb.onStop && cb.onStop(); };
    $('camDone').onclick = () => { close(); cb.onStop && cb.onStop(); };
    $('camThumb').onclick = () => { close(); cb.onStop && cb.onStop(); };
    $('camTorch').onclick = toggleTorch;
    $('camAuto').onclick = () => { localStorage.setItem('nk.auto', auto() ? '0' : '1'); updateAutoBtn(); };
    $('camModeDoc').onclick = () => { localStorage.setItem('nk.card', '0'); updateMode(); };
    $('camModeCard').onclick = () => { localStorage.setItem('nk.card', '1'); updateMode(); };
    $('camGallery').onclick = () => cb.onGallery && cb.onGallery();
    document.addEventListener('visibilitychange', () => { if (document.hidden && opened) { close(); cb.onStop && cb.onStop(); } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();

  return { supported, open, close, setCount, isOpen: () => opened, isCard, updateMode };
})();
