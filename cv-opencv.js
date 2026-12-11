// cv-opencv.js — routes the detector's image operations to real OpenCV.js
// (the same OpenCV calls OpenScan's ScanPipeline.kt makes). Call
// CVOpenCV.install(cv) once OpenCV.js has initialised: every CV.* function the
// detector uses is replaced by an OpenCV-backed one with the same signature.
// A function OpenCV.js lacks (or that throws) keeps the cvlite version.
(function (root) {
  'use strict';

  function install(cv) {
    const lite = Object.assign({}, root.CV);
    const T = {};
    const U8 = (m) => new Uint8Array(m.data); // copy out of the wasm heap

    const fromU8 = (a, w, h) => { const m = new cv.Mat(h, w, cv.CV_8UC1); m.data.set(a); return m; };
    const fromF32 = (a, w, h) => { const m = new cv.Mat(h, w, cv.CV_32FC1); m.data32F.set(a); return m; };
    const ptsMat = (p) => cv.matFromArray(p.length / 2, 1, cv.CV_32FC2, Array.from(p));
    const ptsMatI = (p) => cv.matFromArray(p.length / 2, 1, cv.CV_32SC2, Array.from(p, Math.round));
    const flat = (m) => Array.from(m.type() === cv.CV_32SC2 ? m.data32S : m.data32F);
    const rect = (k) => cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k));
    const rect2 = (kw, kh) => cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kw, kh));

    /** Runs fn with a list for Mats to free; falls back to cvlite on any error. */
    const wrap = (name, fn) => (...args) => {
      const trash = [];
      try { return fn(trash, ...args); }
      catch (e) { T[name] = (T[name] || 0) + 1; return lite[name](...args); }
      finally { for (const m of trash) { try { m.delete(); } catch (e2) { /* already freed */ } } }
    };

    const impl = {
      rgbaToGray: (t, rgba, w, h) => {
        const src = cv.matFromImageData({ data: rgba, width: w, height: h }); t.push(src);
        const g = new cv.Mat(); t.push(g);
        cv.cvtColor(src, g, cv.COLOR_RGBA2GRAY);
        return U8(g);
      },
      rgbaToSV: (t, rgba, w, h) => {
        const src = cv.matFromImageData({ data: rgba, width: w, height: h }); t.push(src);
        const rgb = new cv.Mat(); t.push(rgb);
        cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
        const hsv = new cv.Mat(); t.push(hsv);
        cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
        const ch = new cv.MatVector(); t.push(ch);
        cv.split(hsv, ch);
        const s = ch.get(1), v = ch.get(2); t.push(s, v);
        return { s: U8(s), v: U8(v) };
      },
      resizeAreaRGBA: (t, rgba, w, h, nw, nh) => {
        const src = cv.matFromImageData({ data: rgba, width: w, height: h }); t.push(src);
        const dst = new cv.Mat(); t.push(dst);
        cv.resize(src, dst, new cv.Size(nw, nh), 0, 0, cv.INTER_AREA);
        return new Uint8ClampedArray(dst.data);
      },
      gaussianBlur: (t, src, w, h, k, sigma) => {
        const isF = src instanceof Float32Array;
        const m = isF ? fromF32(src, w, h) : fromU8(src, w, h); t.push(m);
        const d = new cv.Mat(); t.push(d);
        cv.GaussianBlur(m, d, new cv.Size(k, k), sigma || 0, sigma || 0, cv.BORDER_DEFAULT);
        return isF ? new Float32Array(d.data32F) : U8(d);
      },
      boxBlur: (t, src, w, h, k) => {
        const m = fromU8(src, w, h); t.push(m);
        const d = new cv.Mat(); t.push(d);
        cv.blur(m, d, new cv.Size(k, k), new cv.Point(-1, -1), cv.BORDER_DEFAULT);
        return U8(d);
      },
      dilate: (t, src, w, h, k, k2) => {
        const m = fromU8(src, w, h), d = new cv.Mat(), ker = rect2(k, k2 || k); t.push(m, d, ker);
        cv.dilate(m, d, ker);
        return U8(d);
      },
      erode: (t, src, w, h, k, k2) => {
        const m = fromU8(src, w, h), d = new cv.Mat(), ker = rect2(k, k2 || k); t.push(m, d, ker);
        cv.erode(m, d, ker);
        return U8(d);
      },
      morphOpen: (t, src, w, h, k) => {
        const m = fromU8(src, w, h), d = new cv.Mat(), ker = rect(k); t.push(m, d, ker);
        cv.morphologyEx(m, d, cv.MORPH_OPEN, ker);
        return U8(d);
      },
      morphClose: (t, src, w, h, k) => {
        const m = fromU8(src, w, h), d = new cv.Mat(), ker = rect(k); t.push(m, d, ker);
        cv.morphologyEx(m, d, cv.MORPH_CLOSE, ker);
        return U8(d);
      },
      canny: (t, gray, w, h, lo, hi) => {
        const m = fromU8(gray, w, h), d = new cv.Mat(); t.push(m, d);
        cv.Canny(m, d, lo, hi);
        return U8(d);
      },
      clahe: (t, gray, w, h, clip, tiles) => {
        const m = fromU8(gray, w, h), d = new cv.Mat(); t.push(m, d);
        const c = new cv.CLAHE(clip, new cv.Size(tiles, tiles)); t.push(c);
        c.apply(m, d);
        return U8(d);
      },
      adaptiveThresholdGauss: (t, gray, w, h, block, C) => {
        const m = fromU8(gray, w, h), d = new cv.Mat(); t.push(m, d);
        cv.adaptiveThreshold(m, d, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, C);
        return U8(d);
      },
      findContours: (t, bin, w, h, mode) => {
        const m = fromU8(bin, w, h), cs = new cv.MatVector(), hier = new cv.Mat(); t.push(m, cs, hier);
        cv.findContours(m, cs, hier, mode === 'list' ? cv.RETR_LIST : cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        const out = [];
        for (let i = 0; i < cs.size(); i++) { const c = cs.get(i); out.push(Array.from(c.data32S)); c.delete(); }
        return out;
      },
      contourArea: (t, p) => { const m = ptsMat(p); t.push(m); return Math.abs(cv.contourArea(m, false)); },
      arcLength: (t, p) => { const m = ptsMat(p); t.push(m); return cv.arcLength(m, true); },
      approxPolyDP: (t, p, eps) => {
        const m = ptsMat(p), d = new cv.Mat(); t.push(m, d);
        cv.approxPolyDP(m, d, eps, true);
        return flat(d);
      },
      isContourConvex: (t, p) => { const m = ptsMat(p); t.push(m); return cv.isContourConvex(m); },
      convexHull: (t, p) => {
        const m = ptsMat(p), d = new cv.Mat(); t.push(m, d);
        cv.convexHull(m, d, false, true);
        return flat(d);
      },
      minAreaRect: (t, p) => {
        const m = ptsMat(p); t.push(m);
        const r = cv.minAreaRect(m);
        if (!(r.size.width >= 0) || !(r.size.height >= 0)) return null;
        const pts = cv.RotatedRect.points(r);
        return { pts: [pts[0].x, pts[0].y, pts[1].x, pts[1].y, pts[2].x, pts[2].y, pts[3].x, pts[3].y], w: r.size.width, h: r.size.height };
      },
      fitLineHuber: (t, xs, ys, n) => {
        const a = new Array(2 * n);
        for (let i = 0; i < n; i++) { a[2 * i] = xs[i]; a[2 * i + 1] = ys[i]; }
        const m = cv.matFromArray(n, 1, cv.CV_32FC2, a), line = new cv.Mat(); t.push(m, line);
        cv.fitLine(m, line, cv.DIST_HUBER, 0, 0.01, 0.01);
        return Array.from(line.data32F).slice(0, 4);
      },
      fillPoly: (t, mask, w, h, p, val) => {
        const m = fromU8(mask, w, h), pts = ptsMatI(p), vec = new cv.MatVector(); t.push(m, pts, vec);
        vec.push_back(pts);
        cv.fillPoly(m, vec, new cv.Scalar(val));
        mask.set(m.data);
      },
      polyMean: (t, planes, w, h, p) => {
        const mask = cv.Mat.zeros(h, w, cv.CV_8UC1), pts = ptsMatI(p), vec = new cv.MatVector(); t.push(mask, pts, vec);
        vec.push_back(pts);
        cv.fillPoly(mask, vec, new cv.Scalar(255));
        const n = cv.countNonZero(mask);
        if (!n) return { n: 0, means: planes.map(() => 0) };
        const means = planes.map((pl) => { const m = fromU8(pl, w, h); t.push(m); return cv.mean(m, mask)[0]; });
        return { n, means };
      },
      countNonZero: (t, m) => { let c = 0; for (let i = 0; i < m.length; i++) if (m[i]) c++; return c; },
      houghLinesP: (t, edges, w, h, theta, threshold, minLen, maxGap) => {
        const m = fromU8(edges, w, h), lines = new cv.Mat(); t.push(m, lines);
        cv.HoughLinesP(m, lines, 1, theta, threshold, minLen, maxGap);
        const out = [];
        for (let i = 0; i < lines.rows; i++) { const o = i * 4; out.push([lines.data32S[o], lines.data32S[o + 1], lines.data32S[o + 2], lines.data32S[o + 3]]); }
        return out;
      },
      cornerSubPix: (t, gray, w, h, corners, win, maxIter, eps) => {
        const m = fromU8(gray, w, h), c = ptsMat(corners); t.push(m, c);
        cv.cornerSubPix(m, c, new cv.Size(win, win), new cv.Size(-1, -1),
          new cv.TermCriteria(cv.TermCriteria_EPS + cv.TermCriteria_MAX_ITER, maxIter, eps));
        return Array.from(c.data32F);
      },
    };

    for (const [name, fn] of Object.entries(impl)) root.CV[name] = wrap(name, fn);
    root.CV.backend = 'opencv';
    root.CV.fallbacks = T; // per-function count of calls that fell back to cvlite
    return root.CV;
  }

  root.CVOpenCV = { install };
})(typeof self !== 'undefined' ? self : globalThis);
