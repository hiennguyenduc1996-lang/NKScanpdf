// NKScanpdf — luồng làm việc theo OpenScan: Thư viện -> Camera -> Xem lại -> Tài liệu -> Xuất.
// SỐ PHIÊN BẢN: mỗi lần phát hành tăng 1, đồng thời đổi CACHE trong sw.js thành 'nkscanpdf-v<số>'.
const APP_VERSION = '18.1';
(() => {
  document.querySelectorAll('.app-ver').forEach((el) => { el.textContent = 'v' + APP_VERSION; });
  const $ = (id) => document.getElementById(id);
  const show = (el, on = true) => (typeof el === 'string' ? $(el) : el).classList.toggle('hidden', !on);
  const ic = (n) => `<svg class="ic"><use href="#i-${n}"/></svg>`;
  const FULL_EDGE = 3200, THUMB_EDGE = 480, BEST_Q = 0.92;

  // ---------- Toast ----------
  let toastT;
  function toast(msg, ms = 2200) {
    const t = $('toast'); t.textContent = msg; show(t);
    clearTimeout(toastT); toastT = setTimeout(() => show(t, false), ms);
  }

  // ---------- Cài đặt ----------
  const settings = {
    filter: () => (localStorage.getItem('nk.filter') === 'original' ? 'original' : 'document'), // chỉ 2 chế độ, mặc định Làm nét
    flat: () => localStorage.getItem('nk.flat') !== '0', // tự làm phẳng trang cong
    auto: () => localStorage.getItem('nk.auto') === '1',
  };
  function openSettings() {
    $('setFilter').value = settings.filter();
    $('setAuto').checked = settings.auto();
    show('settings');
  }
  $('setFilter').onchange = () => localStorage.setItem('nk.filter', $('setFilter').value);
  $('setAuto').onchange = () => localStorage.setItem('nk.auto', $('setAuto').checked ? '1' : '0');
  $('setClose').onclick = () => show('settings', false);
  $('settings').onclick = (e) => { if (e.target === $('settings')) show('settings', false); };
  $('btnSettings').onclick = $('btnSettings2').onclick = openSettings;

  // ---------- Bộ nhận diện (viết bằng JavaScript, chạy offline, không cần tải thêm) ----------
  function showEngine() {
    $('engine').textContent = 'Sẵn sàng';
    $('setEngine').textContent = 'Nhận diện mép giấy: bộ xử lý tích hợp, chạy offline, không cần tải thêm.';
  }
  Scanner.onBackend(showEngine);
  Scanner.start();
  showEngine(Scanner.backend());

  // ---------- Tiện ích trang ----------
  const quadKey = (q) => (q ? q.map((v) => Math.round(v)).join(',') : 'full');
  const effFilter = (p, doc) => {
    if (p.filter) return p.filter; // trang chuyển từ bản cũ (đã xử lý sẵn)
    const f = (doc && doc.filter) || settings.filter();
    // Làm phẳng trang cong: bật sẵn (trang phẳng thì giữ nguyên), tắt riêng từng tài liệu được
    const flat = !p.card && !(doc && doc.flat === false) && settings.flat();
    return (f === 'original' ? 'original' : 'document') + (flat ? '+flat' : '');
  };
  // FX: đổi số này mỗi khi sửa bộ lọc -> ảnh đã lưu sẵn (ảnh nhỏ, bản nét) được làm lại theo bộ lọc mới
  const FX = 'fx4';
  const renderKey = (p, f) => `${FX}|${quadKey(p.quad)}|${p.rotation || 0}|${f}|${p.card ? 1 : 0}`;

  // ảnh nhỏ: id|key -> objectURL (dùng chung giữa các màn)
  const thumbCache = new Map(), thumbWait = new Map();
  function thumbUrl(p, f) {
    const k = p.id + '|' + renderKey(p, f);
    if (thumbCache.has(k)) return Promise.resolve(thumbCache.get(k));
    if (thumbWait.has(k)) return thumbWait.get(k);
    // ảnh nhỏ đã lưu sẵn trong máy -> hiện ngay, không phải xử lý lại
    if (p.thumb && p.thumbKey === k) { const u = URL.createObjectURL(p.thumb); thumbCache.set(k, u); return Promise.resolve(u); }
    const pr = Scanner.call('render', { blob: p.orig, quad: p.quad, rotation: p.rotation || 0, filter: f, maxEdge: THUMB_EDGE, quality: 0.8, card: !!p.card })
      .then((r) => {
        const u = URL.createObjectURL(r.blob); thumbCache.set(k, u); thumbWait.delete(k);
        if (p.docId) { p.thumb = r.blob; p.thumbKey = k; DB.putPage(p).catch(() => {}); } // trang đã lưu: cất ảnh nhỏ
        return u;
      })
      .catch((e) => { thumbWait.delete(k); throw e; });
    thumbWait.set(k, pr);
    return pr;
  }
  // bản nét đầy đủ (trang đã lưu thì cất luôn vào máy để lần sau xuất nhanh)
  const viewWait = new Map();
  function fullView(p, f, persist) {
    const key = renderKey(p, f);
    if (p.view && p.viewKey === key) return Promise.resolve({ blob: p.view, w: p.vw, h: p.vh });
    const k = p.id + '|' + key;
    if (viewWait.has(k)) return viewWait.get(k);
    const pr = Scanner.call('render', { blob: p.orig, quad: p.quad, rotation: p.rotation || 0, filter: f, maxEdge: FULL_EDGE, quality: BEST_Q, card: !!p.card })
      .then(async (r) => {
        viewWait.delete(k);
        p.view = r.blob; p.viewKey = key; p.vw = r.w; p.vh = r.h;
        if (persist) await DB.putPage(p).catch(() => {});
        return r;
      }).catch((e) => { viewWait.delete(k); throw e; });
    viewWait.set(k, pr);
    return pr;
  }
  function setImg(img, p, f) {
    img.dataset.k = p.id + '|' + renderKey(p, f);
    const k = img.dataset.k;
    thumbUrl(p, f).then((u) => { if (img.dataset.k === k) { img.src = u; img.parentElement.classList.remove('loading'); } })
      .catch(() => { if (img.dataset.k === k) img.parentElement.classList.add('failed'); });
  }

  function defaultName() {
    const d = new Date(), z = (n) => String(n).padStart(2, '0');
    return `Scan ${z(d.getDate())}-${z(d.getMonth() + 1)}-${d.getFullYear()} ${z(d.getHours())}.${z(d.getMinutes())}`;
  }
  const safeName = (s) => (s || '').trim().replace(/[\\/:*?"<>|]+/g, '_') || 'Scan';

  // ======================================================================
  // Thư viện
  // ======================================================================
  let docs = [];
  async function loadLibrary() {
    docs = (await DB.docs()).sort((a, b) => b.updated - a.updated);
    renderLibrary();
  }
  function renderLibrary() {
    const box = $('docs'); box.innerHTML = '';
    for (const d of docs) {
      const el = document.createElement('div');
      el.className = 'docrow';
      const dt = new Date(d.updated);
      el.innerHTML = `<div class="dthumb loading"><img alt=""></div>
        <div class="dmeta"><div class="dname"></div><div class="dsub">${d.order.length} trang · ${dt.toLocaleDateString('vi-VN')} ${dt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}${d.card ? ' · CCCD' : ''}</div></div>
        <button data-a="ren" aria-label="Đổi tên">${ic('edit')}</button><button data-a="pdf" class="pdf" aria-label="Xuất PDF">${ic('pdf')}</button><button data-a="del" class="del" aria-label="Xóa">${ic('trash')}</button>`;
      el.querySelector('.dname').textContent = d.name;
      el.onclick = (e) => {
        const a = e.target.closest('button')?.dataset.a;
        if (a === 'ren') renameDoc(d).then(renderLibrary);
        else if (a === 'pdf') exportFromLibrary(d.id);
        else if (a === 'del') deleteDoc(d);
        else openDoc(d.id);
      };
      box.appendChild(el);
      if (d.order.length) DB.page(d.order[0]).then((p) => p && setImg(el.querySelector('img'), p, effFilter(p, d))).catch(() => {});
    }
    show('welcome', !docs.length);
    show('libWrap', docs.length > 0);
    show('fab', docs.length > 0);
    if ($('doc').classList.contains('hidden')) $('status').textContent = docs.length ? `${docs.length} tài liệu` : 'Sẵn sàng';
  }
  // Xuất PDF ngay từ danh sách tài liệu (không cần mở tài liệu)
  async function exportFromLibrary(id) {
    curDoc = await DB.doc(id);
    if (!curDoc) return;
    curPages = await DB.pagesOf(curDoc);
    built = null;
    openExport();
  }
  async function renameDoc(d) {
    const n = prompt('Tên tài liệu', d.name);
    if (n == null || !n.trim()) return false;
    d.name = n.trim(); d.updated = Date.now(); built = null;
    await DB.putDoc(d);
    return true;
  }
  async function deleteDoc(d) {
    if (!confirm(`Xóa tài liệu "${d.name}" (${d.order.length} trang)? Không khôi phục được.`)) return;
    await DB.delDoc(d);
    await loadLibrary();
    toast('Đã xóa tài liệu');
  }

  // ======================================================================
  // Lượt chụp (camera + Xem lại) — giống BatchScan của OpenScan
  // ======================================================================
  let batch = null; // { target: docId|null, pages: [], refining: Promise }
  function newBatch(target, card) {
    batch = { target, pages: [], chain: Promise.resolve() };
    localStorage.setItem('nk.card', card ? '1' : '0');
  }

  async function addToBatch(blob, liveQuad, liveAspect) {
    const b = batch;
    const card = Camera.isCard();
    const r = await Scanner.call('normalize', { blob, maxDim: FULL_EDGE, quality: 0.95 });
    if (batch !== b) return null;
    let live = null;
    if (liveQuad && liveAspect && Math.abs(r.w / r.h / liveAspect - 1) < 0.03) live = liveQuad.map((v, i) => v * (i % 2 ? r.h : r.w));
    const p = { id: DB.uid(), orig: r.blob, ow: r.w, oh: r.h, live, quad: live, rotation: 0, card, needsCheck: !live, refined: false };
    b.pages.push(p);
    return p;
  }

  async function openCameraFor(target, card) {
    if (!batch || batch.target !== target) newBatch(target, card);
    else localStorage.setItem('nk.card', card ? '1' : '0');
    show('review', false);
    if (!Camera.supported) { $('fileCamera').click(); return; }
    try {
      await Camera.open({
        count: batch.pages.length,
        onShot: async (blob, q, aspect) => {
          try {
            const p = await addToBatch(blob, q, aspect);
            if (p && Camera.isOpen()) Camera.setCount(batch.pages.length, URL.createObjectURL(p.orig));
            else if (p && !$('review').classList.contains('hidden')) openReview(); // ảnh xong sau khi đã bấm Xong
          } catch (e) { toast('Không lưu được ảnh: ' + e.message); }
        },
        onGallery: () => $('fileGallery').click(),
        onStop: () => openReview(),
      });
    } catch (e) {
      toast('Không mở được camera trực tiếp – dùng camera của máy', 3000);
      $('fileCamera').click();
    }
  }

  async function importFiles(files) {
    if (!batch) newBatch(null, false);
    const inCam = Camera.isOpen();
    toast(`Đang nhập ${files.length} ảnh…`);
    for (const f of files) {
      try {
        const p = await addToBatch(f, null, null);
        if (p && inCam) Camera.setCount(batch.pages.length, URL.createObjectURL(p.orig));
      } catch (e) { toast('Không mở được ảnh: ' + f.name); }
    }
    if (!inCam) openReview();
  }
  const onFiles = (e) => {
    const files = [...e.target.files].filter((f) => f.type.startsWith('image/') || !f.type);
    e.target.value = '';
    if (files.length) importFiles(files);
    else if (batch && !batch.pages.length && !Camera.isOpen()) closeBatch();
  };
  $('fileGallery').onchange = onFiles;
  $('fileCamera').onchange = onFiles;

  // ---- màn Xem lại ----
  function batchFilter(p) {
    const d = batch && batch.target ? curDoc : null;
    return effFilter(p, d || { filter: settings.filter(), bw: 50 });
  }
  function refinePage(p) {
    p.refining = true;
    const run = Scanner.call('refine', { blob: p.orig, initial: p.live })
      .then((r) => { if (r.quad) p.quad = r.quad; else p.quad = p.quad || null; p.needsCheck = r.needsCheck || !r.quad; })
      .catch(() => { p.needsCheck = true; })
      .finally(() => { p.refined = true; p.refining = false; });
    batch.chain = batch.chain.then(() => run);
    return run;
  }
  function openReview() {
    if (!batch) return;
    if (!batch.pages.length) { closeBatch(); return; }
    show('review');
    renderReview();
    for (const p of batch.pages) if (!p.refined && !p.refining) refinePage(p).then(() => { if (!$('review').classList.contains('hidden')) renderReview(); });
  }
  function renderReview() {
    const box = $('rvGrid'); box.innerHTML = '';
    const n = batch.pages.length;
    $('rvTitle').textContent = `Xem lại ${n} trang`;
    batch.pages.forEach((p, i) => {
      const el = document.createElement('div');
      el.className = 'page';
      el.innerHTML = `<div class="thumb loading"><img alt="Trang ${i + 1}">${p.card ? '<span class="badge">CCCD</span>' : ''}${p.refined && p.needsCheck ? '<span class="badge warn">Kiểm tra góc</span>' : ''}<span class="pending"><i></i></span></div>
        <div class="num">${i + 1}</div>
        <div class="acts"><button data-a="left" aria-label="Lên trước"${i === 0 ? ' disabled' : ''}>${ic('left')}</button>
        <button data-a="edit" aria-label="Chỉnh góc">${ic('full')}</button>
        <button data-a="rot" aria-label="Xoay">${ic('rotr')}</button>
        <button data-a="del" class="del" aria-label="Xóa">${ic('x')}</button>
        <button data-a="right" aria-label="Ra sau"${i === n - 1 ? ' disabled' : ''}>${ic('right')}</button></div>`;
      const img = el.querySelector('img');
      img.onclick = () => editCorners(p, 'batch');
      if (p.refined) setImg(img, p, batchFilter(p));
      el.querySelector('.acts').onclick = (e) => {
        const a = e.target.closest('button')?.dataset.a;
        if (a === 'edit') editCorners(p, 'batch');
        if (a === 'rot') { p.rotation = ((p.rotation || 0) + 1) % 4; renderReview(); }
        if (a === 'del') { batch.pages.splice(i, 1); renderReview(); if (!batch.pages.length) toast('Đã xóa hết trang'); }
        if (a === 'left' || a === 'right') { const j = i + (a === 'left' ? -1 : 1); [batch.pages[i], batch.pages[j]] = [batch.pages[j], batch.pages[i]]; renderReview(); }
      };
      box.appendChild(el);
    });
    const left = batch.pages.filter((p) => !p.refined).length, check = batch.pages.filter((p) => p.refined && p.needsCheck).length;
    $('rvInfo').textContent = left ? `Đang nhận diện mép giấy… còn ${left} trang`
      : check ? `${check} trang cần kiểm tra góc – bấm vào trang để chỉnh` : 'Bấm vào trang để chỉnh 4 góc. Bấm Lưu khi xong.';
    $('rvCard').classList.toggle('active', batch.pages.length > 0 && batch.pages.every((p) => p.card));
    $('rvSave').disabled = !n;
  }
  $('rvMore').onclick = () => openCameraFor(batch.target, Camera.isCard());
  $('rvGallery').onclick = () => $('fileGallery').click();
  $('rvCard').onclick = () => {
    const on = !batch.pages.every((p) => p.card);
    batch.pages.forEach((p) => (p.card = on));
    renderReview();
    toast(on ? 'Thẻ/CCCD: nắn đúng tỉ lệ thẻ, 2 mặt in chung 1 trang A4' : 'Đã tắt chế độ thẻ', 3000);
  };
  function closeBatch() { batch = null; show('review', false); }
  $('rvCancel').onclick = () => {
    if (batch && batch.pages.length && !confirm(`Bỏ ${batch.pages.length} trang vừa chụp?`)) return;
    const back = batch && batch.target;
    closeBatch();
    if (!back) show('doc', false);
  };
  $('rvSave').onclick = async () => {
    if (!batch || !batch.pages.length) return;
    $('rvSave').disabled = true;
    if (batch.pages.some((p) => !p.refined)) { $('rvInfo').textContent = 'Đang nhận diện nốt…'; await batch.chain; }
    const now = Date.now();
    let doc = batch.target ? await DB.doc(batch.target) : null;
    if (!doc) {
      const allCard = batch.pages.every((p) => p.card);
      doc = { id: DB.uid(), name: (allCard ? 'CCCD ' : '') + defaultName(), created: now, updated: now, card: allCard, filter: settings.filter(), bw: 50, order: [] };
    }
    for (const p of batch.pages) {
      const rec = { id: p.id, docId: doc.id, orig: p.orig, ow: p.ow, oh: p.oh, quad: p.quad, rotation: p.rotation || 0, card: !!p.card, needsCheck: !!p.needsCheck };
      await DB.putPage(rec);
      doc.order.push(p.id);
    }
    doc.updated = now;
    await DB.putDoc(doc);
    const n = batch.pages.length;
    closeBatch();
    await openDoc(doc.id);
    toast(`Đã lưu ${n} trang`);
    loadLibrary();
  };

  // ======================================================================
  // Chỉnh 4 góc
  // ======================================================================
  const cc = $('cropCanvas'), loupe = $('loupe');
  let ed = null;   // { page, from, img(canvas, đã xoay), rot, pts:[[u,v]x4] (toạ độ ảnh gốc 0..1) }
  let view = null, drag = -1;

  // đổi toạ độ ảnh gốc (0..1) <-> ảnh đang hiển thị đã xoay r lần 90° theo chiều kim đồng hồ
  const fwd = ([u, v], r) => (r === 1 ? [1 - v, u] : r === 2 ? [1 - u, 1 - v] : r === 3 ? [v, 1 - u] : [u, v]);
  const inv = ([x, y], r) => (r === 1 ? [y, 1 - x] : r === 2 ? [1 - x, 1 - y] : r === 3 ? [1 - y, x] : [x, y]);

  async function editCorners(p, from) {
    const bmp = await createImageBitmap(p.orig);
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const base = document.createElement('canvas');
    base.width = Math.round(bmp.width * k); base.height = Math.round(bmp.height * k);
    const bx = base.getContext('2d'); bx.imageSmoothingQuality = 'high'; bx.drawImage(bmp, 0, 0, base.width, base.height);
    bmp.close && bmp.close();
    const q = p.quad || [0, 0, p.ow, 0, p.ow, p.oh, 0, p.oh];
    ed = { page: p, from, base, rot: p.rotation || 0, pts: [0, 1, 2, 3].map((i) => [q[2 * i] / p.ow, q[2 * i + 1] / p.oh]) };
    ed.img = rotCanvas(base, ed.rot);
    show('crop');
    requestAnimationFrame(layoutCrop);
  }
  function rotCanvas(src, r) {
    if (!r) return src;
    const c = document.createElement('canvas');
    c.width = r % 2 ? src.height : src.width; c.height = r % 2 ? src.width : src.height;
    const x = c.getContext('2d');
    x.translate(c.width / 2, c.height / 2); x.rotate((r * Math.PI) / 2); x.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }
  function layoutCrop() {
    if (!ed) return;
    const st = $('cropStage'), dpr = window.devicePixelRatio || 1;
    cc.width = st.clientWidth * dpr; cc.height = st.clientHeight * dpr;
    const pad = 28 * dpr, img = ed.img;
    const s = Math.min((cc.width - pad * 2) / img.width, (cc.height - pad * 2) / img.height);
    view = { s, x: (cc.width - img.width * s) / 2, y: (cc.height - img.height * s) / 2, dpr };
    drawCrop();
  }
  window.addEventListener('resize', () => { if (ed && !$('crop').classList.contains('hidden')) layoutCrop(); });
  const scr = () => ed.pts.map((p) => { const [x, y] = fwd(p, ed.rot); return [view.x + x * ed.img.width * view.s, view.y + y * ed.img.height * view.s]; });
  const midPoints = (pts) => pts.map((a, e) => { const b = pts[(e + 1) % 4]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; });

  function drawCrop() {
    const ctx = cc.getContext('2d'), img = ed.img;
    ctx.clearRect(0, 0, cc.width, cc.height);
    ctx.drawImage(img, view.x, view.y, img.width * view.s, img.height * view.s);
    const pts = scr();
    ctx.save(); ctx.fillStyle = 'rgba(14,37,87,.55)'; ctx.beginPath(); ctx.rect(0, 0, cc.width, cc.height);
    ctx.moveTo(...pts[0]); ctx.lineTo(...pts[3]); ctx.lineTo(...pts[2]); ctx.lineTo(...pts[1]); ctx.closePath(); ctx.fill('evenodd'); ctx.restore();
    ctx.strokeStyle = '#4C90F0'; ctx.lineWidth = 2.5 * view.dpr;
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p))); ctx.closePath(); ctx.stroke();
    midPoints(pts).forEach((m, e) => {
      const a = pts[e], b = pts[(e + 1) % 4], ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      ctx.save(); ctx.translate(m[0], m[1]); ctx.rotate(ang);
      const L = (drag === 4 + e ? 26 : 20) * view.dpr, T = 7 * view.dpr;
      ctx.beginPath(); ctx.roundRect(-L / 2, -T / 2, L, T, T / 2);
      ctx.fillStyle = drag === 4 + e ? '#F2C46D' : '#fff'; ctx.fill(); ctx.lineWidth = 2 * view.dpr; ctx.strokeStyle = '#F2C46D'; ctx.stroke(); ctx.restore();
    });
    pts.forEach((p, i) => {
      ctx.beginPath(); ctx.arc(p[0], p[1], (drag === i ? 16 : 12) * view.dpr, 0, Math.PI * 2);
      ctx.fillStyle = drag === i ? 'rgba(242,196,109,.45)' : 'rgba(255,255,255,.35)'; ctx.fill();
      ctx.lineWidth = 3 * view.dpr; ctx.strokeStyle = '#F2C46D'; ctx.stroke();
    });
  }
  function drawLoupe(i) {
    const pts = scr(), p = i < 4 ? pts[i] : midPoints(pts)[i - 4];
    const u = (p[0] - view.x) / view.s, v = (p[1] - view.y) / view.s;
    const lc = loupe.getContext('2d'), zoom = 2.5 / view.s / view.dpr, sz = 120 * zoom;
    lc.fillStyle = '#000'; lc.fillRect(0, 0, 120, 120);
    lc.drawImage(ed.img, u - sz / 2, v - sz / 2, sz, sz, 0, 0, 120, 120);
    lc.strokeStyle = '#F2C46D'; lc.lineWidth = 1.5;
    lc.beginPath(); lc.moveTo(60, 48); lc.lineTo(60, 72); lc.moveTo(48, 60); lc.lineTo(72, 60); lc.stroke();
    const onLeft = p[0] / view.dpr < cc.clientWidth / 2;
    loupe.style.left = onLeft ? 'auto' : '12px'; loupe.style.right = onLeft ? '12px' : 'auto';
  }
  const pointerPos = (e) => { const r = cc.getBoundingClientRect(); return [(e.clientX - r.left) * view.dpr, (e.clientY - r.top) * view.dpr]; };
  let grab = [0, 0], dragStart = null;
  cc.addEventListener('pointerdown', (e) => {
    if (!ed) return;
    const p = pointerPos(e), s = scr();
    let best = -1, bd = 44 * view.dpr;
    [...s, ...midPoints(s)].forEach((q, i) => { const d = Math.hypot(q[0] - p[0], q[1] - p[1]) + (i >= 4 ? 6 * view.dpr : 0); if (d < bd) { bd = d; best = i; } });
    if (best < 0) return;
    drag = best;
    const t = best < 4 ? s[best] : midPoints(s)[best - 4];
    grab = [t[0] - p[0], t[1] - p[1]];
    dragStart = { p, s };
    cc.setPointerCapture(e.pointerId);
    show(loupe); drawLoupe(best); drawCrop();
  });
  cc.addEventListener('pointermove', (e) => {
    if (drag < 0) return;
    const p = pointerPos(e), img = ed.img, cl = (v) => Math.max(0, Math.min(1, v));
    const toImg = (sx, sy) => inv([cl((sx - view.x) / (img.width * view.s)), cl((sy - view.y) / (img.height * view.s))], ed.rot);
    if (drag < 4) ed.pts[drag] = toImg(p[0] + grab[0], p[1] + grab[1]);
    else { // dời cả cạnh vuông góc với cạnh
      const e0 = drag - 4, e1 = (e0 + 1) % 4, S = dragStart.s;
      const ax = S[e1][0] - S[e0][0], ay = S[e1][1] - S[e0][1], L = Math.hypot(ax, ay) || 1, nx = -ay / L, ny = ax / L;
      const t = (p[0] - dragStart.p[0]) * nx + (p[1] - dragStart.p[1]) * ny;
      for (const k of [e0, e1]) ed.pts[k] = toImg(S[k][0] + t * nx, S[k][1] + t * ny);
    }
    drawCrop(); drawLoupe(drag);
  });
  const endDrag = () => { if (drag >= 0) { drag = -1; show(loupe, false); drawCrop(); } };
  cc.addEventListener('pointerup', endDrag);
  cc.addEventListener('pointercancel', endDrag);

  function isConvex(pts) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4], c = pts[(i + 2) % 4];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) < 1e-9) return false;
      if (sign && Math.sign(cr) !== sign) return false;
      sign = Math.sign(cr);
    }
    return true;
  }
  $('cropAuto').onclick = async () => {
    const p = ed.page; show('cropBusy');
    try {
      const r = await Scanner.call('refine', { blob: p.orig, initial: null });
      if (!ed || ed.page !== p) return;
      if (r.quad) { ed.pts = [0, 1, 2, 3].map((i) => [r.quad[2 * i] / p.ow, r.quad[2 * i + 1] / p.oh]); drawCrop(); toast(r.needsCheck ? 'Đã nhận lại – hãy kiểm tra các góc' : 'Đã nhận lại mép giấy'); }
      else toast('Không tự nhận được – hãy kéo 4 góc bằng tay');
    } catch (e) { toast('Lỗi nhận diện: ' + e.message); }
    show('cropBusy', false);
  };
  $('cropFull').onclick = () => { ed.pts = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawCrop(); };
  const rot = (d) => { ed.rot = (ed.rot + d + 4) % 4; ed.img = rotCanvas(ed.base, ed.rot); layoutCrop(); };
  $('cropRotL').onclick = () => rot(-1);
  $('cropRotR').onclick = () => rot(1);
  const closeCrop = () => { ed = null; show('crop', false); };
  $('cropCancel').onclick = closeCrop;
  $('cropDel').onclick = async () => {
    const { page, from } = ed;
    if (!confirm('Xóa trang này?')) return;
    closeCrop();
    if (from === 'batch') { batch.pages = batch.pages.filter((x) => x !== page); renderReview(); }
    else { show('viewer', false); await removePage(page); }
  };
  $('cropDone').onclick = async () => {
    if (!isConvex(ed.pts)) { toast('4 góc bị chéo nhau – hãy kéo lại'); return; }
    const { page, from } = ed;
    const full = ed.pts.every(([u, v]) => (u < 0.002 || u > 0.998) && (v < 0.002 || v > 0.998));
    page.quad = full ? null : ed.pts.flatMap(([u, v]) => [u * page.ow, v * page.oh]);
    page.rotation = ed.rot; page.needsCheck = false;
    closeCrop();
    if (from === 'batch') renderReview();
    else { await DB.putPage(page); touchDoc(); renderDoc(); if (!$('viewer').classList.contains('hidden')) openViewer(vwIndex); }
  };

  // ======================================================================
  // Tài liệu
  // ======================================================================
  let curDoc = null, curPages = [];
  async function openDoc(id) {
    curDoc = await DB.doc(id);
    if (!curDoc) return;
    curPages = await DB.pagesOf(curDoc);
    curDoc.order = curPages.map((p) => p.id);
    built = null;
    show('doc');
    renderDoc();
  }
  function curFilter() { return curDoc.filter === 'original' ? 'original' : 'document'; }
  function renderDoc() {
    $('docName').textContent = curDoc.name;
    document.querySelectorAll('#filterBar .rb[data-f]').forEach((b) => b.classList.toggle('active', b.dataset.f === curFilter()));
    $('flatBtn').classList.toggle('active', curDoc.flat !== false);
    const box = $('docPages'); box.innerHTML = '';
    const n = curPages.length;
    curPages.forEach((p, i) => {
      const el = document.createElement('div');
      el.className = 'page';
      el.innerHTML = `<div class="thumb loading"><img alt="Trang ${i + 1}">${p.card ? '<span class="badge">CCCD</span>' : ''}${p.needsCheck ? '<span class="badge warn">Kiểm tra góc</span>' : ''}<span class="pending"><i></i></span></div>
        <div class="num">${i + 1}</div>
        <div class="acts"><button data-a="left" aria-label="Lên trước"${i === 0 ? ' disabled' : ''}>${ic('left')}</button>
        <button data-a="edit" aria-label="Chỉnh góc">${ic('full')}</button>
        <button data-a="share" class="share" aria-label="Chia sẻ trang này">${ic('share')}</button>
        <button data-a="del" class="del" aria-label="Xóa">${ic('x')}</button>
        <button data-a="right" aria-label="Ra sau"${i === n - 1 ? ' disabled' : ''}>${ic('right')}</button></div>`;
      const img = el.querySelector('img');
      setImg(img, p, effFilter(p, curDoc));
      img.onclick = () => openViewer(i);
      el.querySelector('.acts').onclick = async (e) => {
        const a = e.target.closest('button')?.dataset.a;
        if (a === 'edit') editCorners(p, 'doc');
        if (a === 'share') openPageShare(p, i);
        if (a === 'del') { if (confirm('Xóa trang này?')) await removePage(p); }
        if (a === 'left' || a === 'right') {
          const j = i + (a === 'left' ? -1 : 1);
          [curPages[i], curPages[j]] = [curPages[j], curPages[i]];
          await touchDoc(); renderDoc();
        }
      };
      box.appendChild(el);
    });
    const cards = curPages.filter((p) => p.card).length;
    $('status').textContent = `${n} trang${cards ? ` (${cards} ảnh CCCD)` : ''}`;
    $('docExport').disabled = $('docShare').disabled = !n;
  }
  async function touchDoc() {
    curDoc.order = curPages.map((p) => p.id);
    curDoc.updated = Date.now(); built = null;
    await DB.putDoc(curDoc);
  }
  async function removePage(p) {
    curPages = curPages.filter((x) => x !== p);
    await DB.delPage(p.id);
    await touchDoc();
    if (!curPages.length) { await DB.delDoc(curDoc); show('doc', false); curDoc = null; toast('Tài liệu không còn trang nào – đã xóa'); loadLibrary(); return; }
    renderDoc();
  }
  $('docBack').onclick = () => { show('doc', false); curDoc = null; loadLibrary(); };
  $('docTitle').onclick = async () => { if (await renameDoc(curDoc)) renderDoc(); };
  $('filterBar').onclick = async (e) => {
    const b = e.target.closest('.rb'); if (!b || !curDoc) return;
    if (b.id === 'flatBtn') { curDoc.flat = curDoc.flat === false; toast(curDoc.flat ? 'Đã bật làm phẳng trang cong' : 'Đã tắt làm phẳng trang cong'); }
    else curDoc.filter = b.dataset.f;
    await touchDoc(); renderDoc();
  };
  $('docAdd').onclick = () => openCameraFor(curDoc.id, !!curDoc.card);
  $('docImport').onclick = () => { newBatch(curDoc.id, false); $('fileGallery').click(); };
  $('docRedetect').onclick = async () => {
    if (!confirm('Nhận lại mép giấy cho tất cả trang từ ảnh gốc? Các góc đã chỉnh tay sẽ bị thay.')) return;
    const d = curDoc;
    let k = 0;
    for (const p of curPages) {
      $('status').textContent = `Đang nhận lại góc ${++k}/${curPages.length}…`;
      try {
        const r = await Scanner.call('refine', { blob: p.orig, initial: null });
        p.quad = r.quad || null; p.needsCheck = r.needsCheck || !r.quad;
        await DB.putPage(p);
      } catch (e) { /* bỏ qua trang lỗi */ }
      if (curDoc !== d) return;
    }
    await touchDoc(); renderDoc();
    toast('Đã nhận lại mép giấy');
  };

  // ---------- Xem 1 trang ----------
  let vwIndex = -1, vwUrl = null;
  async function openViewer(i) {
    if (i < 0 || i >= curPages.length) return;
    vwIndex = i;
    const p = curPages[i], f = effFilter(p, curDoc);
    show('viewer');
    $('vwTitle').textContent = `Trang ${i + 1}/${curPages.length}`;
    $('vwPrev').disabled = i === 0; $('vwNext').disabled = i === curPages.length - 1;
    $('vwImg').classList.remove('zoom');
    thumbUrl(p, f).then((u) => { if (vwIndex === i && !vwUrl) $('vwImg').src = u; }).catch(() => {});
    if (vwUrl) { URL.revokeObjectURL(vwUrl); vwUrl = null; }
    show('vwBusy');
    try {
      const r = await fullView(p, f, true);
      if (vwIndex !== i) return;
      vwUrl = URL.createObjectURL(r.blob);
      $('vwImg').src = vwUrl;
    } catch (e) { toast('Lỗi xử lý ảnh: ' + e.message); }
    if (vwIndex === i) show('vwBusy', false);
  }
  function closeViewer() { show('viewer', false); vwIndex = -1; if (vwUrl) { URL.revokeObjectURL(vwUrl); vwUrl = null; } }
  $('vwBack').onclick = () => { closeViewer(); renderDoc(); };
  $('vwPrev').onclick = () => openViewer(vwIndex - 1);
  $('vwNext').onclick = () => openViewer(vwIndex + 1);
  $('vwImg').onclick = () => $('vwImg').classList.toggle('zoom');
  $('vwEdit').onclick = () => editCorners(curPages[vwIndex], 'doc');
  $('vwRot').onclick = async () => {
    const p = curPages[vwIndex]; p.rotation = ((p.rotation || 0) + 1) % 4;
    await DB.putPage(p); await touchDoc(); openViewer(vwIndex);
  };
  $('vwShare').onclick = $('vwShare2').onclick = () => openPageShare(curPages[vwIndex], vwIndex);
  $('vwDel').onclick = async () => {
    const p = curPages[vwIndex], i = vwIndex;
    if (!confirm('Xóa trang này?')) return;
    await removePage(p);
    if (curDoc && curPages.length) openViewer(Math.min(i, curPages.length - 1)); else closeViewer();
  };
  let swX = null;
  $('vwStage').addEventListener('touchstart', (e) => { swX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  $('vwStage').addEventListener('touchend', (e) => {
    if (swX === null || $('vwImg').classList.contains('zoom')) return;
    const dx = e.changedTouches[0].clientX - swX; swX = null;
    if (Math.abs(dx) > 60) openViewer(vwIndex + (dx < 0 ? 1 : -1));
  });

  // ======================================================================
  // Xuất PDF / ảnh
  // ======================================================================
  let built = null;
  const fileBase = () => safeName($('optName').value || (curDoc && curDoc.name));

  async function encodePage(p, q) {
    const r = await fullView(p, effFilter(p, curDoc), true);
    let blob = r.blob, w = r.w, h = r.h;
    if (q !== 'max') {
      const bm = await createImageBitmap(blob);
      const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height;
      c.getContext('2d').drawImage(bm, 0, 0); bm.close && bm.close();
      blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', +q));
    }
    return { blob, bytes: new Uint8Array(await blob.arrayBuffer()), w, h, card: !!p.card };
  }
  async function buildPdf() {
    $('doShare').disabled = $('doDownload').disabled = $('doImages').disabled = true;
    const size = $('optSize').value, q = $('optQuality').value, doc = curDoc, cm = $('optCard').value;
    const key = [size, q, cm, fileBase(), curPages.map((p) => p.id + ':' + renderKey(p, effFilter(p, doc))).join(',')].join('|');
    if (built && built.key === key) { $('doShare').disabled = $('doDownload').disabled = $('doImages').disabled = false; return built; }
    const enc = [];
    for (let i = 0; i < curPages.length; i++) {
      $('sheetInfo').textContent = `Đang làm nét trang ${i + 1}/${curPages.length}…`;
      enc.push(await encodePage(curPages[i], q));
      if (curDoc !== doc) return null;
    }
    $('sheetInfo').textContent = 'Đang tạo PDF…';
    const { blob, sheets } = PDF.build(enc, size, fileBase(), cm);
    built = { key, blob, jpgs: enc.map((e) => e.blob) };
    $('sheetInfo').textContent = `${curPages.length} ảnh → ${sheets} trang PDF · ${(blob.size / 1048576).toFixed(2)} MB`;
    $('doShare').disabled = $('doDownload').disabled = $('doImages').disabled = false;
    return built;
  }
  const openExport = () => { if (!curPages.length) return; $('optName').value = curDoc.name; show('optCardRow', curPages.some((p) => p.card)); $('optCard').value = localStorage.getItem('nk.cardLayout') || 'pair'; show('sheet'); buildPdf().catch((e) => { $('sheetInfo').textContent = 'Lỗi: ' + e.message; }); };
  $('docExport').onclick = openExport;
  $('sheetClose').onclick = () => { show('sheet', false); if ($('doc').classList.contains('hidden')) loadLibrary(); };
  $('sheet').onclick = (e) => { if (e.target === $('sheet')) show('sheet', false); };
  $('optSize').onchange = $('optQuality').onchange = () => buildPdf();
  $('optCard').onchange = () => { localStorage.setItem('nk.cardLayout', $('optCard').value); buildPdf(); };
  let nameT;
  $('optName').oninput = () => {
    built = null; $('doShare').disabled = $('doDownload').disabled = true;
    clearTimeout(nameT);
    nameT = setTimeout(async () => {
      const v = $('optName').value.trim();
      if (v && curDoc && v !== curDoc.name) { curDoc.name = v; await DB.putDoc(curDoc); $('docName').textContent = v; }
      buildPdf();
    }, 400);
  };
  $('docShare').onclick = async () => {
    if (!curPages.length) return;
    $('optName').value = curDoc.name; $('optCard').value = localStorage.getItem('nk.cardLayout') || 'pair';
    toast('Đang tạo PDF…', 1500);
    const b = await buildPdf();
    if (b) shareOrDownload([new File([b.blob], fileBase() + '.pdf', { type: 'application/pdf' })], fileBase());
  };

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  async function shareOrDownload(files, title) {
    if (navigator.canShare && navigator.canShare({ files })) {
      try { await navigator.share({ files, title }); return; }
      catch (e) { if (e.name === 'AbortError') return; toast('Không chia sẻ được – đã tải về máy'); }
    } else toast('Máy không hỗ trợ chia sẻ – đã tải về máy');
    for (const f of files) { download(f, f.name); await new Promise((r) => setTimeout(r, 350)); }
  }
  $('doShare').onclick = () => { const b = built; if (b) shareOrDownload([new File([b.blob], fileBase() + '.pdf', { type: 'application/pdf' })], fileBase()); };
  $('doDownload').onclick = () => { if (built) download(built.blob, fileBase() + '.pdf'); };
  $('doImages').onclick = async () => {
    const b = await buildPdf(); if (!b) return;
    const files = b.jpgs.map((j, i) => new File([j], `${fileBase()}_${i + 1}.jpg`, { type: 'image/jpeg' }));
    shareOrDownload(files, fileBase());
  };

  // ---------- Chia sẻ 1 trang ----------
  let pageFiles = null;
  async function openPageShare(p, i) {
    pageFiles = null;
    const name = `${safeName(curDoc.name)}_trang${i + 1}`;
    $('psTitle').textContent = `Chia sẻ trang ${i + 1}`;
    $('psName').value = name;
    $('psImg').src = '';
    thumbUrl(p, effFilter(p, curDoc)).then((u) => ($('psImg').src = u)).catch(() => {});
    ['psJpg', 'psPdf', 'psSave'].forEach((id) => ($(id).disabled = true));
    $('psInfo').textContent = 'Đang làm nét trang này…';
    show('pageShare');
    try {
      const enc = await encodePage(p, 'max');
      const { blob } = PDF.build([enc], 'a4', name, 'single');
      pageFiles = { jpg: enc.blob, pdf: blob };
      $('psInfo').textContent = `Ảnh ${(enc.blob.size / 1048576).toFixed(2)} MB · PDF ${(blob.size / 1048576).toFixed(2)} MB`;
      ['psJpg', 'psPdf', 'psSave'].forEach((id) => ($(id).disabled = false));
    } catch (e) { $('psInfo').textContent = 'Lỗi xử lý ảnh: ' + e.message; }
  }
  const psBase = () => safeName($('psName').value || 'Trang');
  $('psJpg').onclick = () => pageFiles && shareOrDownload([new File([pageFiles.jpg], psBase() + '.jpg', { type: 'image/jpeg' })], psBase());
  $('psPdf').onclick = () => pageFiles && shareOrDownload([new File([pageFiles.pdf], psBase() + '.pdf', { type: 'application/pdf' })], psBase());
  $('psSave').onclick = () => { if (pageFiles) { download(pageFiles.pdf, psBase() + '.pdf'); toast('Đã tải PDF trang này về máy'); } };
  $('psClose').onclick = () => show('pageShare', false);
  $('pageShare').onclick = (e) => { if (e.target === $('pageShare')) show('pageShare', false); };

  // ======================================================================
  // Nút màn chính, cài app, khởi động
  // ======================================================================
  $('btnCamera').onclick = $('tileCamera').onclick = $('fab').onclick = () => openCameraFor(null, false);
  $('btnCCCD').onclick = $('tileCCCD').onclick = () => openCameraFor(null, true);
  $('btnGallery').onclick = $('tileGallery').onclick = () => { newBatch(null, false); $('fileGallery').click(); };
  const openHelp = () => show('help');
  $('btnInfo').onclick = $('tileHelp').onclick = openHelp;
  $('helpClose').onclick = () => show('help', false);
  $('help').onclick = (e) => { if (e.target === $('help')) show('help', false); };

  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; show('btnInstall'); });
  const doInstall = async () => {
    if (window.matchMedia('(display-mode: standalone)').matches) { toast('App đã được cài rồi'); return; }
    if (!installEvt) { openHelp(); toast('Làm theo bước 5 để thêm app ra màn hình chính', 3500); return; }
    installEvt.prompt(); await installEvt.userChoice; installEvt = null; show('btnInstall', false);
  };
  $('btnInstall').onclick = $('tileInstall').onclick = doInstall;
  window.addEventListener('appinstalled', () => { show('btnInstall', false); toast('Đã cài app ra màn hình chính'); });

  if ('serviceWorker' in navigator) {
    const hadSW = !!navigator.serviceWorker.controller;
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {}));
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadSW || reloaded || batch || ed || Camera.isOpen()) return;
      reloaded = true; location.reload();
    });
  }

  (async () => {
    try {
      const m = await DB.migrateOld();
      if (m) toast(`Đã chuyển ${m.order.length} trang của bản cũ vào thư viện`, 3500);
    } catch (e) { /* bỏ qua */ }
    try { await loadLibrary(); } catch (e) { toast('Trình duyệt chặn lưu trữ – tài liệu sẽ mất khi đóng app'); renderLibrary(); }
  })();
})();
