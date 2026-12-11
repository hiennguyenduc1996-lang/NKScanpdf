// ops.js — image jobs shared by the worker (scan-worker.js) and the main-thread
// fallback: decode, live detection, post-capture refinement, page rendering.
(function (root) {
  'use strict';
  const D = () => root.Detector;
  const hasOff = typeof OffscreenCanvas !== 'undefined';
  const mk = (w, h) => {
    if (hasOff) return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  };
  const toBlob = (c, type, q) => (c.convertToBlob ? c.convertToBlob({ type, quality: q })
    : new Promise((r) => c.toBlob(r, type, q)));

  /** Draws src (bitmap/canvas) scaled to fit maxDim, halving in steps for clean downscales. */
  function drawScaled(src, maxDim) {
    const k = Math.min(1, maxDim / Math.max(src.width, src.height));
    const tw = Math.max(1, Math.round(src.width * k)), th = Math.max(1, Math.round(src.height * k));
    let cur = src, cw = src.width, ch = src.height;
    while (cw / 2 >= tw * 1.05 && ch / 2 >= th * 1.05) {
      const nw = Math.round(cw / 2), nh = Math.round(ch / 2), c = mk(nw, nh), x = c.getContext('2d');
      x.imageSmoothingQuality = 'high'; x.drawImage(cur, 0, 0, nw, nh);
      cur = c; cw = nw; ch = nh;
    }
    const out = mk(tw, th), ctx = out.getContext('2d');
    ctx.imageSmoothingQuality = 'high'; ctx.drawImage(cur, 0, 0, tw, th);
    return out;
  }
  function pixels(src, maxDim) {
    const c = drawScaled(src, maxDim);
    const id = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    return { data: id.data, w: c.width, h: c.height };
  }
  function toCanvas(data, w, h) {
    const c = mk(w, h);
    c.getContext('2d').putImageData(new ImageData(data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data.buffer || data), w, h), 0, 0);
    return c;
  }
  function rotateRGBA(d, w, h, r) {
    r = ((r % 4) + 4) % 4;
    if (!r) return { data: d, w, h };
    const nw = r % 2 ? h : w, nh = r % 2 ? w : h, out = new Uint8ClampedArray(d.length), o32 = new Uint32Array(out.buffer), i32 = new Uint32Array(d.buffer, d.byteOffset, w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let X, Y;
      if (r === 1) { X = h - 1 - y; Y = x; } else if (r === 2) { X = w - 1 - x; Y = h - 1 - y; } else { X = y; Y = w - 1 - x; }
      o32[Y * nw + X] = i32[y * w + x];
    }
    return { data: out, w: nw, h: nh };
  }

  /** Normalizes a camera/gallery image: upright (EXIF), ≤ maxDim, JPEG. */
  async function normalize({ blob, maxDim, quality }) {
    // CHÉP hẳn nội dung ảnh ra ngay: tệp do điện thoại đưa (thư viện / camera hệ thống) chỉ là tham chiếu
    // tới tệp tạm, lưu nguyên vào máy thì sau này có thể báo "An error occurred reading the blob"
    blob = new Blob([await blob.arrayBuffer()], { type: blob.type || 'image/jpeg' });
    const bmp = await createImageBitmap(blob);
    // ảnh đã đủ nhỏ và đúng định dạng -> giữ nguyên tệp gốc (không nén lại, không mất chi tiết)
    if (Math.max(bmp.width, bmp.height) <= (maxDim || 3200) && /^image\/(jpeg|png|webp)$/.test(blob.type)) {
      const r = { blob, w: bmp.width, h: bmp.height };
      bmp.close && bmp.close();
      return r;
    }
    const c = drawScaled(bmp, maxDim || 3200);
    bmp.close && bmp.close();
    const out = await toBlob(c, 'image/jpeg', quality || 0.92);
    return { blob: out, w: c.width, h: c.height };
  }

  /** Viewfinder detection on a small frame; quad returned normalized to 0..1. */
  async function detect({ bmp, live }) {
    const { data, w, h } = pixels(bmp, 1000);
    bmp.close && bmp.close();
    const q = D().detectQuad(data, w, h, { live: live !== false });
    return { quad: q ? q.map((v, i) => (i % 2 === 0 ? v / w : v / h)) : null };
  }

  /** CaptureRefine on the stored still; quads in still pixels. */
  async function refine({ blob, initial }) {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width, H = bmp.height;
    const { data, w, h } = pixels(bmp, 3200);
    bmp.close && bmp.close();
    const k = w / W;
    const init = initial ? initial.map((v) => v * k) : null;
    const r = D().refine(data, w, h, init);
    return { quad: r.quad ? r.quad.map((v) => v / k) : null, needsCheck: r.needsCheck, w: W, h: H };
  }

  /** Re-detect on the still with a fresh full pass (editor's Auto button). */
  async function autodetect({ blob }) {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width;
    const { data, w, h } = pixels(bmp, 1600);
    bmp.close && bmp.close();
    const q = D().detectQuad(data, w, h, { live: false });
    const k = w / W;
    return { quad: q ? q.map((v) => v / k) : null, plausible: q ? D().plausibility(q, w, h).plausible : false };
  }

  /**
   * Page render: warp the still through quad (or keep the frame), bake the
   * rotation, apply the enhancement filter, encode JPEG.
   */
  async function render({ blob, quad, rotation, filter, maxEdge, quality, type, card }) {
    const bmp = await createImageBitmap(blob);
    const W = bmp.width;
    let img;
    if (quad) {
      // read the still at a resolution that still covers maxEdge output pixels
      const { data, w, h } = pixels(bmp, Math.max(maxEdge * 1.25, 1200));
      const k = w / W;
      const q = quad.map((v) => v * k);
      let size = null;
      if (card) { // ID-1 card 85.6 × 53.98 mm: force the true aspect
        const [ow, oh] = D().warpSize(q, maxEdge);
        const long = Math.min(maxEdge, Math.max(ow, oh)), short = Math.round(long * 53.98 / 85.6);
        size = ow >= oh ? [long, short] : [short, long];
      }
      img = D().warp(data, w, h, q, maxEdge, size);
    } else {
      img = pixels(bmp, maxEdge);
    }
    bmp.close && bmp.close();
    let r = rotateRGBA(img.data, img.w, img.h, rotation || 0);
    let f = String(filter || 'document');
    if (f.endsWith('+flat')) { // làm phẳng trang cong (không áp cho CCCD)
      f = f.slice(0, -5);
      if (!card) { const fl = D().flatten(r.data, r.w, r.h); if (fl) r = { data: fl, w: r.w, h: r.h }; }
    }
    if (card && f === 'document') f = 'card'; // CCCD: bộ lọc riêng cho thẻ
    const out = D().applyFilter(r.data, r.w, r.h, f);
    const c = toCanvas(out, r.w, r.h);
    const b = await toBlob(c, type || 'image/jpeg', quality || 0.92);
    return { blob: b, w: r.w, h: r.h };
  }

  root.Ops = { normalize, detect, refine, autodetect, render, rotateRGBA };
})(typeof self !== 'undefined' ? self : globalThis);
