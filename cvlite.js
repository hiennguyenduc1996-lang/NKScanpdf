// cvlite.js — the small slice of OpenCV that the OpenScan detector needs,
// written in plain JavaScript (no 10 MB wasm download, runs in a Worker).
// Images are single-channel Uint8Array (or Float32Array) with explicit w, h.
// Point lists are flat arrays [x0, y0, x1, y1, ...].
(function (root) {
  'use strict';

  // ---------- borders ----------
  const reflect101 = (i, n) => {
    if (n === 1) return 0;
    while (i < 0 || i >= n) { if (i < 0) i = -i; if (i >= n) i = 2 * n - 2 - i; }
    return i;
  };
  const clampI = (i, n) => (i < 0 ? 0 : i >= n ? n - 1 : i);

  // ---------- color ----------
  /** RGBA bytes -> gray, OpenCV fixed-point weights (R .299, G .587, B .114). */
  function rgbaToGray(rgba, w, h) {
    const n = w * h, g = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      g[i] = (rgba[j] * 4899 + rgba[j + 1] * 9617 + rgba[j + 2] * 1868 + 8192) >> 14;
    }
    return g;
  }

  /** RGBA bytes -> {s, v} planes of OpenCV 8-bit HSV (H is never needed). */
  function rgbaToSV(rgba, w, h) {
    const n = w * h, s = new Uint8Array(n), v = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      v[i] = mx;
      s[i] = mx === 0 ? 0 : Math.round((255 * (mx - mn)) / mx);
    }
    return { s, v };
  }

  // ---------- resampling ----------
  /** INTER_AREA style downscale of RGBA (box filter with fractional coverage). */
  function resizeAreaRGBA(src, w, h, nw, nh) {
    if (nw === w && nh === h) return new Uint8ClampedArray(src);
    const fx = w / nw, fy = h / nh;
    // horizontal pass -> float rows
    const tmp = new Float32Array(nw * h * 4);
    const xs = [];
    for (let x = 0; x < nw; x++) {
      const a = x * fx, b = a + fx; const lst = [];
      for (let sx = Math.floor(a); sx < Math.ceil(b) && sx < w; sx++) {
        const wt = Math.min(b, sx + 1) - Math.max(a, sx);
        if (wt > 1e-6) lst.push(sx, wt / fx);
      }
      xs.push(lst);
    }
    for (let y = 0; y < h; y++) {
      const ro = y * w * 4, to = y * nw * 4;
      for (let x = 0; x < nw; x++) {
        const lst = xs[x]; let r = 0, g = 0, bl = 0, al = 0;
        for (let k = 0; k < lst.length; k += 2) {
          const p = ro + lst[k] * 4, wt = lst[k + 1];
          r += src[p] * wt; g += src[p + 1] * wt; bl += src[p + 2] * wt; al += src[p + 3] * wt;
        }
        const q = to + x * 4; tmp[q] = r; tmp[q + 1] = g; tmp[q + 2] = bl; tmp[q + 3] = al;
      }
    }
    const out = new Uint8ClampedArray(nw * nh * 4);
    // vertical pass, accumulated in float
    const acc = new Float32Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const a = y * fy, b = a + fy, oo = y * nw * 4;
      for (let sy = Math.floor(a); sy < Math.ceil(b) && sy < h; sy++) {
        const wt = (Math.min(b, sy + 1) - Math.max(a, sy)) / fy;
        if (wt <= 1e-6) continue;
        const to = sy * nw * 4;
        for (let k = 0; k < nw * 4; k++) acc[oo + k] += tmp[to + k] * wt;
      }
    }
    for (let k = 0; k < acc.length; k++) out[k] = Math.round(acc[k]);
    return out;
  }

  // ---------- filtering ----------
  function gaussKernel(k, sigma) {
    if (!(sigma > 0)) sigma = 0.3 * ((k - 1) * 0.5 - 1) + 0.8;
    const r = (k - 1) / 2, ker = new Float32Array(k); let sum = 0;
    for (let i = 0; i < k; i++) { const x = i - r; ker[i] = Math.exp(-(x * x) / (2 * sigma * sigma)); sum += ker[i]; }
    for (let i = 0; i < k; i++) ker[i] /= sum;
    return ker;
  }

  /** Separable convolution with a symmetric kernel; float output. border: 'reflect101' | 'replicate'. */
  function sepFilter(src, w, h, ker, border) {
    const r = (ker.length - 1) >> 1, bf = border === 'replicate' ? clampI : reflect101;
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const xi = new Int32Array(w + 2 * r);
    for (let i = -r; i < w + r; i++) xi[i + r] = bf(i, w);
    for (let y = 0; y < h; y++) {
      const ro = y * w;
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let k = 0; k < ker.length; k++) s += src[ro + xi[x + k]] * ker[k];
        tmp[ro + x] = s;
      }
    }
    const yi = new Int32Array(h + 2 * r);
    for (let i = -r; i < h + r; i++) yi[i + r] = bf(i, h) * w;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let k = 0; k < ker.length; k++) s += tmp[yi[y + k] + x] * ker[k];
        out[y * w + x] = s;
      }
    }
    return out;
  }

  const toU8 = (f) => { const o = new Uint8Array(f.length); for (let i = 0; i < f.length; i++) { const v = Math.round(f[i]); o[i] = v < 0 ? 0 : v > 255 ? 255 : v; } return o; };

  function gaussianBlur(src, w, h, k, sigma) {
    const f = sepFilter(src, w, h, gaussKernel(k, sigma || 0), 'reflect101');
    return src instanceof Float32Array ? f : toU8(f);
  }

  /** Normalized box blur (Imgproc.blur), reflect101. */
  function boxBlur(src, w, h, k) {
    const ker = new Float32Array(k).fill(1 / k);
    return toU8(sepFilter(src, w, h, ker, 'reflect101'));
  }

  // ---------- binary morphology (0 / 255) ----------
  function morph1D(src, w, h, k, horizontal, isMax) {
    const out = new Uint8Array(w * h), r = (k - 1) >> 1, r2 = k - 1 - r;
    for (let a = 0; a < (horizontal ? h : w); a++) {
      const n = horizontal ? w : h;
      for (let b = 0; b < n; b++) {
        let v = isMax ? 0 : 255;
        const lo = Math.max(0, b - r), hi = Math.min(n - 1, b + r2);
        for (let c = lo; c <= hi; c++) {
          const p = horizontal ? src[a * w + c] : src[c * w + a];
          if (isMax) { if (p > v) { v = p; if (v === 255) break; } } else if (p < v) { v = p; if (v === 0) break; }
        }
        out[horizontal ? a * w + b : b * w + a] = v;
      }
    }
    return out;
  }
  /** Rect-kernel dilate / erode via running window (fast for big kernels). */
  function morphFast(src, w, h, kw, kh, isMax) {
    return morphRun(morphRun(src, w, h, kw, true, isMax), w, h, kh, false, isMax);
  }
  function morphRun(src, w, h, k, horizontal, isMax) {
    if (k <= 1) return src.slice();
    const out = new Uint8Array(w * h), r = (k - 1) >> 1, r2 = k - 1 - r;
    const lines = horizontal ? h : w, n = horizontal ? w : h;
    const cnt = new Int32Array(n + 1);
    for (let a = 0; a < lines; a++) {
      // prefix count of "on" pixels (255 for dilate, 0 for erode)
      cnt[0] = 0;
      for (let b = 0; b < n; b++) {
        const p = horizontal ? src[a * w + b] : src[b * w + a];
        cnt[b + 1] = cnt[b] + (isMax ? (p ? 1 : 0) : (p ? 0 : 1));
      }
      for (let b = 0; b < n; b++) {
        const lo = Math.max(0, b - r), hi = Math.min(n - 1, b + r2);
        const any = cnt[hi + 1] - cnt[lo] > 0;
        out[horizontal ? a * w + b : b * w + a] = isMax ? (any ? 255 : 0) : (any ? 0 : 255);
      }
    }
    return out;
  }
  const dilate = (src, w, h, k, k2) => morphFast(src, w, h, k, k2 || k, true);
  const erode = (src, w, h, k, k2) => morphFast(src, w, h, k, k2 || k, false);
  const morphOpen = (src, w, h, k) => dilate(erode(src, w, h, k), w, h, k);
  const morphClose = (src, w, h, k) => erode(dilate(src, w, h, k), w, h, k);

  // ---------- Canny (aperture 3, L1 gradient, like OpenCV defaults) ----------
  function canny(gray, w, h, low, high) {
    const n = w * h, dx = new Int32Array(n), dy = new Int32Array(n), mag = new Int32Array(n);
    for (let y = 0; y < h; y++) {
      const ym = clampI(y - 1, h) * w, y0 = y * w, yp = clampI(y + 1, h) * w;
      for (let x = 0; x < w; x++) {
        const xm = clampI(x - 1, w), xp = clampI(x + 1, w);
        const gx = (gray[ym + xp] + 2 * gray[y0 + xp] + gray[yp + xp]) - (gray[ym + xm] + 2 * gray[y0 + xm] + gray[yp + xm]);
        const gy = (gray[yp + xm] + 2 * gray[yp + x] + gray[yp + xp]) - (gray[ym + xm] + 2 * gray[ym + x] + gray[ym + xp]);
        const i = y0 + x; dx[i] = gx; dy[i] = gy; mag[i] = Math.abs(gx) + Math.abs(gy);
      }
    }
    const lo = Math.floor(low), hi = Math.floor(high);
    // 0 = not edge, 1 = weak candidate, 2 = strong
    const st = new Uint8Array(n); const stack = new Int32Array(n); let sp = 0;
    const TG22 = 0.4142135623730951, TG67 = 2.414213562373095;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, m = mag[i];
        if (m <= lo) continue;
        const ax = Math.abs(dx[i]), ay = Math.abs(dy[i]);
        const get = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h ? 0 : mag[yy * w + xx]);
        let keep;
        if (ay < ax * TG22) keep = m > get(x - 1, y) && m >= get(x + 1, y);
        else if (ay > ax * TG67) keep = m > get(x, y - 1) && m >= get(x, y + 1);
        else {
          const s = (dx[i] ^ dy[i]) < 0 ? -1 : 1;
          keep = m > get(x - s, y - 1) && m > get(x + s, y + 1);
        }
        if (!keep) continue;
        if (m > hi) { st[i] = 2; stack[sp++] = i; } else st[i] = 1;
      }
    }
    while (sp > 0) {
      const i = stack[--sp], x = i % w, y = (i - x) / w;
      for (let yy = y - 1; yy <= y + 1; yy++) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = x - 1; xx <= x + 1; xx++) {
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (st[j] === 1) { st[j] = 2; stack[sp++] = j; }
        }
      }
    }
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (st[i] === 2) out[i] = 255;
    return out;
  }

  // ---------- CLAHE ----------
  function clahe(gray, w, h, clip, tiles) {
    const tx = tiles, ty = tiles;
    const tw = Math.ceil(w / tx), th = Math.ceil(h / ty);
    const luts = new Uint8Array(tx * ty * 256);
    const hist = new Int32Array(256);
    for (let j = 0; j < ty; j++) for (let i = 0; i < tx; i++) {
      hist.fill(0);
      const x0 = i * tw, y0 = j * th, x1 = Math.min(w, x0 + tw), y1 = Math.min(h, y0 + th);
      // tiles past the edge are filled by reflection in OpenCV; reflect the coords
      let area = 0;
      for (let y = y0; y < y0 + th; y++) {
        const yy = reflect101(y, h) * w;
        for (let x = x0; x < x0 + tw; x++) { hist[gray[yy + reflect101(x, w)]]++; area++; }
      }
      void x1; void y1;
      let limit = Math.max(1, Math.floor((clip * area) / 256));
      let clipped = 0;
      for (let k = 0; k < 256; k++) if (hist[k] > limit) { clipped += hist[k] - limit; hist[k] = limit; }
      const batch = Math.floor(clipped / 256), residual = clipped - batch * 256;
      for (let k = 0; k < 256; k++) hist[k] += batch;
      if (residual > 0) { const step = Math.max(1, Math.floor(256 / residual)); for (let k = 0, r = residual; k < 256 && r > 0; k += step, r--) hist[k]++; }
      const scale = 255 / area; let sum = 0; const base = (j * tx + i) * 256;
      for (let k = 0; k < 256; k++) { sum += hist[k]; luts[base + k] = Math.min(255, Math.round(sum * scale)); }
    }
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const ty_ = (y + 0.5) / th - 0.5; let j0 = Math.floor(ty_), j1 = j0 + 1; const fy = ty_ - j0;
      j0 = Math.max(0, Math.min(ty - 1, j0)); j1 = Math.max(0, Math.min(ty - 1, j1));
      for (let x = 0; x < w; x++) {
        const tx_ = (x + 0.5) / tw - 0.5; let i0 = Math.floor(tx_), i1 = i0 + 1; const fx = tx_ - i0;
        i0 = Math.max(0, Math.min(tx - 1, i0)); i1 = Math.max(0, Math.min(tx - 1, i1));
        const v = gray[y * w + x];
        const a = luts[(j0 * tx + i0) * 256 + v], b = luts[(j0 * tx + i1) * 256 + v];
        const c = luts[(j1 * tx + i0) * 256 + v], d = luts[(j1 * tx + i1) * 256 + v];
        out[y * w + x] = Math.round((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy);
      }
    }
    return out;
  }

  /** adaptiveThreshold(GAUSSIAN_C, THRESH_BINARY): 255 where src > gaussMean - C. */
  function adaptiveThresholdGauss(gray, w, h, block, C) {
    const mean = sepFilter(gray, w, h, gaussKernel(block, 0), 'replicate');
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) {
      // OpenCV rounds the mean to 8 bit before comparing
      const m = Math.round(mean[i]);
      out[i] = gray[i] > m - C ? 255 : 0;
    }
    return out;
  }

  // ---------- contours (Suzuki–Abe border following) ----------
  // Neighbour order is counter-clockwise on screen (y down): E, NE, N, NW, W, SW, S, SE.
  const NX = [1, 1, 0, -1, -1, -1, 0, 1], NY = [0, -1, -1, -1, 0, 1, 1, 1];

  /**
   * findContours(binary, mode 'external' | 'list') with CHAIN_APPROX_SIMPLE.
   * Like OpenCV, the 1-pixel image border is treated as background.
   */
  function findContours(bin, w, h, mode) {
    const W = w + 2, H = h + 2, f = new Int32Array(W * H);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) if (bin[y * w + x]) f[(y + 1) * W + x + 1] = 1;
    const isOuter = [false, false], parent = [0, 0];
    const out = [];
    let nbd = 1;
    for (let i = 1; i < H - 1; i++) {
      let lnbd = 1;
      for (let j = 1; j < W - 1; j++) {
        const p = i * W + j, fv = f[p];
        if (fv === 0) continue;
        let outer = false, i2, j2;
        if (fv === 1 && f[p - 1] === 0) { outer = true; i2 = i; j2 = j - 1; }
        else if (fv >= 1 && f[p + 1] === 0) { outer = false; i2 = i; j2 = j + 1; if (fv > 1) lnbd = fv; }
        else { if (fv !== 1) lnbd = Math.abs(fv); continue; }
        nbd++;
        const bOuter = isOuter[lnbd];
        const par = outer ? (bOuter ? parent[lnbd] : lnbd) : (bOuter ? lnbd : parent[lnbd]);
        isOuter[nbd] = outer; parent[nbd] = par;
        const pts = traceBorder(f, W, i, j, i2, j2, nbd);
        const want = mode === 'list' || (outer && par === 1);
        if (want) out.push(simplifyChain(pts));
        if (f[p] !== 1) lnbd = Math.abs(f[p]);
      }
    }
    return out;
  }

  function dirOf(di, dj) { for (let k = 0; k < 8; k++) if (NX[k] === dj && NY[k] === di) return k; return -1; }

  function traceBorder(f, W, i, j, i2, j2, nbd) {
    const pts = [];
    // 3.1 clockwise from (i2,j2) around (i,j) to first non-zero
    let d = dirOf(i2 - i, j2 - j), found = -1;
    for (let k = 0; k < 8; k++) {
      const dd = (d - k + 8) % 8;
      if (f[(i + NY[dd]) * W + j + NX[dd]] !== 0) { found = dd; break; }
    }
    if (found < 0) { f[i * W + j] = -nbd; pts.push(j - 1, i - 1); return pts; }
    let i1 = i + NY[found], j1 = j + NX[found];
    let pi = i1, pj = j1, ci = i, cj = j;
    for (let guard = 0; guard < 4 * f.length; guard++) {
      pts.push(cj - 1, ci - 1);
      // 3.3 counter-clockwise from the element after (pi,pj) around (ci,cj)
      const start = dirOf(pi - ci, pj - cj);
      let eastZero = false, nd = -1;
      for (let k = 1; k <= 8; k++) {
        const dd = (start + k) % 8;
        const q = (ci + NY[dd]) * W + cj + NX[dd];
        if (f[q] !== 0) { nd = dd; break; }
        if (dd === 0) eastZero = true;
      }
      const c = ci * W + cj;
      if (eastZero) f[c] = -nbd; else if (f[c] === 1) f[c] = nbd;
      const ni = ci + NY[nd], nj = cj + NX[nd];
      if (ni === i && nj === j && ci === i1 && cj === j1) break;
      pi = ci; pj = cj; ci = ni; cj = nj;
    }
    return pts;
  }

  /** CHAIN_APPROX_SIMPLE: keep only the points where the chain direction changes. */
  function simplifyChain(p) {
    const n = p.length / 2;
    if (n <= 2) return p;
    const out = [];
    for (let k = 0; k < n; k++) {
      const a = (k - 1 + n) % n, b = (k + 1) % n;
      const d1x = p[2 * k] - p[2 * a], d1y = p[2 * k + 1] - p[2 * a + 1];
      const d2x = p[2 * b] - p[2 * k], d2y = p[2 * b + 1] - p[2 * k + 1];
      if (d1x !== d2x || d1y !== d2y) out.push(p[2 * k], p[2 * k + 1]);
    }
    return out.length ? out : [p[0], p[1]];
  }

  // ---------- polygon geometry ----------
  function contourArea(p) {
    let s = 0; const n = p.length / 2;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; s += p[2 * i] * p[2 * j + 1] - p[2 * j] * p[2 * i + 1]; }
    return Math.abs(s) / 2;
  }
  function arcLength(p) {
    let s = 0; const n = p.length / 2;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; s += Math.hypot(p[2 * j] - p[2 * i], p[2 * j + 1] - p[2 * i + 1]); }
    return s;
  }

  /** Douglas–Peucker on a closed curve (approxPolyDP closed=true). */
  function approxPolyDP(p, eps) {
    const n = p.length / 2;
    if (n <= 3) return p.slice();
    // OpenCV: start at point 0, then hop to the farthest point a few times.
    let a = 0;
    for (let it = 0; it < 3; it++) {
      let best = -1, bd = -1;
      for (let k = 0; k < n; k++) { const d = (p[2 * k] - p[2 * a]) ** 2 + (p[2 * k + 1] - p[2 * a + 1]) ** 2; if (d > bd) { bd = d; best = k; } }
      if (it < 2) a = best; else { var b = best; }
    }
    if (b === a) return [p[2 * a], p[2 * a + 1]];
    const keep = new Uint8Array(n); keep[a] = 1; keep[b] = 1;
    const eps2 = eps * eps;
    const stack = [[a, b], [b, a]];
    while (stack.length) {
      const [s, e] = stack.pop();
      const ax = p[2 * s], ay = p[2 * s + 1], bx = p[2 * e], by = p[2 * e + 1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      let md = -1, mk = -1;
      for (let k = (s + 1) % n; k !== e; k = (k + 1) % n) {
        const px = p[2 * k] - ax, py = p[2 * k + 1] - ay;
        const d = L2 > 0 ? ((px * dy - py * dx) ** 2) / L2 : px * px + py * py;
        if (d > md) { md = d; mk = k; }
      }
      if (mk >= 0 && md > eps2) { keep[mk] = 1; stack.push([s, mk], [mk, e]); }
    }
    const out = [];
    for (let k = 0; k < n; k++) if (keep[k]) out.push(p[2 * k], p[2 * k + 1]);
    return out;
  }

  function isContourConvex(p) {
    const n = p.length / 2; let sign = 0;
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n, b = (i + 1) % n;
      const cr = (p[2 * i] - p[2 * a]) * (p[2 * b + 1] - p[2 * i + 1]) - (p[2 * i + 1] - p[2 * a + 1]) * (p[2 * b] - p[2 * i]);
      const s = cr > 0 ? 1 : cr < 0 ? -1 : 0;
      if (s) { if (!sign) sign = s; else if (sign !== s) return false; }
    }
    return true;
  }

  /** Convex hull (monotone chain), returned as a flat point list. */
  function convexHull(p) {
    const n = p.length / 2; const idx = [];
    for (let i = 0; i < n; i++) idx.push(i);
    idx.sort((u, v) => p[2 * u] - p[2 * v] || p[2 * u + 1] - p[2 * v + 1]);
    const cross = (o, a, b) => (p[2 * a] - p[2 * o]) * (p[2 * b + 1] - p[2 * o + 1]) - (p[2 * a + 1] - p[2 * o + 1]) * (p[2 * b] - p[2 * o]);
    const lower = [], upper = [];
    for (const i of idx) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop(); lower.push(i); }
    for (let k = idx.length - 1; k >= 0; k--) { const i = idx[k]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop(); upper.push(i); }
    lower.pop(); upper.pop();
    const hull = lower.concat(upper); const out = [];
    for (const i of hull) out.push(p[2 * i], p[2 * i + 1]);
    return out;
  }

  /** minAreaRect via rotating calipers; returns {pts:[4 corners flat], w, h}. */
  function minAreaRect(p) {
    const hull = convexHull(p); const n = hull.length / 2;
    if (n === 0) return null;
    if (n === 1) return { pts: [hull[0], hull[1], hull[0], hull[1], hull[0], hull[1], hull[0], hull[1]], w: 0, h: 0 };
    let best = null;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      let ux = hull[2 * j] - hull[2 * i], uy = hull[2 * j + 1] - hull[2 * i + 1];
      const L = Math.hypot(ux, uy); if (L < 1e-9) continue; ux /= L; uy /= L;
      let mnu = Infinity, mxu = -Infinity, mnv = Infinity, mxv = -Infinity;
      for (let k = 0; k < n; k++) {
        const x = hull[2 * k], y = hull[2 * k + 1];
        const u = x * ux + y * uy, v = -x * uy + y * ux;
        if (u < mnu) mnu = u; if (u > mxu) mxu = u; if (v < mnv) mnv = v; if (v > mxv) mxv = v;
      }
      const area = (mxu - mnu) * (mxv - mnv);
      if (!best || area < best.area) best = { area, ux, uy, mnu, mxu, mnv, mxv };
    }
    if (!best) return null;
    const { ux, uy, mnu, mxu, mnv, mxv } = best;
    const P = (u, v) => [u * ux - v * uy, u * uy + v * ux];
    const c = [P(mnu, mnv), P(mxu, mnv), P(mxu, mxv), P(mnu, mxv)];
    return { pts: [c[0][0], c[0][1], c[1][0], c[1][1], c[2][0], c[2][1], c[3][0], c[3][1]], w: mxu - mnu, h: mxv - mnv };
  }

  /** fitLine(DIST_HUBER, C = 1.345) by iteratively re-weighted total least squares. Returns [vx, vy, x0, y0]. */
  function fitLineHuber(xs, ys, m) {
    const wts = new Float64Array(m).fill(1);
    let line = null;
    for (let it = 0; it < 30; it++) {
      let sw = 0, sx = 0, sy = 0;
      for (let k = 0; k < m; k++) { sw += wts[k]; sx += wts[k] * xs[k]; sy += wts[k] * ys[k]; }
      if (sw <= 0) break;
      const mx = sx / sw, my = sy / sw;
      let cxx = 0, cxy = 0, cyy = 0;
      for (let k = 0; k < m; k++) { const dx = xs[k] - mx, dy = ys[k] - my; cxx += wts[k] * dx * dx; cxy += wts[k] * dx * dy; cyy += wts[k] * dy * dy; }
      const t = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const nl = [Math.cos(t), Math.sin(t), mx, my];
      if (line) {
        const dAng = Math.abs(nl[0] * line[1] - nl[1] * line[0]);
        const dPos = Math.abs((nl[2] - line[2]) * line[1] - (nl[3] - line[3]) * line[0]);
        line = nl;
        if (dAng < 0.01 && dPos < 0.01) break;
      } else line = nl;
      for (let k = 0; k < m; k++) {
        const d = Math.abs((xs[k] - line[2]) * line[1] - (ys[k] - line[3]) * line[0]);
        wts[k] = d < 1.345 ? 1 : 1.345 / d;
      }
    }
    return line;
  }

  // ---------- polygon fill / masked statistics ----------
  /** Calls fn(rowStart, x0, x1) for each scanline span inside polygon p (flat points). */
  function scanPoly(p, w, h, fn) {
    const n = p.length / 2;
    let y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) { y0 = Math.min(y0, p[2 * i + 1]); y1 = Math.max(y1, p[2 * i + 1]); }
    y0 = Math.max(0, Math.ceil(y0 - 0.5)); y1 = Math.min(h - 1, Math.floor(y1 + 0.5));
    const xs = [];
    for (let y = y0; y <= y1; y++) {
      xs.length = 0; const yc = y;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ax = p[2 * i], ay = p[2 * i + 1], bx = p[2 * j], by = p[2 * j + 1];
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) xs.push(ax + ((yc - ay) * (bx - ax)) / (by - ay));
      }
      if (xs.length < 2) {
        // horizontal edge rows (OpenCV includes the boundary): take min/max of vertices on this row
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < n; i++) if (Math.abs(p[2 * i + 1] - yc) <= 0.5) { mn = Math.min(mn, p[2 * i]); mx = Math.max(mx, p[2 * i]); }
        if (mn <= mx) { const a = Math.max(0, Math.round(mn)), b = Math.min(w - 1, Math.round(mx)); if (a <= b) fn(y * w, a, b); }
        continue;
      }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a = Math.max(0, Math.round(xs[k])), b = Math.min(w - 1, Math.round(xs[k + 1]));
        if (a <= b) fn(y * w, a, b);
      }
    }
  }

  function fillPoly(mask, w, h, p, val) { scanPoly(p, w, h, (r, a, b) => mask.fill(val, r + a, r + b + 1)); }

  /** Mean of each plane over polygon p; returns {n, means:[...]} */
  function polyMean(planes, w, h, p) {
    const sums = planes.map(() => 0); let n = 0;
    scanPoly(p, w, h, (r, a, b) => {
      for (let k = 0; k < planes.length; k++) { const pl = planes[k]; let s = 0; for (let x = r + a; x <= r + b; x++) s += pl[x]; sums[k] += s; }
      n += b - a + 1;
    });
    return { n, means: sums.map((s) => (n ? s / n : 0)) };
  }

  function countNonZero(m) { let c = 0; for (let i = 0; i < m.length; i++) if (m[i]) c++; return c; }

  /** Area of intersection of two convex polygons (Sutherland–Hodgman). */
  function intersectConvexArea(a, b) {
    const orient = (p) => { let s = 0; const n = p.length / 2; for (let i = 0; i < n; i++) { const j = (i + 1) % n; s += p[2 * i] * p[2 * j + 1] - p[2 * j] * p[2 * i + 1]; } return s; };
    let clip = b.slice();
    if (orient(clip) < 0) { const r = []; for (let i = clip.length / 2 - 1; i >= 0; i--) r.push(clip[2 * i], clip[2 * i + 1]); clip = r; }
    let poly = a.slice();
    const m = clip.length / 2;
    for (let e = 0; e < m && poly.length; e++) {
      const ax = clip[2 * e], ay = clip[2 * e + 1], bx = clip[2 * ((e + 1) % m)], by = clip[2 * ((e + 1) % m) + 1];
      const inside = (x, y) => (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= 0;
      const out = []; const n = poly.length / 2;
      for (let i = 0; i < n; i++) {
        const px = poly[2 * i], py = poly[2 * i + 1], qx = poly[2 * ((i + 1) % n)], qy = poly[2 * ((i + 1) % n) + 1];
        const pin = inside(px, py), qin = inside(qx, qy);
        if (pin) out.push(px, py);
        if (pin !== qin) {
          const d1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax), d2 = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax);
          const t = d1 / (d1 - d2); out.push(px + t * (qx - px), py + t * (qy - py));
        }
      }
      poly = out;
    }
    return poly.length >= 6 ? contourArea(poly) : 0;
  }

  // ---------- probabilistic Hough (HoughLinesP) ----------
  /** Returns [[x1,y1,x2,y2], ...]. rho = 1 px; deterministic pseudo-random order. */
  function houghLinesP(edges, w, h, theta, threshold, minLen, maxGap) {
    const numAngle = Math.round(Math.PI / theta), numRho = Math.round(((w + h) * 2 + 1));
    const tabSin = new Float32Array(numAngle), tabCos = new Float32Array(numAngle);
    for (let k = 0; k < numAngle; k++) { tabSin[k] = Math.sin(k * theta); tabCos[k] = Math.cos(k * theta); }
    const acc = new Int32Array(numAngle * numRho);
    const mask = new Uint8Array(w * h);
    const pts = [];
    for (let i = 0; i < w * h; i++) if (edges[i]) { mask[i] = 1; pts.push(i); }
    let seed = 0x12345678 >>> 0;
    const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed; };
    for (let k = pts.length - 1; k > 0; k--) { const r = rnd() % (k + 1); const t = pts[k]; pts[k] = pts[r]; pts[r] = t; }
    const half = (numRho - 1) / 2;
    const cosI = new Int32Array(numAngle), sinI = new Int32Array(numAngle);
    for (let k = 0; k < numAngle; k++) { cosI[k] = Math.round(tabCos[k] * 4096); sinI[k] = Math.round(tabSin[k] * 4096); }
    const halfI = Math.round((half + 0.5) * 4096);
    const lines = [];
    const shift = 16;
    for (const idx of pts) {
      const j = idx % w, i = (idx - j) / w;
      if (!mask[idx]) continue;
      let maxVal = threshold - 1, maxN = 0;
      // fixed-point rho: (j*cos + i*sin + half) rounded, without Math.round per angle
      for (let n = 0, base = 0; n < numAngle; n++, base += numRho) {
        const r = (j * cosI[n] + i * sinI[n] + halfI) >> 12;
        const v = ++acc[base + r];
        if (v > maxVal) { maxVal = v; maxN = n; }
      }
      if (maxVal < threshold) continue;
      const a = -tabSin[maxN], b = tabCos[maxN];
      let x0 = j, y0 = i, dx0, dy0, xflag;
      if (Math.abs(a) > Math.abs(b)) { xflag = 1; dx0 = a > 0 ? 1 : -1; dy0 = Math.round(b * (1 << shift) / Math.abs(a)); y0 = (y0 << shift) + (1 << (shift - 1)); }
      else { xflag = 0; dy0 = b > 0 ? 1 : -1; dx0 = Math.round(a * (1 << shift) / Math.abs(b)); x0 = (x0 << shift) + (1 << (shift - 1)); }
      const lineEnd = [[0, 0], [0, 0]];
      for (let k = 0; k < 2; k++) {
        let gap = 0, x = x0, y = y0, dx = dx0, dy = dy0;
        if (k > 0) { dx = -dx; dy = -dy; }
        for (;; x += dx, y += dy) {
          let i1, j1;
          if (xflag) { j1 = x; i1 = y >> shift; } else { j1 = x >> shift; i1 = y; }
          if (j1 < 0 || j1 >= w || i1 < 0 || i1 >= h) break;
          if (mask[i1 * w + j1]) { gap = 0; lineEnd[k][1] = i1; lineEnd[k][0] = j1; }
          else if (++gap > maxGap) break;
        }
      }
      const good = Math.abs(lineEnd[1][0] - lineEnd[0][0]) >= minLen || Math.abs(lineEnd[1][1] - lineEnd[0][1]) >= minLen;
      for (let k = 0; k < 2; k++) {
        let x = x0, y = y0, dx = dx0, dy = dy0;
        if (k > 0) { dx = -dx; dy = -dy; }
        for (;; x += dx, y += dy) {
          let i1, j1;
          if (xflag) { j1 = x; i1 = y >> shift; } else { j1 = x >> shift; i1 = y; }
          if (j1 < 0 || j1 >= w || i1 < 0 || i1 >= h) break;
          const q = i1 * w + j1;
          if (mask[q]) {
            if (good) {
              for (let n = 0, base = 0; n < numAngle; n++, base += numRho) acc[base + ((j1 * cosI[n] + i1 * sinI[n] + halfI) >> 12)]--;
            }
            mask[q] = 0;
          }
          if (i1 === lineEnd[k][1] && j1 === lineEnd[k][0]) break;
        }
      }
      if (good) lines.push([lineEnd[0][0], lineEnd[0][1], lineEnd[1][0], lineEnd[1][1]]);
    }
    return lines;
  }

  // ---------- cornerSubPix ----------
  function cornerSubPix(gray, w, h, corners, win, maxIter, eps) {
    const ww = 2 * win + 1, mask = new Float64Array(ww * ww);
    for (let i = 0; i < ww; i++) for (let j = 0; j < ww; j++) {
      const y = (i - win) / win, x = (j - win) / win; mask[i * ww + j] = Math.exp(-x * x) * Math.exp(-y * y);
    }
    const sample = (x, y) => {
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      const g = (xx, yy) => gray[clampI(yy, h) * w + clampI(xx, w)];
      return (g(x0, y0) * (1 - fx) + g(x0 + 1, y0) * fx) * (1 - fy) + (g(x0, y0 + 1) * (1 - fx) + g(x0 + 1, y0 + 1) * fx) * fy;
    };
    const out = corners.slice();
    const pw = ww + 2, patch = new Float64Array(pw * pw);
    for (let c = 0; c < corners.length / 2; c++) {
      let cx = corners[2 * c], cy = corners[2 * c + 1];
      for (let it = 0; it < maxIter; it++) {
        for (let i = 0; i < pw; i++) for (let j = 0; j < pw; j++) patch[i * pw + j] = sample(cx - win - 1 + j, cy - win - 1 + i);
        let a = 0, b = 0, cc = 0, bb1 = 0, bb2 = 0;
        for (let i = 0; i < ww; i++) {
          const py = i - win;
          for (let j = 0; j < ww; j++) {
            const px = j - win, m = mask[i * ww + j];
            const tg = (i + 1) * pw + (j + 1);
            const tgx = patch[tg + 1] - patch[tg - 1], tgy = patch[tg + pw] - patch[tg - pw];
            const gxx = tgx * tgx * m, gxy = tgx * tgy * m, gyy = tgy * tgy * m;
            a += gxx; b += gxy; cc += gyy; bb1 += gxx * px + gxy * py; bb2 += gxy * px + gyy * py;
          }
        }
        const det = a * cc - b * b;
        if (Math.abs(det) < 1e-9) break;
        const sx = (cc * bb1 - b * bb2) / det, sy = (a * bb2 - b * bb1) / det;
        const nx = cx + sx, ny = cy + sy;
        const moved = sx * sx + sy * sy;
        cx = nx; cy = ny;
        if (cx < 0 || cx >= w || cy < 0 || cy >= h) break;
        if (moved <= eps * eps) break;
      }
      // OpenCV: drop the result if it wandered beyond the window
      if (Math.abs(cx - corners[2 * c]) > win || Math.abs(cy - corners[2 * c + 1]) > win) { cx = corners[2 * c]; cy = corners[2 * c + 1]; }
      out[2 * c] = cx; out[2 * c + 1] = cy;
    }
    return out;
  }

  root.CV = {
    rgbaToGray, rgbaToSV, resizeAreaRGBA, gaussianBlur, boxBlur, sepFilter, gaussKernel,
    dilate, erode, morphOpen, morphClose, canny, clahe, adaptiveThresholdGauss,
    findContours, contourArea, arcLength, approxPolyDP, isContourConvex, convexHull, minAreaRect,
    fitLineHuber, fillPoly, scanPoly, polyMean, countNonZero, intersectConvexArea, houghLinesP, cornerSubPix,
  };
})(typeof self !== 'undefined' ? self : globalThis);
