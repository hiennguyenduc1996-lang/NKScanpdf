// detector.js — JavaScript port of OpenScan's document pipeline
// (github.com/alexeygrigorev/openscan, Apache-2.0, © 2026 Alexey Grigorev):
//   ScanPipeline.QuadDetector  -> detectQuad()
//   CaptureRefine              -> refine()
//   QuadPlausibility           -> plausibility()
//   Perspective.warpToRect     -> warp()
//   FilterPixels               -> applyFilter()
// Constants and decision rules follow the Kotlin source 1:1; OpenCV calls are
// replaced by cvlite.js. Quads are flat [TLx,TLy, TRx,TRy, BRx,BRy, BLx,BLy].
(function (root) {
  'use strict';
  const CV = root.CV;

  // ---------------- tuning constants (ScanPipeline.kt) ----------------
  const WORK = 1000;
  const CANNY_SETS = [[40, 120], [20, 80], [70, 180]];
  const CLAHE_SET = [30, 90];
  const MIN_AREA_FRAC = 0.012;
  const SUPPORT_TAU = 0.30;
  const PAPER_STRONG = 0.05, PAPER_WEAK = 0.40, PAPERLESS_FLOOR = 0.12, PAPERLESS_SCENE = 0.08;
  const FRAME_AF_DAMP = 0.85, BIG_AF = 0.88, BIG_AF_DAMP = 0.25, PAP_FILL_FLOOR = 0.85;
  const SLIVER_AF = 0.10, RESCUE_AF = 0.10, FRAME_PAP_MAX = 0.85;
  const COMPACT_TEXTURE_AF_MIN = 0.12, COMPACT_TEXTURE_AF_MAX = 0.65, COMPACT_TEXTURE_FILL = 0.50, COMPACT_TEXTURE_PAP = 0.75;
  const COMPACT_BOX_MAX_GROWTH = 1.35;
  const TEXTURE_WIN = 17, TEXTURE_STD_THRESH = 3.0, TEXTURE_MIN_FRAC = 0.02, TEXTURE_MAX_COMPS = 3, TEXTURE_MIN_FILL = 0.5;
  const EXTEND_SUP_GATE = 0.45, AMAX_BLOCK = 25, AMAX_C = 15, AMAX_MAX_COMPS = 2, EXTEND_AREA_RATIO = 1.8;

  // ---------------- small geometry helpers ----------------
  function polyArea(q) {
    let s = 0;
    for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; s += q[2 * i] * q[2 * j + 1] - q[2 * j] * q[2 * i + 1]; }
    return Math.abs(s) / 2;
  }
  /** Rotate so the quad starts at TL (min x+y), cyclic order by angle around the centroid. */
  function orderCorners(pts) { // pts: flat list of 4 points
    const P = [];
    for (let i = 0; i < 4; i++) P.push([pts[2 * i], pts[2 * i + 1]]);
    const cx = (P[0][0] + P[1][0] + P[2][0] + P[3][0]) / 4, cy = (P[0][1] + P[1][1] + P[2][1] + P[3][1]) / 4;
    P.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let s = 0;
    for (let i = 1; i < 4; i++) if (P[i][0] + P[i][1] < P[s][0] + P[s][1]) s = i;
    const out = [];
    for (let k = 0; k < 4; k++) out.push(P[(s + k) % 4][0], P[(s + k) % 4][1]);
    return out;
  }
  function lineIsect(l1, l2) { // [vx, vy, x0, y0]
    const den = l1[0] * l2[1] - l1[1] * l2[0];
    if (Math.abs(den) < 1e-6) return null;
    const t = ((l2[2] - l1[2]) * l2[1] - (l2[3] - l1[3]) * l2[0]) / den;
    return [l1[2] + t * l1[0], l1[3] + t * l1[1]];
  }
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const clampQuad = (q, w, h) => q.map((v, i) => (i % 2 === 0 ? clamp(v, 0, w - 1) : clamp(v, 0, h - 1)));
  const qkey = (q) => q.map((v) => v.toFixed(1)).join(',');
  const sameQuad = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  function rectQuad(rect) { return rect && rect.w >= 1 && rect.h >= 1 ? orderCorners(rect.pts) : null; }

  /** First convex 4-vertex approximation across coarseness, else null. */
  function quadFromContour(c) {
    const peri = CV.arcLength(c);
    if (peri <= 0) return null;
    for (const eps of [1, 2, 3, 5, 8, 12]) {
      const a = CV.approxPolyDP(c, eps * 0.01 * peri);
      if (a.length === 8 && CV.isContourConvex(a)) {
        const q = orderCorners(a);
        if (polyArea(q) > 0) return q;
      }
    }
    return null;
  }
  /** Hull -> 4-corner approx with up to 6-vertex stop, else minAreaRect of the hull. */
  function hullQuad(c, epsList) {
    const hull = CV.convexHull(c);
    if (hull.length < 2) return null;
    const peri = CV.arcLength(hull);
    let approx = hull;
    for (const eps of epsList || [1, 2, 3, 5, 8]) {
      approx = CV.approxPolyDP(hull, eps * 0.01 * peri);
      if (approx.length / 2 <= 6) break;
    }
    if (approx.length === 8) { const q = orderCorners(approx); if (polyArea(q) > 0) return q; }
    return rectQuad(CV.minAreaRect(hull));
  }

  // ---------------- the detector ----------------
  /**
   * detectQuad(rgba, width, height) -> quad in source pixels, or null.
   * Mirrors QuadDetector.detect().
   */
  function detectQuad(rgba, W0, H0, opts) {
    // opts.live: viewfinder frames skip the Hough-line rescues (open-book spreads,
    // paper stacks); the full pass runs again on the captured still.
    const live = !!(opts && opts.live);
    const scale = WORK / Math.max(W0, H0);
    const sw = Math.max(1, halfEven(W0 * scale)), sh = Math.max(1, halfEven(H0 * scale));
    const small = CV.resizeAreaRGBA(rgba, W0, H0, sw, sh);
    const grayRaw = CV.rgbaToGray(small, sw, sh);
    const gray = CV.gaussianBlur(grayRaw, sw, sh, 5);
    const { s: S, v: V } = CV.rgbaToSV(small, sw, sh);
    const ctx = makeCtx(sw, sh, S, V);
    const frameArea = sw * sh;
    const frameQ = [0, 0, sw - 1, 0, sw - 1, sh - 1, 0, sh - 1];
    const scenePap = ctx.pap(frameQ);

    const grayC = CV.clahe(gray, sw, sh, 3.0, 8);
    const passes = CANNY_SETS.map(([lo, hi]) => [lo, hi, gray]).concat([[CLAHE_SET[0], CLAHE_SET[1], grayC]]);
    const rawEdges = [], dilEdges = [];
    const cands = [];
    const add = (q, fill, sup, edgesIdx, lastResort, texture, src) =>
      addCand(cands, q, fill, sup, edgesIdx, frameQ, frameArea, scenePap, ctx, lastResort, !!texture, src);

    passes.forEach(([lo, hi, src], idx) => {
      let edges = CV.canny(src, sw, sh, lo, hi);
      edges = CV.dilate(edges, sw, sh, 3);
      rawEdges[idx] = edges;
      const dil = CV.dilate(edges, sw, sh, 7);
      dilEdges[idx] = dil;
      const contours = CV.findContours(edges, sw, sh, 'external');
      for (const [q, ca] of gatherCandidates(contours, frameArea)) {
        const qa = polyArea(q);
        if (qa <= 0) continue;
        const sup = edgeSupport(q, dil, sw, sh);
        if (sup < 0.30) continue;
        add(q, Math.min(1, ca / qa), sup, idx, false, false, 'pass' + idx);
      }
    });

    const pm = paperMaskQuad(S, V, sw, sh, 90, 120);
    if (pm) add(pm, 1, edgeSupport(pm, dilEdges[0], sw, sh), 0, false, false, 'papermask');

    const loIdx = 1; // CANNY_SETS index with the lowest low threshold (20)
    const qn0 = paperMaskQuad(S, V, sw, sh, 55, 155);
    if (qn0) {
      const qn = snapMaskQuad(qn0, dilEdges[loIdx], sw, sh);
      const sn = edgeSupport(qn, dilEdges[0], sw, sh);
      if (sn >= 0.30) add(qn, 1, sn, 0, false, false, 'nmask');
    }

    {
      let am = CV.adaptiveThresholdGauss(gray, sw, sh, AMAX_BLOCK, AMAX_C);
      am = CV.morphOpen(am, sw, sh, 5);
      const amc = CV.findContours(am, sw, sh, 'external')
        .map((c) => [c, CV.contourArea(c)]).sort((a, b) => b[1] - a[1]).slice(0, AMAX_MAX_COMPS);
      amc.forEach(([c, area], ai) => {
        if (area < 0.04 * frameArea) return;
        const q = hullQuad(c);
        if (q) add(q, 1, edgeSupport(q, dilEdges[0], sw, sh), 0, false, false, 'amax' + ai);
      });
    }

    {
      const seen = new Set();
      [loIdx, 0].forEach((baseIdx, bi) => {
        let qi = 0;
        for (const [q, fill] of innerListQuads(rawEdges[baseIdx], sw, sh, frameArea, MIN_AREA_FRAC * 1.5)) {
          const k = qkey(q);
          if (seen.has(k)) continue; seen.add(k);
          const sup = edgeSupport(q, dilEdges[baseIdx], sw, sh);
          if (sup >= 0.30) add(q, fill, sup, baseIdx, false, false, `ilist${bi}_${qi}`);
          qi++;
        }
      });
    }

    {
      const c0 = CV.findContours(rawEdges[0], sw, sh, 'external');
      let big = null, ba = -1;
      for (const c of c0) { const a = CV.contourArea(c); if (a > ba) { ba = a; big = c; } }
      if (big && ba > 0.015 * frameArea) {
        const q = rectQuad(CV.minAreaRect(big));
        if (q) {
          const fill = Math.min(1, ba / Math.max(polyArea(q), 1e-6));
          add(q, fill, edgeSupport(q, dilEdges[0], sw, sh), 0, true, false, 'lastresort');
        }
      }
    }

    const framePaperish = frameIsPaperish(S, V, sw, sh);
    if (!cands.length && framePaperish) add(frameQ, 1, edgeSupport(frameQ, dilEdges[0], sw, sh), 0, true, false, 'frame');
    if (!cands.length) return null;

    cands.sort((a, b) => b.score - a.score);
    let best = cands[0];
    if (best.af < RESCUE_AF || (best.af > 0.90 && best.sup < 0.20)) {
      for (const [q, fill] of textureMaskQuads(grayRaw, S, V, sw, sh, frameArea)) {
        add(q, fill, edgeSupport(q, dilEdges[0], sw, sh), 0, false, true, 'texture');
      }
      cands.sort((a, b) => b.score - a.score);
      best = cands[0];
      if (!best.texture && best.af > 0.90 && best.sup < 0.20 && best.pap < FRAME_PAP_MAX) {
        let pick = null;
        for (const c of cands) {
          if (!(c.texture && c.af >= COMPACT_TEXTURE_AF_MIN && c.af <= COMPACT_TEXTURE_AF_MAX && c.fill >= COMPACT_TEXTURE_FILL && c.pap >= COMPACT_TEXTURE_PAP)) continue;
          const box = boundingRect(c.q, sw, sh);
          if (!box || ctx.pap(box) < COMPACT_TEXTURE_PAP) continue;
          if (!pick || c.score > pick[0].score) pick = [c, box];
        }
        if (pick) {
          const [c, box] = pick;
          best = { q: box, score: c.score, pap: c.pap, af: polyArea(box) / frameArea, sup: c.sup, fill: c.fill, edgesIdx: 0, texture: true, src: c.src };
        }
      }
    }
    if (best.fill < 0.15 && best.af >= 0.55) {
      const ySpan = (q) => [Math.min(q[1], q[3], q[5], q[7]), Math.max(q[1], q[3], q[5], q[7])];
      const [bMin, bMax] = ySpan(best.q), yTol = 0.08 * sh;
      const solid = cands.find((c) => c !== best && c.fill >= 0.95 && c.pap >= 0.85 && c.af >= 0.90 && c.af >= best.af + 0.04 &&
        (() => { const [mn, mx] = ySpan(c.q); return Math.abs(mx - bMax) <= yTol && Math.abs(mn - bMin) <= yTol; })());
      if (solid) best = solid;
    }
    const bestScore0 = best.score;
    const incMean = mean(sideSupports(refineQuad(best.q, rawEdges[best.edgesIdx], sw, sh), dilEdges[0], sw, sh));
    for (const c of cands.slice(1)) {
      if (c.sup < 0.5 && !(c.fill >= 0.95 && c.pap >= 0.85 && c.sup >= 0.30)) continue;
      if (c.af < 0.06 || c.af >= 0.85 * best.af) continue;
      if (c.src.startsWith('ilist') || c.src.startsWith('amax')) {
        const ch = refineQuad(c.q, rawEdges[c.edgesIdx], sw, sh);
        if (mean(sideSupports(ch, dilEdges[0], sw, sh)) <= incMean) continue;
      }
      if (c.pap <= best.pap + 0.02) continue;
      if (containment(c.q, best.q) < 0.85) continue;
      const xs = [c.q[0], c.q[2], c.q[4], c.q[6]], ys = [c.q[1], c.q[3], c.q[5], c.q[7]];
      if (Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) < 0.25 * Math.min(sw, sh)) continue;
      if (best.pap >= 0.85 && best.af >= 0.30 && c.af < 0.10) continue;
      if (best.pap >= 0.80 && best.af >= 0.50 && c.af < 0.40 * best.af) continue;
      best = c;
      break;
    }
    if (!sameQuad(best.q, frameQ) && best.af < SLIVER_AF && bestScore0 < 1.0 && framePaperish) {
      best = { q: frameQ, score: bestScore0, pap: best.pap, af: 1, sup: edgeSupport(frameQ, dilEdges[0], sw, sh), fill: best.fill, edgesIdx: 0, texture: false, src: 'frame' };
    }
    if (!sameQuad(best.q, frameQ) && best.af > 0.30 && !best.texture && framePaperish) {
      const sups = sideSupports(best.q, dilEdges[best.edgesIdx], sw, sh);
      if (sups.filter((s) => s < 0.25).length >= 2) {
        best = { q: frameQ, score: best.score, pap: best.pap, af: 1, sup: edgeSupport(frameQ, dilEdges[0], sw, sh), fill: best.fill, edgesIdx: 0, texture: false, src: 'frame' };
      }
    }
    let quad = best.q;
    if (!best.texture) {
      const refined = refineQuad(quad, rawEdges[best.edgesIdx], sw, sh);
      if (ctx.pap(refined) >= ctx.pap(quad) - 0.04) quad = refined;
      const pre = quad.slice();
      quad = extendSides(quad, ctx, rawEdges[best.edgesIdx], sw, sh);
      let vetoed = false;
      if (best.sup >= EXTEND_SUP_GATE && polyArea(quad) >= EXTEND_AREA_RATIO * Math.max(polyArea(pre), 1e-6)) { quad = pre; vetoed = true; }
      if (!vetoed && ctx.pap(quad) < ctx.pap(pre) - 0.04) quad = pre;
    }
    if (!best.texture) quad = repairAsymmetricFrameContact(quad, ctx, sw, sh);
    if (!best.texture && best.fill < 0.15 && best.af >= 0.55) quad = recoverPaperyInsetMargins(quad, ctx, sw, sh);
    if (!best.texture) {
      const sheet = dominantSheetQuad(ctx, gray, sw, sh, live);
      if (sheet && (polyArea(sheet) <= 1.4 * polyArea(quad) || hasFullSheetOutside(quad, ctx, rawEdges[1], sw, sh, false))) quad = sheet;
      if (!live && best.fill < 0.15 && polyArea(quad) > 0.80 * frameArea) {
        const fs = frontSheetOfStack(quad, gray, ctx, sw, sh);
        if (fs) quad = fs;
      }
    }
    if (polyArea(quad) < 0.98 * frameArea && framePaperish && hasFullSheetOutside(quad, ctx, rawEdges[1], sw, sh, best.texture)) {
      quad = frameQ.slice();
    }
    if (!live && scenePap >= 0.55) {
      const sp = clippedSpreadSheet(gray, ctx, sw, sh);
      if (sp) quad = sp;
    }
    const sx = W0 / sw, sy = H0 / sh; // == 1/scale up to rounding
    return quad.map((v, i) => (i % 2 === 0 ? v * sx : v * sy));
  }

  function halfEven(v) {
    const f = Math.floor(v), d = v - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

  /** Cached planes for paperness tests. */
  function makeCtx(w, h, S, V) {
    let sBlur = null, vBlur = null;
    const blurred = () => { if (!sBlur) { sBlur = CV.boxBlur(S, w, h, 9); vBlur = CV.boxBlur(V, w, h, 9); } return [sBlur, vBlur]; };
    return {
      S, V, w, h,
      /** paperishScore: bright and unsaturated interior, 0..1 */
      pap(q) {
        const r = CV.polyMean([S, V], w, h, q);
        if (!r.n) return 0;
        const vTerm = clamp((r.means[1] - 90) / 90, 0, 1), sTerm = clamp(1 - r.means[0] / 110, 0, 1);
        return 0.5 * vTerm + 0.5 * sTerm;
      },
      blurred,
      paperyAt(x, y) {
        const [sb, vb] = blurred();
        const i = clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1);
        const s = sb[i], v = vb[i];
        return (v > 120 && s < 80) || (v > 85 && s < 60);
      },
    };
  }

  function addCand(cands, q, fill, sup, edgesIdx, frameQ, frameArea, scenePap, ctx, lastResort, texture, src) {
    const pap = ctx.pap(q);
    let floor = sup >= 0.55 ? PAPER_STRONG : PAPER_WEAK;
    if (sup >= 0.55 && scenePap < PAPERLESS_SCENE) floor = Math.max(floor, PAPERLESS_FLOOR);
    if (pap < floor) return;
    const af = polyArea(q) / frameArea;
    if (!lastResort && af > 0.8 && pap < 0.5 && fill >= 0.99) return;
    let fillEff = fill;
    if (pap >= PAP_FILL_FLOOR && sup >= 0.35) fillEff = Math.max(fillEff, pap);
    let damp = sameQuad(q, frameQ) ? FRAME_AF_DAMP : 1;
    if (af >= BIG_AF && !(sup >= 0.50 && pap >= 0.50)) damp *= BIG_AF_DAMP;
    const score = af * damp * Math.pow(fillEff, 4) * (SUPPORT_TAU + sup) * (1 + 4 * pap);
    cands.push({ q, score, pap, af, sup, fill, edgesIdx, texture, src });
  }

  function gatherCandidates(contours, frameArea) {
    const big = contours.map((c) => [c, CV.contourArea(c)]).sort((a, b) => b[1] - a[1]);
    const out = [];
    for (const [c, ca] of big) {
      if (ca < MIN_AREA_FRAC * frameArea) break;
      const q = quadFromContour(c);
      if (q) out.push([q, ca]);
    }
    const seen = new Set();
    for (const [c, ca] of big) {
      if (ca < MIN_AREA_FRAC * frameArea) break;
      const box = rectQuad(CV.minAreaRect(c));
      if (!box) continue;
      const k = qkey(box);
      if (!seen.has(k)) { seen.add(k); out.push([box, ca]); }
    }
    return out;
  }

  function innerListQuads(edges, w, h, frameArea, minAreaFrac) {
    const dil = CV.dilate(edges, w, h, 5);
    const cs = CV.findContours(dil, w, h, 'list').map((c) => [c, CV.contourArea(c)]).sort((a, b) => b[1] - a[1]);
    const out = [];
    for (const [c, ca] of cs) {
      if (ca < minAreaFrac * frameArea) break;
      const q = quadFromContour(c) || rectQuad(CV.minAreaRect(c));
      if (q && polyArea(q) > 0) out.push([q, Math.min(1, ca / polyArea(q))]);
    }
    return out;
  }

  /** Fraction of 48 points sampled along the sides that land on a (dilated) edge pixel. */
  function edgeSupport(q, dil, w, h) {
    let hit = 0, total = 0;
    for (let side = 0; side < 4; side++) {
      const j = (side + 1) % 4, ax = q[2 * side], ay = q[2 * side + 1], bx = q[2 * j], by = q[2 * j + 1];
      for (let k = 0; k < 12; k++) {
        const t = 0.08 + (k * (0.92 - 0.08)) / 11;
        const xi = Math.round(ax + t * (bx - ax)), yi = Math.round(ay + t * (by - ay));
        if (xi >= 0 && xi < w && yi >= 0 && yi < h) { total++; if (dil[yi * w + xi]) hit++; }
      }
    }
    return total ? hit / total : 0;
  }

  /** dil = edges dilated by a 7×7 rect (band 3), as in side_supports(). */
  function sideSupports(q, dil, w, h) {
    const out = [];
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      const ax = q[2 * i], ay = q[2 * i + 1], bx = q[2 * j], by = q[2 * j + 1];
      let hit = 0, total = 0;
      for (let s = 0; s < 14; s++) {
        const t = 0.08 + (s * (0.92 - 0.08)) / 13;
        const xi = Math.round(ax + t * (bx - ax)), yi = Math.round(ay + t * (by - ay));
        if (xi >= 0 && xi < w && yi >= 0 && yi < h) { total++; if (dil[yi * w + xi]) hit++; }
      }
      out.push(total ? hit / total : 0);
    }
    return out;
  }

  function segSupport(ax, ay, bx, by, buf, w, h) {
    let hit = 0;
    for (let s = 0; s < 14; s++) {
      const t = 0.08 + (s * (0.92 - 0.08)) / 13;
      const xi = Math.round(ax + t * (bx - ax)), yi = Math.round(ay + t * (by - ay));
      if (xi >= 0 && xi < w && yi >= 0 && yi < h && buf[yi * w + xi]) hit++;
    }
    return hit / 14;
  }

  /** Bright low-saturation mask -> biggest component -> convex quad (paperMaskQuad / neutralMaskQuad). */
  function paperMaskQuad(S, V, w, h, sMax, vMin) {
    let mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) if (V[i] >= vMin && S[i] <= sMax) mask[i] = 255;
    mask = CV.morphClose(mask, w, h, 9);
    mask = CV.morphOpen(mask, w, h, 5);
    const cs = CV.findContours(mask, w, h, 'external');
    if (!cs.length) return null;
    let comp = null, ca = -1;
    for (const c of cs) { const a = CV.contourArea(c); if (a > ca) { ca = a; comp = c; } }
    if (ca < 0.04 * w * h) return null;
    return hullQuad(comp);
  }

  function boundingRect(q, w, h) {
    const r = CV.minAreaRect(q);
    if (!r || r.w < 1 || r.h < 1) return null;
    const pts = r.pts.map((v, i) => (i % 2 === 0 ? clamp(v, 0, w - 1) : clamp(v, 0, h - 1)));
    const box = orderCorners(pts);
    return polyArea(box) <= COMPACT_BOX_MAX_GROWTH * polyArea(q) ? box : null;
  }

  function textureMaskQuads(grayRaw, S, V, w, h, frameArea) {
    const n = w * h, g = new Float32Array(n), sq = new Float32Array(n);
    for (let i = 0; i < n; i++) { g[i] = grayRaw[i]; sq[i] = grayRaw[i] * grayRaw[i]; }
    const m = CV.gaussianBlur(g, w, h, TEXTURE_WIN), m2 = CV.gaussianBlur(sq, w, h, TEXTURE_WIN);
    const sb = CV.boxBlur(S, w, h, 9), vb = CV.boxBlur(V, w, h, 9);
    let tex = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const std = Math.sqrt(Math.max(0, m2[i] - m[i] * m[i]));
      const papery = (vb[i] > 120 && sb[i] < 80) || (vb[i] > 85 && sb[i] < 60);
      if (std >= TEXTURE_STD_THRESH && papery) tex[i] = 255;
    }
    tex = CV.morphClose(tex, w, h, 25);
    tex = CV.morphOpen(tex, w, h, 9);
    const cs = CV.findContours(tex, w, h, 'external').map((c) => [c, CV.contourArea(c)]).sort((a, b) => b[1] - a[1]).slice(0, TEXTURE_MAX_COMPS);
    const out = [];
    for (const [c, ca] of cs) {
      if (ca < TEXTURE_MIN_FRAC * frameArea) break;
      const q = hullQuad(c, [2, 3, 5, 8]);
      if (q) { const qa = polyArea(q); if (qa > 0) { const fill = Math.min(1, ca / qa); if (fill >= TEXTURE_MIN_FILL) out.push([q, fill]); } }
    }
    return out;
  }

  function frameIsPaperish(S, V, w, h) {
    const t = Math.max(1, Math.floor(h / 40)), s = Math.max(1, Math.floor(w / 40));
    let sumV = 0, sumS = 0, count = 0, bright = 0;
    const strip = (x0, y0, x1, y1) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = y * w + x; sumV += V[i]; sumS += S[i]; count++; if (V[i] > 110) bright++;
      }
    };
    strip(0, 0, w, t); strip(0, h - t, w, h); strip(0, 0, s, h); strip(w - s, 0, w, h);
    return sumV / count > 120 && sumS / count < 80 && bright / count > 0.55;
  }

  /** Fit a Huber line to the edge pixels near each side; corners = consecutive intersections. */
  function refineQuad(q, edges, w, h) {
    const px = [], py = [];
    for (let i = 0; i < edges.length; i++) if (edges[i]) { px.push(i % w); py.push((i / w) | 0); }
    const n = px.length;
    if (n < 40) return q;
    const diag = Math.hypot(w, h);
    const lines = [null, null, null, null];
    const fx = new Float64Array(n), fy = new Float64Array(n);
    for (let side = 0; side < 4; side++) {
      const j = (side + 1) % 4;
      const ax = q[2 * side], ay = q[2 * side + 1], abx = q[2 * j] - ax, aby = q[2 * j + 1] - ay;
      const len = Math.hypot(abx, aby);
      if (len < 1e-3) continue;
      const nx = -aby / len, ny = abx / len;
      const minCount = Math.trunc(Math.max(12, 0.04 * len));
      // bounding box prefilter keeps this cheap on dense edge maps
      const x0 = Math.min(ax, q[2 * j]) - 8, x1 = Math.max(ax, q[2 * j]) + 8, y0 = Math.min(ay, q[2 * j + 1]) - 8, y1 = Math.max(ay, q[2 * j + 1]) + 8;
      const ex = 0.05 * len;
      let m = 0;
      for (let i = 0; i < n; i++) {
        const X = px[i], Y = py[i];
        if (X < x0 - ex || X > x1 + ex || Y < y0 - ex || Y > y1 + ex) continue;
        const dx = X - ax, dy = Y - ay;
        const d = dx * nx + dy * ny, t = (dx * abx + dy * aby) / len;
        if (Math.abs(d) < 7 && t > -0.05 * len && t < 1.05 * len) { fx[m] = X; fy[m] = Y; m++; }
      }
      if (m < minCount) continue;
      lines[side] = CV.fitLineHuber(fx, fy, m);
    }
    const corners = [];
    for (let i = 0; i < 4; i++) {
      const l1 = lines[(i + 3) % 4], l2 = lines[i], ox = q[2 * i], oy = q[2 * i + 1];
      if (!l1 || !l2) { corners.push(ox, oy); continue; }
      const p = lineIsect(l1, l2);
      if (!p || Math.hypot(p[0] - ox, p[1] - oy) > 0.06 * diag) corners.push(ox, oy); else corners.push(p[0], p[1]);
    }
    const refined = orderCorners(corners);
    if (polyArea(refined) < 0.3 * polyArea(q)) return q;
    return clampQuad(refined, w, h);
  }

  function containment(inner, outer) {
    const ai = polyArea(inner);
    return ai <= 0 ? 0 : CV.intersectConvexArea(inner, outer) / ai;
  }

  /** Grow each side outward through papery pixels (extendSides). */
  function extendSides(q, ctx, edges, w, h) {
    const P = [0, 1, 2, 3].map((i) => [q[2 * i], q[2 * i + 1]]);
    const cx = (P[0][0] + P[1][0] + P[2][0] + P[3][0]) / 4, cy = (P[0][1] + P[1][1] + P[2][1] + P[3][1]) / 4;
    const diag = Math.hypot(w, h), maxExt = 0.30 * diag, k = 24;
    const ts = []; for (let s = 0; s < k; s++) ts.push(0.1 + (s * (0.9 - 0.1)) / (k - 1));
    const ext = [null, null, null, null];
    const onLine = (x, y) => edges[clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)] > 0;
    for (let i = 0; i < 4; i++) {
      const a = P[i], b = P[(i + 1) % 4];
      const abx = b[0] - a[0], aby = b[1] - a[1];
      let len = Math.hypot(abx, aby); if (len === 0) len = 1;
      let nx = -aby / len, ny = abx / len;
      const midx = (a[0] + b[0]) / 2, midy = (a[1] + b[1]) / 2;
      if (nx * (cx - midx) + ny * (cy - midy) > 0) { nx = -nx; ny = -ny; }
      let e = 0;
      const xi = new Int32Array(k), yi = new Int32Array(k);
      for (let d = 2; d <= maxExt; d += 2) {
        let inside = 0;
        for (let s = 0; s < k; s++) {
          xi[s] = Math.round(a[0] + ts[s] * abx + d * nx); yi[s] = Math.round(a[1] + ts[s] * aby + d * ny);
          if (xi[s] >= 0 && xi[s] < w && yi[s] >= 0 && yi[s] < h) inside++;
        }
        if (inside < 0.9 * k) break;
        let papery = 0;
        for (let s = 0; s < k; s++) if (ctx.paperyAt(xi[s], yi[s])) papery++;
        if (papery < 0.65 * k) break;
        let run = 0, bestRun = 0;
        for (let s = 0; s < k; s++) { run = onLine(xi[s], yi[s]) ? run + 1 : 0; if (run > bestRun) bestRun = run; }
        if (bestRun >= 0.75 * k) {
          const d2 = d + 8; let in2 = 0, pap2 = 0;
          for (let s = 0; s < k; s++) {
            const X = a[0] + ts[s] * abx + d2 * nx, Y = a[1] + ts[s] * aby + d2 * ny;
            if (X >= 0 && X < w && Y >= 0 && Y < h) in2++;
          }
          if (in2 < 0.9 * k) break;
          for (let s = 0; s < k; s++) {
            const X = a[0] + ts[s] * abx + d2 * nx, Y = a[1] + ts[s] * aby + d2 * ny;
            if (ctx.paperyAt(Math.round(X), Math.round(Y))) pap2++;
          }
          if (pap2 < 0.65 * k) break;
        }
        e = d;
      }
      if (e >= 6) ext[i] = [abx / len, aby / len, midx + e * nx, midy + e * ny];
    }
    const corners = [];
    for (let i = 0; i < 4; i++) {
      const l1 = ext[(i + 3) % 4], l2 = ext[i];
      if (!l1 || !l2) { corners.push(P[i][0], P[i][1]); continue; }
      const p = lineIsect(l1, l2) || P[i];
      corners.push(p[0], p[1]);
    }
    const q2 = clampQuad(orderCorners(corners), w, h);
    const a0 = polyArea(q), a1 = polyArea(q2);
    return 0.5 * a0 <= a1 && a1 <= 3.0 * a0 ? q2 : q;
  }

  function repairAsymmetricFrameContact(q, ctx, w, h) {
    const out = q.slice(), edge = 0.02, inset = 0.04;
    const brY = out[5], blY = out[7];
    const brOn = brY >= (1 - edge) * h, blOn = blY >= (1 - edge) * h;
    if (blOn && !brOn && brY < (1 - inset) * h && verticalStripPapery(ctx, out[4], brY, blY, w, h)) out[5] = blY;
    if (brOn && !blOn && blY < (1 - inset) * h && verticalStripPapery(ctx, out[6], blY, brY, w, h)) out[7] = brY;
    return out;
  }
  function verticalStripPapery(ctx, x, y0, y1, w, h) {
    const lo = Math.min(y0, y1), hi = Math.max(y0, y1);
    if (hi - lo < 4) return false;
    const xs = Math.round(clamp(x + 0.12 * (w / 2 - x), 0, w - 1));
    let pap = 0, tot = 0;
    for (let y = lo; y <= hi; y += 4) {
      const i = clamp(Math.round(y), 0, h - 1) * w + xs, s = ctx.S[i], v = ctx.V[i];
      if ((v > 120 && s < 80) || (v > 85 && s < 60)) pap++;
      tot++;
    }
    return tot > 0 && pap / tot >= 0.55;
  }

  function recoverPaperyInsetMargins(q, ctx, w, h) {
    const out = q.slice();
    const pa = (x, y) => ctx.paperyAt(Math.round(x), Math.round(y));
    const walkLeft = (fx, y) => { let x = fx; while (x > 0.005 * w) { if (!pa(x - 2, y)) break; x -= 2; } return x; };
    const walkRight = (fx, y) => { let x = fx; while (x < 0.995 * w) { if (!pa(x + 2, y)) break; x += 2; } return x; };
    const leftX = (out[0] + out[6]) / 2, rightX = (out[2] + out[4]) / 2;
    if (leftX >= 0.08 * w && leftX <= 0.40 * w) {
      const tlY = out[1], blY = out[7];
      const nTl = walkLeft(out[0], tlY + 0.08 * (blY - tlY)), nBl = walkLeft(out[6], blY - 0.08 * (blY - tlY));
      if (out[0] - nTl >= 4) out[0] = nTl;
      if (out[6] - nBl >= 4) out[6] = nBl;
    }
    if (rightX <= 0.92 * w && rightX >= 0.60 * w) {
      const trY = out[3], brY = out[5];
      const nTr = walkRight(out[2], trY + 0.08 * (brY - trY)), nBr = walkRight(out[4], brY - 0.08 * (brY - trY));
      if (nTr - out[2] >= 4) out[2] = nTr;
      if (nBr - out[4] >= 4) out[4] = nBr;
    }
    const topY0 = (out[1] + out[3]) / 2;
    if (out[1] <= 0.04 * h && out[3] <= 0.04 * h && topY0 <= 0.04 * h) {
      const mids = [0, 1, 2, 3, 4].map((i) => out[0] + (out[2] - out[0]) * (0.2 + i * 0.15));
      let y = topY0;
      while (y < 0.12 * h) {
        let p = 0; for (const x of mids) if (pa(x, y + 2)) p++;
        if (p >= 4) break;
        y += 2;
      }
      if (y - topY0 >= 6 && y <= 0.10 * h) { out[1] = y; out[3] = y; }
    }
    return orderCorners(out);
  }

  function snapMaskQuad(q0, dilated, w, h) {
    const sups = sideSupports(q0, dilated, w, h);
    if (sups.every((s) => s >= 0.5)) return q0;
    const buf = dilated;
    const P = [0, 1, 2, 3].map((i) => [q0[2 * i], q0[2 * i + 1]]);
    const cx = (P[0][0] + P[1][0] + P[2][0] + P[3][0]) / 4, cy = (P[0][1] + P[1][1] + P[2][1] + P[3][1]) / 4;
    const maxSnap = 0.12 * Math.min(w, h);
    const nl = [null, null, null, null];
    for (let i = 0; i < 4; i++) {
      if (sups[i] >= 0.5) continue;
      const a = P[i], b = P[(i + 1) % 4], abx = b[0] - a[0], aby = b[1] - a[1], len = Math.hypot(abx, aby);
      if (len < 1e-3) continue;
      let nx = -aby / len, ny = abx / len;
      const midx = (a[0] + b[0]) / 2, midy = (a[1] + b[1]) / 2;
      if (nx * (cx - midx) + ny * (cy - midy) < 0) { nx = -nx; ny = -ny; } // point inward
      let bestD = 0, bestSup = sups[i];
      for (let d = 4; d <= maxSnap; d += 2) {
        const s = segSupport(a[0] + d * nx, a[1] + d * ny, b[0] + d * nx, b[1] + d * ny, buf, w, h);
        if (s > bestSup + 0.15) { bestSup = s; bestD = d; }
      }
      if (bestD > 0 && bestSup >= 0.6) nl[i] = [abx / len, aby / len, midx + bestD * nx, midy + bestD * ny];
    }
    if (nl.every((l) => !l)) return q0;
    const proj = (p, l) => { const t = (p[0] - l[2]) * l[0] + (p[1] - l[3]) * l[1]; return [l[2] + t * l[0], l[3] + t * l[1]]; };
    const corners = [];
    for (let i = 0; i < 4; i++) {
      const l1 = nl[(i + 3) % 4], l2 = nl[i];
      let p;
      if (l1 && l2) p = lineIsect(l1, l2) || P[i];
      else if (l2) p = proj(P[i], l2);
      else if (l1) p = proj(P[i], l1);
      else p = P[i];
      corners.push(p[0], p[1]);
    }
    const q1 = clampQuad(orderCorners(corners), w, h);
    return polyArea(q1) >= 0.4 * polyArea(q0) ? q1 : q0;
  }

  function neutralMask(ctx, w, h, sMax, k) {
    let m = new Uint8Array(w * h);
    for (let i = 0; i < m.length; i++) if (ctx.V[i] >= 120 && ctx.S[i] <= sMax) m[i] = 255;
    return CV.morphClose(m, w, h, k);
  }

  function dominantSheetQuad(ctx, gray, w, h, live) {
    let mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) if (ctx.V[i] >= 120 && ctx.S[i] <= 35) mask[i] = 255;
    mask = CV.morphClose(mask, w, h, 9);
    mask = CV.morphOpen(mask, w, h, 5);
    const cs = CV.findContours(mask, w, h, 'external');
    let contour = null, area = -1;
    for (const c of cs) { const a = CV.contourArea(c); if (a > area) { area = a; contour = c; } }
    if (!contour || area < 0.55 * w * h) return null;
    // CHAIN_APPROX_NONE: densify the simplified chain so line fits see every border pixel
    const pts = densify(contour);
    const n = pts.length / 2;
    const pick = (f) => { let bi = 0, bv = -Infinity; for (let i = 0; i < n; i++) { const v = f(pts[2 * i], pts[2 * i + 1]); if (v > bv) { bv = v; bi = i; } } return [pts[2 * bi], pts[2 * bi + 1]]; };
    const tips = [pick((x, y) => -(x + y)), pick((x, y) => x - y), pick((x, y) => x + y), pick((x, y) => -(x - y))];
    const coarse = [].concat(...tips);
    if (polyArea(coarse) < 0.94 * area) return live ? null : clippedForegroundSheet(coarse, gray, ctx, w, h);
    const lines = [];
    const tol = 0.035 * Math.max(w, h);
    for (let i = 0; i < 4; i++) {
      const a = tips[i], b = tips[(i + 1) % 4], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
      if (L < 1) return null;
      const xs = [], ys = [];
      for (let k = 0; k < n; k++) {
        const px = pts[2 * k], py = pts[2 * k + 1];
        const t = ((px - a[0]) * dx + (py - a[1]) * dy) / (L * L);
        const dist = Math.abs(dx * (py - a[1]) - dy * (px - a[0])) / L;
        if (t >= 0.12 && t <= 0.88 && dist < tol) { xs.push(px); ys.push(py); }
      }
      if (xs.length < 10) return null;
      lines.push(CV.fitLineHuber(xs, ys, xs.length));
    }
    const fitted = [];
    for (let i = 0; i < 4; i++) {
      const a = lines[(i + 3) % 4], b = lines[i];
      const cross = a[0] * b[1] - a[1] * b[0];
      if (Math.abs(cross) < 0.1) return null;
      const t = ((b[2] - a[2]) * b[1] - (b[3] - a[3]) * b[0]) / cross;
      let x = clamp(a[2] + t * a[0], 0, w - 1), y = clamp(a[3] + t * a[1], 0, h - 1);
      const tip = tips[i], disp = Math.hypot(x - tip[0], y - tip[1]);
      const limit = i >= 2 && y < tip[1] ? 12 : 8;
      if (disp > limit) { x = tip[0] + ((x - tip[0]) * limit) / disp; y = tip[1] + ((y - tip[1]) * limit) / disp; }
      const frameCorner = (tip[0] <= 1 || tip[0] >= w - 2) && (tip[1] <= 1 || tip[1] >= h - 2);
      if (frameCorner) { x = tip[0]; y = tip[1]; }
      fitted.push(x, y);
    }
    const fa = polyArea(fitted);
    if (fa < 0.94 * area || fa > 1.06 * area) return null;
    return fitted;
  }
  function densify(c) {
    const out = [], n = c.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, ax = c[2 * i], ay = c[2 * i + 1], bx = c[2 * j], by = c[2 * j + 1];
      const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
      for (let s = 0; s < Math.max(1, steps); s++) out.push(ax + Math.round(((bx - ax) * s) / Math.max(1, steps)), ay + Math.round(((by - ay) * s) / Math.max(1, steps)));
    }
    return out;
  }

  function sheetLines(gray, w, h) {
    const e = CV.canny(gray, w, h, 10, 40);
    return CV.houghLinesP(e, w, h, Math.PI / 720, 50, 0.25 * Math.min(w, h), 20);
  }
  const lineX = (l, y) => l[0] + ((y - l[1]) * (l[2] - l[0])) / (l[3] - l[1]);
  const lineY = (l, x) => l[1] + ((x - l[0]) * (l[3] - l[1])) / (l[2] - l[0]);

  function clippedForegroundSheet(outline, gray, ctx, w, h) {
    if (outline[2] < 0.75 * w || outline[3] > 0.40 * h || outline[5] < 0.95 * h) return null;
    let left = null;
    for (const l of sheetLines(gray, w, h)) {
      if (Math.abs(l[3] - l[1]) > 0.60 * h && Math.abs(l[2] - l[0]) < 0.15 * Math.abs(l[3] - l[1])) {
        const x = lineX(l, 0.5 * h);
        if (x >= 0.15 * w && x <= 0.65 * w && (!left || Math.abs(l[3] - l[1]) > Math.abs(left[3] - left[1]))) left = l;
      }
    }
    if (!left) return null;
    const top = outline[3], bottom = outline[5];
    const quad = [lineX(left, top), top, outline[2], top, outline[4], bottom, lineX(left, bottom), bottom];
    return polyArea(quad) > 0.35 * w * h && ctx.pap(quad) > 0.85 ? quad : null;
  }

  function frontSheetOfStack(q, gray, ctx, w, h) {
    if (q[1] > 0.06 * h || q[3] > 0.08 * h || q[2] < 0.97 * w || Math.min(q[5], q[7]) < 0.92 * h) return null;
    const lines = sheetLines(gray, w, h);
    const vertical = lines.filter((l) => Math.abs(l[3] - l[1]) > 0.25 * h && Math.abs(l[2] - l[0]) < 0.12 * Math.abs(l[3] - l[1]) &&
      lineX(l, 0.5 * h) >= 0.02 * w && lineX(l, 0.5 * h) <= 0.15 * w);
    if (!vertical.length) return null;
    const left = vertical.reduce((a, b) => (lineX(b, 0.5 * h) > lineX(a, 0.5 * h) ? b : a));
    if (!vertical.some((l) => lineX(left, 0.5 * h) - lineX(l, 0.5 * h) > 10)) return null;
    const bottoms = lines.filter((l) => Math.abs(l[2] - l[0]) > 0.40 * w && Math.abs(l[3] - l[1]) < 0.10 * Math.abs(l[2] - l[0]) && Math.min(l[1], l[3]) > 0.85 * h);
    if (!bottoms.length) return null;
    const bottom = bottoms.reduce((a, b) => (lineY(b, 0.5 * w) < lineY(a, 0.5 * w) ? b : a));
    const right = w - 1, blY = lineY(bottom, lineX(left, h - 1));
    const quad = [lineX(left, 0), 0, right, q[3], right, lineY(bottom, right), lineX(left, blY), blY];
    if (quad[0] < 0 || quad[0] > 0.25 * w || quad[6] < 0 || quad[6] > 0.25 * w) return null;
    return ctx.pap(quad) >= 0.85 ? quad : null;
  }

  function clippedSpreadSheet(gray, ctx, w, h) {
    const e = CV.canny(gray, w, h, 5, 20);
    const lines = CV.houghLinesP(e, w, h, Math.PI / 720, 50, 0.70 * Math.min(w, h), 0.04 * Math.max(w, h));
    let winner = null, bestC = 0;
    for (const line of lines) {
      for (const horizontal of [false, true]) {
        const across = horizontal ? h : w, along = horizontal ? w : h;
        const a0 = line[horizontal ? 1 : 0], b0 = line[horizontal ? 0 : 1];
        const da = line[horizontal ? 3 : 2] - a0, db = line[horizontal ? 2 : 3] - b0;
        if (Math.abs(db) < 0.75 * along) continue;
        const r = Math.abs(da / db);
        if (r < 0.15 || r > 0.60 || Math.min(b0, b0 + db) > 0.06 * along || Math.max(b0, b0 + db) < 0.94 * along) continue;
        const start = a0 - (b0 * da) / db, end = a0 + ((along - 1 - b0) * da) / db;
        const inR = (v, lo, hi) => v >= lo && v <= hi;
        const leftSheet = (inR(start, 0.45 * across, 0.85 * across) && inR(end, 0.94 * across, 1.06 * across)) || (inR(end, 0.45 * across, 0.85 * across) && inR(start, 0.94 * across, 1.06 * across));
        const rightSheet = (inR(start, 0.15 * across, 0.55 * across) && inR(end, -0.06 * across, 0.06 * across)) || (inR(end, 0.15 * across, 0.55 * across) && inR(start, -0.06 * across, 0.06 * across));
        if (!leftSheet && !rightSheet) continue;
        const pix = (a, b) => (horizontal ? a * w + b : b * w + a);
        const contrasts = [];
        for (let i = 0; i < 80; i++) {
          const b = Math.round((0.08 + (0.84 * i) / 79) * (along - 1));
          const a = Math.round(a0 + ((b - b0) * da) / db);
          if (a < 7 || a >= across - 7) continue;
          const before = pix(a - 6, b), after = pix(a + 6, b);
          const paper = [before, after].every((ix) => ctx.S[ix] < 100 && ctx.V[ix] > 120);
          let ridge = 0; for (let d = -1; d <= 1; d++) ridge = Math.max(ridge, gray[pix(a + d, b)]);
          const bg = Math.max(gray[before], gray[after]);
          contrasts.push(paper ? ridge - bg : 0);
        }
        if (contrasts.length < 60 || contrasts.filter((c) => c > 3).length < 0.75 * contrasts.length) continue;
        const med = contrasts.slice().sort((x, y) => x - y)[contrasts.length >> 1];
        if (med < 18 || med <= bestC) continue;
        const first = clamp(start, 0, across - 1), last = clamp(end, 0, across - 1);
        const pts = leftSheet ? [[0, 0], [first, 0], [last, along - 1], [0, along - 1]] : [[first, 0], [across - 1, 0], [across - 1, along - 1], [last, along - 1]];
        const flat = [];
        for (const [x, y] of pts) { if (horizontal) flat.push(y, x); else flat.push(x, y); }
        const qq = orderCorners(flat);
        if (polyArea(qq) < 0.65 * w * h) continue;
        winner = qq; bestC = med;
      }
    }
    return winner;
  }

  function hasFullSheetOutside(q, ctx, edges, w, h, textureWinner) {
    const n = w * h;
    const sheet = neutralMask(ctx, w, h, 55, 15);
    const sheetFraction = CV.countNonZero(sheet) / n;
    const coversFrame = sheetFraction >= 0.98;
    const neutral = CV.countNonZero(neutralMask(ctx, w, h, 35, 15)) >= 0.94 * n;
    if (!coversFrame || !neutral) return false;
    if (textureWinner || polyArea(q) > 0.70 * n) return sheetFraction >= 0.999;
    let inside = new Uint8Array(n);
    CV.fillPoly(inside, w, h, q, 255);
    inside = CV.dilate(inside, w, h, 21);
    let outsideArea = 0, ink = 0;
    for (let i = 0; i < n; i++) if (!inside[i]) { outsideArea++; if (edges[i]) ink++; }
    return outsideArea > 0 && ink > 0.01 * outsideArea;
  }

  // ---------------- QuadPlausibility ----------------
  const MIN_ANGLE_DEG = 60, MAX_ANGLE_DEG = 120, MAX_ASPECT = 3.0, P_MIN_AREA = 0.015, BORDER_FRAC = 0.015, FULL_BLEED_FRAC = 0.80;
  function plausibility(quad, fw, fh) {
    if (!quad || quad.length !== 8 || quad.some((v) => !isFinite(v)) || fw <= 0 || fh <= 0) return { plausible: false, hardFail: true, reasons: ['no-quad'], score: -Infinity };
    const reasons = [];
    const areaFrac = polyArea(quad) / (fw * fh);
    let hardFail = false;
    if (areaFrac < P_MIN_AREA) { hardFail = true; reasons.push('tiny-area'); }
    if (!CV.isContourConvex(quad)) { hardFail = true; reasons.push('non-convex'); }
    let badAngles = 0;
    const edges = [];
    for (let i = 0; i < 4; i++) {
      const p = [quad[2 * i], quad[2 * i + 1]], a = [quad[2 * ((i + 3) % 4)], quad[2 * ((i + 3) % 4) + 1]], b = [quad[2 * ((i + 1) % 4)], quad[2 * ((i + 1) % 4) + 1]];
      const v1x = a[0] - p[0], v1y = a[1] - p[1], v2x = b[0] - p[0], v2y = b[1] - p[1];
      const n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y);
      const ang = n1 <= 0 || n2 <= 0 ? 0 : (Math.acos(clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1)) * 180) / Math.PI;
      if (ang < MIN_ANGLE_DEG || ang > MAX_ANGLE_DEG) badAngles++;
      edges.push(Math.hypot(b[0] - p[0], b[1] - p[1]));
    }
    if (badAngles) reasons.push('extreme-angles');
    const aspect = Math.min(...edges) <= 0 ? Infinity : Math.max(...edges) / Math.min(...edges);
    if (aspect > MAX_ASPECT) reasons.push('extreme-aspect');
    let onBorder = 0;
    for (let i = 0; i < 4; i++) {
      const x = quad[2 * i], y = quad[2 * i + 1];
      if (x <= BORDER_FRAC * fw || x >= (1 - BORDER_FRAC) * fw || y <= BORDER_FRAC * fh || y >= (1 - BORDER_FRAC) * fh) onBorder++;
    }
    if (onBorder >= 3 && areaFrac < FULL_BLEED_FRAC) reasons.push('on-border');
    let score = areaFrac;
    if (hardFail) score -= 10;
    score -= 0.1 * badAngles;
    if (aspect > MAX_ASPECT) score -= 0.1;
    if (onBorder >= 3 && areaFrac < FULL_BLEED_FRAC) score -= 0.1;
    return { plausible: reasons.length === 0, hardFail, reasons, score, areaFrac };
  }
  const isFullBleed = (q, w, h) => polyArea(q) / (w * h) >= FULL_BLEED_FRAC;

  // ---------------- CaptureRefine ----------------
  function scaleQuad(q, fw, fh, tw, th) { return q ? q.map((v, i) => (i % 2 === 0 ? (v * tw) / fw : (v * th) / fh)) : null; }

  function pickBest(initial, fresh, second, w, h) {
    const ordered = [fresh, second, initial];
    for (const c of ordered) {
      if (c && plausibility(c, w, h).plausible) {
        if (isFullBleed(c, w, h) && initial && !isFullBleed(initial, w, h) && plausibility(initial, w, h).plausible) return initial;
        return c;
      }
    }
    let best = null, bs = -Infinity;
    for (const c of ordered) if (c) { const s = plausibility(c, w, h).score; if (s > bs) { bs = s; best = c; } }
    return best;
  }

  function subpixelPolish(rgba, w, h, quad) {
    const gray = CV.rgbaToGray(rgba, w, h);
    const out = CV.cornerSubPix(gray, w, h, quad, 5, 40, 0.001);
    return clampQuad(out, w, h);
  }

  /**
   * refine(rgba, w, h, initial) -> {quad, needsCheck}. Full-resolution still
   * detection, a half-scale second attempt, plausibility pick, subpixel polish.
   */
  function refine(rgba, w, h, initial) {
    let fresh = null;
    try { fresh = detectQuad(rgba, w, h); } catch (e) { fresh = null; }
    if (fresh && plausibility(fresh, w, h).plausible) {
      let pol = fresh;
      try { pol = subpixelPolish(rgba, w, h, fresh); } catch (e) { pol = fresh; }
      return { quad: pol, needsCheck: !plausibility(pol, w, h).plausible };
    }
    const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
    let fresh2 = null;
    try {
      const half = CV.resizeAreaRGBA(rgba, w, h, hw, hh);
      fresh2 = scaleQuad(detectQuad(half, hw, hh), hw, hh, w, h);
    } catch (e) { fresh2 = null; }
    const winner = pickBest(initial, fresh, fresh2, w, h);
    if (!winner) return { quad: null, needsCheck: true };
    let pol = winner;
    if (plausibility(winner, w, h).plausible) { try { pol = subpixelPolish(rgba, w, h, winner); } catch (e) { pol = winner; } }
    return { quad: pol, needsCheck: !plausibility(pol, w, h).plausible };
  }

  // ---------------- Perspective.warpToRect ----------------
  function homography(src, dst) {
    const a = new Float64Array(8 * 9);
    for (let i = 0; i < 4; i++) {
      const xs = src[2 * i], ys = src[2 * i + 1], xd = dst[2 * i], yd = dst[2 * i + 1];
      a.set([xs, ys, 1, 0, 0, 0, -xd * xs, -xd * ys, xd], (2 * i) * 9);
      a.set([0, 0, 0, xs, ys, 1, -yd * xs, -yd * ys, yd], (2 * i + 1) * 9);
    }
    for (let col = 0; col < 8; col++) {
      let piv = col;
      for (let r = col + 1; r < 8; r++) if (Math.abs(a[r * 9 + col]) > Math.abs(a[piv * 9 + col])) piv = r;
      if (Math.abs(a[piv * 9 + col]) < 1e-9) return null;
      if (piv !== col) for (let c = 0; c < 9; c++) { const t = a[col * 9 + c]; a[col * 9 + c] = a[piv * 9 + c]; a[piv * 9 + c] = t; }
      for (let r = 0; r < 8; r++) {
        if (r === col) continue;
        const f = a[r * 9 + col] / a[col * 9 + col];
        if (f === 0) continue;
        for (let c = col; c < 9; c++) a[r * 9 + c] -= f * a[col * 9 + c];
      }
    }
    const out = new Float64Array(8);
    for (let i = 0; i < 8; i++) out[i] = a[i * 9 + 8] / a[i * 9 + i];
    return out;
  }

  /** Output size from the quad's own edge lengths (capped at maxEdge), like warpToRect. */
  function warpSize(quad, maxEdge) {
    const d = (i, j) => Math.hypot(quad[2 * j] - quad[2 * i], quad[2 * j + 1] - quad[2 * i + 1]);
    let ow = Math.max(d(0, 1), d(3, 2)), oh = Math.max(d(0, 3), d(1, 2));
    // keep the aspect when the cap kicks in (OpenScan clamps each side on its own)
    const k = Math.min(1, maxEdge / Math.max(ow, oh));
    return [Math.max(32, Math.round(ow * k)), Math.max(32, Math.round(oh * k))];
  }

  /**
   * warp(rgba, w, h, quad, maxEdge) -> {data, w, h}. Bilinear sampling; when the
   * page is being shrunk a lot, 2×2 supersampling avoids aliased text.
   */
  function warp(rgba, w, h, quad, maxEdge, outSize) {
    const [ow, oh] = outSize || warpSize(quad, maxEdge || 3200);
    const H = homography([0, 0, ow, 0, ow, oh, 0, oh], quad);
    const out = new Uint8ClampedArray(ow * oh * 4);
    if (!H) return { data: out, w: ow, h: oh };
    const srcEdge = Math.max(Math.hypot(quad[2] - quad[0], quad[3] - quad[1]), Math.hypot(quad[6] - quad[0], quad[7] - quad[1]));
    const ss = srcEdge / Math.max(ow, oh) > 1.6 ? 2 : 1;
    const offs = ss === 2 ? [0.25, 0.75] : [0.5];
    const inv = 1 / (offs.length * offs.length);
    const W1 = w - 1, H1 = h - 1;
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        let r = 0, g = 0, b = 0;
        for (const oy of offs) for (const ox of offs) {
          const X = x + ox - 0.5, Y = y + oy - 0.5;
          const den = H[6] * X + H[7] * Y + 1;
          let sx = (H[0] * X + H[1] * Y + H[2]) / den, sy = (H[3] * X + H[4] * Y + H[5]) / den;
          sx = sx < 0 ? 0 : sx > W1 ? W1 : sx; sy = sy < 0 ? 0 : sy > H1 ? H1 : sy;
          const x0 = sx | 0, y0 = sy | 0, x1 = x0 < W1 ? x0 + 1 : x0, y1 = y0 < H1 ? y0 + 1 : y0;
          const fx = sx - x0, fy = sy - y0;
          const p00 = (y0 * w + x0) * 4, p10 = (y0 * w + x1) * 4, p01 = (y1 * w + x0) * 4, p11 = (y1 * w + x1) * 4;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
          r += rgba[p00] * w00 + rgba[p10] * w10 + rgba[p01] * w01 + rgba[p11] * w11;
          g += rgba[p00 + 1] * w00 + rgba[p10 + 1] * w10 + rgba[p01 + 1] * w01 + rgba[p11 + 1] * w11;
          b += rgba[p00 + 2] * w00 + rgba[p10 + 2] * w10 + rgba[p01 + 2] * w01 + rgba[p11 + 2] * w11;
        }
        const o = (y * ow + x) * 4;
        out[o] = r * inv; out[o + 1] = g * inv; out[o + 2] = b * inv; out[o + 3] = 255;
      }
    }
    return { data: out, w: ow, h: oh };
  }

  // ---------------- FilterPixels ----------------
  const BG_TARGET = 215, MAX_GAIN = 3.2, UNSHARP_AMOUNT = 0.35, BG_MAX_DIM = 600;
  const lum = (r, g, b) => Math.round(0.299 * r + 0.587 * g + 0.114 * b);

  function bilinearField(f, w, h, x, y) {
    const x0 = clamp(Math.trunc(x), 0, w - 1), y0 = clamp(Math.trunc(y), 0, h - 1);
    const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    const fx = clamp(x - x0, 0, 1), fy = clamp(y - y0, 0, 1);
    const top = f[y0 * w + x0] * (1 - fx) + f[y0 * w + x1] * fx;
    const bot = f[y1 * w + x0] * (1 - fx) + f[y1 * w + x1] * fx;
    return top * (1 - fy) + bot * fy;
  }

  function backgroundGains(d, w, h) {
    const sc = Math.min(1, BG_MAX_DIM / Math.max(w, h));
    const sw = Math.max(1, Math.round(w * sc)), sh = Math.max(1, Math.round(h * sc));
    const small = new Int32Array(sw * sh);
    for (let sy = 0; sy < sh; sy++) {
      const y0 = Math.floor((sy * h) / sh), y1 = Math.max(y0 + 1, Math.floor(((sy + 1) * h) / sh));
      for (let sx = 0; sx < sw; sx++) {
        const x0 = Math.floor((sx * w) / sw), x1 = Math.max(x0 + 1, Math.floor(((sx + 1) * w) / sw));
        let sum = 0, n = 0;
        for (let y = y0; y < Math.min(y1, h); y++) for (let x = x0; x < Math.min(x1, w); x++) { const p = (y * w + x) * 4; sum += lum(d[p], d[p + 1], d[p + 2]); n++; }
        small[sy * sw + sx] = n ? Math.trunc(sum / n) : 0;
      }
    }
    const radius = Math.max(4, Math.trunc(Math.min(sw, sh) / 8));
    // box blur via integral image
    const I = new Float64Array((sw + 1) * (sh + 1));
    for (let y = 0; y < sh; y++) { let row = 0; for (let x = 0; x < sw; x++) { row += small[y * sw + x]; I[(y + 1) * (sw + 1) + x + 1] = I[y * (sw + 1) + x + 1] + row; } }
    const gains = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const x0 = Math.max(0, x - radius), y0 = Math.max(0, y - radius), x1 = Math.min(sw, x + radius + 1), y1 = Math.min(sh, y + radius + 1);
      const s = I[y1 * (sw + 1) + x1] - I[y0 * (sw + 1) + x1] - I[y1 * (sw + 1) + x0] + I[y0 * (sw + 1) + x0];
      const blurred = Math.trunc(s / ((x1 - x0) * (y1 - y0)));
      gains[y * sw + x] = clamp(BG_TARGET / Math.max(blurred, 1), 1, MAX_GAIN);
    }
    return { gains, sw, sh };
  }

  function applyDocument(d, w, h) {
    const n = w * h, out = new Uint8ClampedArray(d.length);
    // 1. illumination normalization
    const { gains, sw, sh } = backgroundGains(d, w, h);
    for (let y = 0; y < h; y++) {
      const gy = ((y + 0.5) * sh) / h - 0.5;
      for (let x = 0; x < w; x++) {
        const g = bilinearField(gains, sw, sh, ((x + 0.5) * sw) / w - 0.5, gy);
        const p = (y * w + x) * 4;
        out[p] = Math.round(d[p] * g); out[p + 1] = Math.round(d[p + 1] * g); out[p + 2] = Math.round(d[p + 2] * g); out[p + 3] = 255;
      }
    }
    // 2. uniform contrast stretch (2nd..98th luminance percentile)
    const stride = Math.max(1, Math.floor(n / 4096)), samples = [];
    for (let i = 0; i < n; i += stride) samples.push(lum(out[4 * i], out[4 * i + 1], out[4 * i + 2]));
    samples.sort((a, b) => a - b);
    const low = samples[clamp(Math.trunc(samples.length * 0.02), 0, samples.length - 1)];
    const high = samples[clamp(Math.trunc(samples.length * 0.98), 0, samples.length - 1)];
    if (high - low >= 8) {
      const sc = 255 / (high - low);
      for (let i = 0; i < n; i++) {
        const p = 4 * i, y = lum(out[p], out[p + 1], out[p + 2]);
        const target = clamp((y - low) * sc, 0, 255), gain = y <= 0 ? 1 : target / y;
        out[p] = Math.round(out[p] * gain); out[p + 1] = Math.round(out[p + 1] * gain); out[p + 2] = Math.round(out[p + 2] * gain);
      }
    }
    // 3. mild unsharp mask on luminance (delta applied to all channels)
    const Y = new Uint8Array(n);
    for (let i = 0; i < n; i++) Y[i] = lum(out[4 * i], out[4 * i + 1], out[4 * i + 2]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let sum = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; sum += Y[yy * w + xx]; cnt++; } }
      const i = y * w + x, meanV = Math.trunc(sum / cnt), c = Y[i];
      const delta = clamp(Math.round(c + UNSHARP_AMOUNT * (c - meanV)), 0, 255) - c;
      if (delta) { const p = 4 * i; out[p] += delta; out[p + 1] += delta; out[p + 2] += delta; }
    }
    return out;
  }

  function applyGray(d) {
    const out = new Uint8ClampedArray(d.length);
    for (let p = 0; p < d.length; p += 4) { const y = lum(d[p], d[p + 1], d[p + 2]); out[p] = out[p + 1] = out[p + 2] = y; out[p + 3] = 255; }
    return out;
  }

  function percentile(hist, count, percent) {
    const target = Math.floor((count * percent + 99) / 100);
    let acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i; }
    return 255;
  }

  function applyBlackWhite(d, w, h, intensity) {
    const n = w * h, gray = new Uint8Array(n);
    for (let i = 0; i < n; i++) gray[i] = lum(d[4 * i], d[4 * i + 1], d[4 * i + 2]);
    const step = Math.max(8, Math.trunc(Math.max(w, h) / 28));
    const cols = Math.ceil(w / step), rows = Math.ceil(h / step);
    const paper = new Float32Array(cols * rows), cutoff = new Float32Array(cols * rows), hist = new Int32Array(256);
    const adj = (clamp(intensity == null ? 50 : intensity, 0, 100) - 50) * 0.30;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x0 = Math.max(0, c * step - (step >> 1)), y0 = Math.max(0, r * step - (step >> 1));
      const x1 = Math.min(w, (c + 1) * step + (step >> 1)), y1 = Math.min(h, (r + 1) * step + (step >> 1));
      hist.fill(0);
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) hist[gray[y * w + x]]++;
      const count = (x1 - x0) * (y1 - y0);
      const bright = percentile(hist, count, 84), usual = percentile(hist, count, 58);
      const i = r * cols + c;
      paper[i] = bright;
      const texture = Math.min(bright - usual, 48);
      cutoff[i] = Math.max(Math.max(12, bright * 0.095) + texture * 0.56 - adj, 7);
    }
    const ink = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      const gy = (y + 0.5) / step - 0.5;
      for (let x = 0; x < w; x++) {
        const gx = (x + 0.5) / step - 0.5, i = y * w + x;
        const bg = bilinearField(paper, cols, rows, gx, gy), th = bilinearField(cutoff, cols, rows, gx, gy);
        const dark = bg - gray[i];
        ink[i] = dark >= th + 12 ? 2 : dark >= th ? 1 : 0;
      }
    }
    const out = new Uint8ClampedArray(d.length);
    for (let i = 0; i < n; i++) {
      let black = ink[i] === 2;
      if (ink[i] === 1) {
        const x = i % w, y = (i - x) / w;
        outer: for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const j = yy * w + xx; if (j !== i && ink[j] > 0) { black = true; break outer; }
        }
      }
      const v = black ? 0 : 255, p = 4 * i;
      out[p] = out[p + 1] = out[p + 2] = v; out[p + 3] = 255;
    }
    return out;
  }

  // ---------------- "Làm nét" (kiểu quét văn phòng: nền trắng tinh, chữ đen đậm, giữ màu mực/dấu) ----------------
  // 1. Ước lượng màu NỀN GIẤY từng vùng, cho từng kênh màu (ô lưới, lấy các điểm sáng nhất trong ô),
  //    ô bị chữ/ảnh lấp kín thì nội suy từ ô giấy xung quanh, rồi làm mượt.
  // 2. Chia ảnh cho nền -> giấy = trắng, mất bóng đổ và ám vàng; nét chữ giữ nguyên màu.
  // 3. Đường cong sáng: gần nền -> trắng hẳn (xóa vết in hằn/ố mờ), mực tối -> đậm hơn; tăng màu nhẹ cho dấu đỏ/chữ xanh.
  // 4. Làm sắc nét (unsharp) theo độ sáng.
  const MG = { grid: 36, white: 0.92, black: 0.25, gamma: 1.3, sat: 1.15, sharp: 1.6 };
  function paperField(d, w, h) {
    const cell = Math.max(8, Math.round(Math.max(w, h) / MG.grid));
    const cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), nc = cols * rows;
    const R = new Float32Array(nc), G = new Float32Array(nc), B = new Float32Array(nc), L = new Float32Array(nc);
    const hist = new Int32Array(256);
    const step = Math.max(1, cell >> 3);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x0 = c * cell, y0 = r * cell, x1 = Math.min(w, x0 + cell), y1 = Math.min(h, y0 + cell);
      hist.fill(0); let cnt = 0;
      for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) { const p = (y * w + x) * 4; hist[lum(d[p], d[p + 1], d[p + 2])]++; cnt++; }
      // ngưỡng: 10% điểm sáng nhất trong ô
      let acc = 0, th = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= cnt * 0.1) { th = v; break; } }
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
        const p = (y * w + x) * 4; if (lum(d[p], d[p + 1], d[p + 2]) >= th) { sr += d[p]; sg += d[p + 1]; sb += d[p + 2]; n++; }
      }
      const i = r * cols + c; R[i] = sr / n; G[i] = sg / n; B[i] = sb / n; L[i] = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];
    }
    // ô "không phải giấy" (ảnh, mảng tối): tối hơn hẳn mức giấy chung -> bỏ, nội suy từ ô bên cạnh
    const sorted = Array.from(L).sort((a, b) => a - b), paper = sorted[Math.floor(sorted.length * 0.75)];
    const ok = new Uint8Array(nc); for (let i = 0; i < nc; i++) ok[i] = L[i] >= paper * 0.72 ? 1 : 0;
    if (!ok.some((v) => v)) ok.fill(1);
    // cân bằng trắng CHUNG cho cả trang (trung vị tỉ lệ màu của các ô giấy) -> không bị ám màu cục bộ
    const med = (arr) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1] || 1; };
    const kr = [], kg = [], kb = [];
    for (let i = 0; i < nc; i++) if (ok[i] && L[i] > 0) { kr.push(R[i] / L[i]); kg.push(G[i] / L[i]); kb.push(B[i] / L[i]); }
    const KR = med(kr), KG = med(kg), KB = med(kb);
    for (let pass = 0; pass < cols + rows && ok.some((v) => !v); pass++) {
      const nk = ok.slice();
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const i = r * cols + c; if (ok[i]) continue;
        let sr = 0, sg = 0, sb = 0, n = 0;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
          const j = rr * cols + cc; if (ok[j]) { sr += R[j]; sg += G[j]; sb += B[j]; n++; }
        }
        if (n) { R[i] = sr / n; G[i] = sg / n; B[i] = sb / n; nk[i] = 1; }
      }
      ok.set(nk);
    }
    // làm mượt lưới 2 lần (3x3)
    const blur = (F) => { const o = new Float32Array(nc); for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { let s = 0, n = 0; for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue; s += F[rr * cols + cc]; n++; } o[r * cols + c] = s / n; } return o; };
    let fr = blur(blur(R)), fg = blur(blur(G)), fb = blur(blur(B));
    // giữ nền không tối hơn giá trị thật quá nhiều (dùng max của thô và mượt để chữ dày không làm nền tối)
    for (let i = 0; i < nc; i++) { fr[i] = Math.max(fr[i], R[i] * 0.98); fg[i] = Math.max(fg[i], G[i] * 0.98); fb[i] = Math.max(fb[i], B[i] * 0.98); }
    fr = blur(fr); fg = blur(fg); fb = blur(fb);
    // nền theo từng vùng chỉ dùng ĐỘ SÁNG; màu nền lấy theo cân bằng trắng chung
    for (let i = 0; i < nc; i++) { const l = 0.299 * fr[i] + 0.587 * fg[i] + 0.114 * fb[i]; fr[i] = l * KR; fg[i] = l * KG; fb[i] = l * KB; }
    return { fr, fg, fb, cols, rows, cell };
  }
  function applyMagic(d, w, h) {
    const n = w * h, out = new Uint8ClampedArray(d.length);
    const { fr, fg, fb, cols, rows, cell } = paperField(d, w, h);
    // bảng tra đường cong cho tỉ lệ (pixel / nền) 0..1.2 theo bước 1/1024
    const LUT = new Uint8Array(1229);
    for (let k = 0; k < LUT.length; k++) {
      const t = k / 1024;
      let v = (t - MG.black) / (MG.white - MG.black);
      v = v <= 0 ? 0 : v >= 1 ? 1 : Math.pow(v, MG.gamma);
      LUT[k] = Math.round(v * 255);
    }
    // nền giấy theo từng hàng: nội suy lưới theo trục y 1 lần/hàng, rồi theo x (nhanh hơn nhiều so với từng điểm)
    const rowR = new Float32Array(cols), rowG = new Float32Array(cols), rowB = new Float32Array(cols);
    const BGr = new Float32Array(w), BGg = new Float32Array(w), BGb = new Float32Array(w);
    const x0s = new Int32Array(w), x1s = new Int32Array(w), fxs = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const gx = clamp((x + 0.5) / cell - 0.5, 0, cols - 1), x0 = Math.floor(gx);
      x0s[x] = x0; x1s[x] = Math.min(cols - 1, x0 + 1); fxs[x] = gx - x0;
    }
    const bgRow = (y) => {
      const gy = clamp((y + 0.5) / cell - 0.5, 0, rows - 1), y0 = Math.floor(gy), y1 = Math.min(rows - 1, y0 + 1), fy = gy - y0;
      for (let c = 0; c < cols; c++) {
        const a0 = y0 * cols + c, a1 = y1 * cols + c;
        rowR[c] = fr[a0] + (fr[a1] - fr[a0]) * fy; rowG[c] = fg[a0] + (fg[a1] - fg[a0]) * fy; rowB[c] = fb[a0] + (fb[a1] - fb[a0]) * fy;
      }
      for (let x = 0; x < w; x++) {
        const c0 = x0s[x], c1 = x1s[x], f = fxs[x];
        BGr[x] = 1 / Math.max(8, rowR[c0] + (rowR[c1] - rowR[c0]) * f);
        BGg[x] = 1 / Math.max(8, rowG[c0] + (rowG[c1] - rowG[c0]) * f);
        BGb[x] = 1 / Math.max(8, rowB[c0] + (rowB[c1] - rowB[c0]) * f);
      }
    };
    // lượt 1: độ sáng tương đối so với nền giấy (1 = đúng màu giấy)
    const L = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      bgRow(y);
      for (let x = 0; x < w; x++) { const i = y * w + x, p = 4 * i; L[i] = 0.299 * d[p] * BGr[x] + 0.587 * d[p + 1] * BGg[x] + 0.114 * d[p + 2] * BGb[x]; }
    }
    // tăng tương phản cục bộ TRƯỚC khi đẩy nền thành trắng: nét chữ mảnh, nhạt (hóa đơn in nhiệt)
    // tối hơn hẳn xung quanh nên được kéo đậm lên; vết in hằn mờ, loang thì ít bị ảnh hưởng.
    const rad = Math.max(2, Math.round(Math.max(w, h) / 700));
    const tmp = new Float32Array(n), bl = new Float32Array(n);
    for (let y = 0; y < h; y++) { let s = 0; const o = y * w; for (let x = -rad; x <= rad; x++) s += L[o + Math.min(w - 1, Math.max(0, x))]; for (let x = 0; x < w; x++) { tmp[o + x] = s; s += L[o + Math.min(w - 1, x + rad + 1)] - L[o + Math.max(0, x - rad)]; } }
    const k2 = 1 / ((2 * rad + 1) * (2 * rad + 1));
    for (let x = 0; x < w; x++) { let s = 0; for (let y = -rad; y <= rad; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]; for (let y = 0; y < h; y++) { bl[y * w + x] = s * k2; s += tmp[Math.min(h - 1, y + rad + 1) * w + x] - tmp[Math.max(0, y - rad) * w + x]; } }
    // lượt 2: màu tương đối + độ nét cục bộ -> đường cong -> pixel
    for (let y = 0; y < h; y++) { bgRow(y); for (let x = 0; x < w; x++) {
      const i = y * w + x, p = 4 * i;
      const delta = MG.sharp * (L[i] - bl[i]);
      let r = d[p] * BGr[x] + delta, g = d[p + 1] * BGg[x] + delta, b = d[p + 2] * BGb[x] + delta;
      const m = (r + g + b) / 3; // tăng màu quanh độ xám (dấu đỏ, chữ ký xanh)
      r = m + (r - m) * MG.sat; g = m + (g - m) * MG.sat; b = m + (b - m) * MG.sat;
      out[p] = LUT[Math.min(1228, Math.max(0, Math.round(r * 1024)))];
      out[p + 1] = LUT[Math.min(1228, Math.max(0, Math.round(g * 1024)))];
      out[p + 2] = LUT[Math.min(1228, Math.max(0, Math.round(b * 1024)))];
      out[p + 3] = 255;
    } }
    return out;
  }

  // ---------- Làm nét TÀI LIỆU (bộ lọc của bản v14, người dùng đánh giá tốt) ----------
  // src: mảng 1 kênh (stride 1) hoặc RGBA (stride 4, off = kênh) -> không cần chép riêng từng kênh
  function bgGrid(lum, w, h, off = 0, stride = 1) {
    const B = Math.max(8, Math.round(Math.max(w, h) / 48));
    const gw = Math.ceil(w / B), gh = Math.ceil(h / B);
    const grid = new Float32Array(gw * gh);
    const hist = new Uint16Array(64);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      hist.fill(0); let cnt = 0;
      const xe = Math.min(w, (gx + 1) * B), ye = Math.min(h, (gy + 1) * B);
      for (let y = gy * B; y < ye; y += 2) for (let x = gx * B; x < xe; x += 2) { hist[lum[(y * w + x) * stride + off] >> 2]++; cnt++; }
      let need = cnt * 0.08, v = 63;
      for (; v > 0; v--) { need -= hist[v]; if (need <= 0) break; }
      grid[gy * gw + gx] = v * 4 + 2;
    }
    const dil = new Float32Array(grid.length);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let m = 0;
      for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
        const yy = Math.min(gh - 1, Math.max(0, y + j)), xx = Math.min(gw - 1, Math.max(0, x + k));
        m = Math.max(m, grid[yy * gw + xx]);
      }
      dil[y * gw + x] = m;
    }
    return { grid: fBlur(fBlur(dil, gw, gh, 1), gw, gh, 1), gw, gh, B };
  }
  function sharpen3(p, w, h, amount) {
    const n = w * h, L = new Uint8Array(n);
    for (let i = 0; i < n; i++) L[i] = (77 * p[i * 4] + 150 * p[i * 4 + 1] + 29 * p[i * 4 + 2]) >> 8;
    const k = amount / 9;
    for (let y = 1; y < h - 1; y++) {
      let i = y * w + 1;
      for (let x = 1; x < w - 1; x++, i++) {
        const a = i - w, b = i + w;
        const s = L[a - 1] + L[a] + L[a + 1] + L[i - 1] + L[i] + L[i + 1] + L[b - 1] + L[b] + L[b + 1];
        const d = (9 * L[i] - s) * k;
        if (d > -2 && d < 2) continue;
        const q = i << 2;
        p[q] += d; p[q + 1] += d; p[q + 2] += d; // Uint8ClampedArray tự kẹp 0..255
      }
    }
  }
  // lọc lớn nhất 1 chiều trong cửa sổ 2r+1 (van Herk / Gil-Werman, O(1) mỗi điểm)
  function maxLine(src, off, stride, len, r, dst, g, hh) {
    const win = 2 * r + 1;
    for (let i = 0; i < len; i++) {
      const v = src[off + i * stride];
      g[i] = i % win === 0 ? v : Math.max(g[i - 1], v);
    }
    for (let i = len - 1; i >= 0; i--) {
      const v = src[off + i * stride];
      hh[i] = (i === len - 1 || (i + 1) % win === 0) ? v : Math.max(hh[i + 1], v);
    }
    for (let i = 0; i < len; i++) {
      const lo = Math.max(0, i - r), hi = Math.min(len - 1, i + r);
      dst[off + i * stride] = Math.max(hh[lo], g[hi]);
    }
  }
  function maxFilter(src, w, h, r) {
    const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    const n = Math.max(w, h), g = new Float32Array(n), hh = new Float32Array(n);
    for (let y = 0; y < h; y++) maxLine(src, y * w, 1, w, r, tmp, g, hh);
    for (let x = 0; x < w; x++) maxLine(tmp, x, w, h, r, out, g, hh);
    return out;
  }

  // Làm nét TÀI LIỆU (nền tảng từ v14) + kiểu CamScanner:
  //  1) chia cho nền giấy từng kênh (khử bóng lớn, ám màu)
  //  2) chia tiếp cho nền giấy CỤC BỘ (lọc lớn nhất ~0,5% cạnh ảnh) -> xóa bóng gáy sách, bóng tay
  //  3) đường cong đẩy mạnh nền: chữ in mờ từ mặt sau trang (sáng ~75–90% giấy) thành trắng hẳn, chữ thật đậm đen
  const DOC = { black: 0.30, white: 0.82, gamma: 1.4, detail: 2.0, dThr: 0.025, ink: 0.55 };
  function applyDocV14(d, w, h) {
    // xử lý TẠI CHỖ trên ảnh vào (đã là bản sao riêng của trang) -> tiết kiệm bộ nhớ trên điện thoại
    const n = w * h, p = d instanceof Uint8ClampedArray ? d : new Uint8ClampedArray(d.buffer, d.byteOffset, d.length);
    const grids = [0, 1, 2].map((c) => bgGrid(p, w, h, c, 4));
    const { gw, gh, B } = grids[0];
    const cI = new Int32Array(w), cF = new Float32Array(w);
    for (let x = 0; x < w; x++) { const gx = Math.min(gw - 1.001, Math.max(0, x / B - 0.5)); cI[x] = gx | 0; cF[x] = gx - (gx | 0); }
    const rows = grids.map(() => new Float32Array(gw)), right = gw > 1 ? 1 : 0;
    const bgR = new Float32Array(w), bgG = new Float32Array(w), bgB = new Float32Array(w);
    const rowBg = (y) => {
      const gy = Math.min(gh - 1.001, Math.max(0, y / B - 0.5));
      const iy = gy | 0, fy = gy - iy, r0 = iy * gw, r1 = gh > 1 ? r0 + gw : r0;
      for (let c = 0; c < 3; c++) { const gr = grids[c].grid, row = rows[c]; for (let k = 0; k < gw; k++) row[k] = gr[r0 + k] * (1 - fy) + gr[r1 + k] * fy; }
      for (let x = 0; x < w; x++) {
        const ix = cI[x], fx = cF[x], gx = 1 - fx;
        bgR[x] = 1 / Math.max(40, rows[0][ix] * gx + rows[0][ix + right] * fx);
        bgG[x] = 1 / Math.max(40, rows[1][ix] * gx + rows[1][ix + right] * fx);
        bgB[x] = 1 / Math.max(40, rows[2][ix] * gx + rows[2][ix + right] * fx);
      }
    };
    // lượt 1: độ sáng tương đối
    const L = new Float32Array(n);
    for (let y = 0, i = 0; y < h; y++) { rowBg(y); for (let x = 0; x < w; x++, i++) { const q = i << 2; L[i] = Math.min(1.2, 0.299 * p[q] * bgR[x] + 0.587 * p[q + 1] * bgG[x] + 0.114 * p[q + 2] * bgB[x]); } }
    // nền cục bộ: lớn nhất trong cửa sổ rộng hơn nét chữ, làm mờ
    // (tính trên ảnh thu nhỏ: nền biến đổi mượt, nhanh hơn nhiều trên điện thoại)
    const r = Math.max(3, Math.round(Math.max(w, h) / 220));
    const sc = Math.max(1, Math.floor(r / 3)), lw = Math.ceil(w / sc), lh = Math.ceil(h / sc);
    const Ls = new Float32Array(lw * lh);
    for (let y = 0, i = 0; y < h; y++) { const ry = ((y / sc) | 0) * lw; for (let x = 0; x < w; x++, i++) { const c = ry + ((x / sc) | 0); if (L[i] > Ls[c]) Ls[c] = L[i]; } }
    const rs = Math.max(1, Math.round(r / sc));
    const locS = fBlur(maxFilter(Ls, lw, lh, rs), lw, lh, 2 * rs);
    // L <- độ sáng đã chuẩn hóa theo nền cục bộ (ghi đè tại chỗ cho đỡ tốn bộ nhớ)
    for (let y = 0, i = 0; y < h; y++) {
      const gy = Math.min(lh - 1.001, Math.max(0, (y + 0.5) / sc - 0.5)), y0 = gy | 0, fy = gy - y0, y1 = Math.min(lh - 1, y0 + 1);
      for (let x = 0; x < w; x++, i++) {
        const gx = Math.min(lw - 1.001, Math.max(0, (x + 0.5) / sc - 0.5)), x0 = gx | 0, fx = gx - x0, x1 = Math.min(lw - 1, x0 + 1);
        const a = locS[y0 * lw + x0] * (1 - fx) + locS[y0 * lw + x1] * fx, b = locS[y1 * lw + x0] * (1 - fx) + locS[y1 * lw + x1] * fx;
        L[i] = L[i] / Math.max(0.35, Math.min(1, a * (1 - fy) + b * fy));
      }
    }
    // chi tiết nhỏ: nét in thật sắc cạnh (tối hơn hẳn xung quanh 1–2px) -> giữ được chữ in nhiệt mờ;
    // chữ hằn từ mặt sau thì nhòe, gần như không có chi tiết này nên vẫn bị đẩy thành trắng
    // (trung bình 9 điểm cách nhau rb px, tính ngay khi dùng -> không cần thêm mảng)
    const rb = Math.max(1, Math.round(Math.max(w, h) / 1100));
    // 2 đường cong: "mạnh" đẩy mọi vùng xám nhạt thành trắng (xóa chữ in mờ mặt sau, vết bẩn);
    // "mềm" (của bản v14/v16) giữ trọn viền nét chữ -> chữ dày, đen đặc như CamScanner.
    // Điểm nằm sát một nét đậm thật dùng đường cong mềm, còn lại dùng đường cong mạnh.
    const curve = new Uint8Array(1229), soft = new Uint8Array(1229);
    for (let k = 0; k < curve.length; k++) {
      const t = k / 1024;
      let v = (t - DOC.black) / (DOC.white - DOC.black); v = v <= 0 ? 0 : v >= 1 ? 1 : Math.pow(v, DOC.gamma); curve[k] = Math.round(v * 255);
      let u = (Math.pow(Math.min(1, t), 1.6) - 0.05) / 0.85; u = u <= 0 ? 0 : u >= 1 ? 1 : u; soft[k] = Math.round(u * 255);
    }
    // lượt 2
    for (let y = 0, i = 0; y < h; y++) {
      rowBg(y);
      for (let x = 0; x < w; x++, i++) {
        const q = i << 2;
        let r1 = p[q] * bgR[x], g1 = p[q + 1] * bgG[x], b1 = p[q + 2] * bgB[x];
        const Lr = Math.min(1.2, 0.299 * r1 + 0.587 * g1 + 0.114 * b1), N = L[i];
        const k = Lr > 0.002 ? N / Lr : 1;
        const xa = x >= rb ? -rb : 0, xb = x < w - rb ? rb : 0, ya = y >= rb ? -rb * w : 0, yb = y < h - rb ? rb * w : 0;
        const a0 = L[i + ya + xa], a1 = L[i + ya], a2 = L[i + ya + xb], a3 = L[i + xa], a5 = L[i + xb], a6 = L[i + yb + xa], a7 = L[i + yb], a8 = L[i + yb + xb];
        const bn = (a0 + a1 + a2 + a3 + N + a5 + a6 + a7 + a8) / 9;
        // điểm tối nhất quanh đây: < DOC.ink nghĩa là sát nét chữ thật
        const mnb = Math.min(N, a0, a1, a2, a3, a5, a6, a7, a8);
        const ws = mnb <= DOC.ink - 0.1 ? 1 : mnb >= DOC.ink ? 0 : (DOC.ink - mnb) / 0.1;
        let dt = N - bn; dt = dt < -DOC.dThr ? DOC.detail * (dt + DOC.dThr) : 0;
        r1 = r1 * k + dt; g1 = g1 * k + dt; b1 = b1 * k + dt;
        if (r1 > 1.2) r1 = 1.2; if (g1 > 1.2) g1 = 1.2; if (b1 > 1.2) b1 = 1.2;
        // khử ám màu ở điểm ít màu (chữ đen ngả nâu, vệt vàng); điểm nhiều màu (dấu đỏ, mực xanh) giữ màu
        const Lq = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
        const mx = Math.max(r1, g1, b1), mn = Math.min(r1, g1, b1);
        const chroma = mx - mn, lo = Lq > 0.78 ? 0.29 : 0.15;
        const keep = chroma <= lo ? 0 : chroma >= lo + 0.2 ? 1 : (chroma - lo) / 0.2;
        r1 = Lq + (r1 - Lq) * keep; g1 = Lq + (g1 - Lq) * keep; b1 = Lq + (b1 - Lq) * keep;
        const kr = r1 <= 0 ? 0 : Math.min(1228, (r1 * 1024) | 0), kg = g1 <= 0 ? 0 : Math.min(1228, (g1 * 1024) | 0), kb = b1 <= 0 ? 0 : Math.min(1228, (b1 * 1024) | 0);
        if (ws === 0) { p[q] = curve[kr]; p[q + 1] = curve[kg]; p[q + 2] = curve[kb]; }
        else { // lấy chỗ tối hơn của 2 đường cong (đường cong mềm chỉ làm nét đậm thêm, không làm nền xám đi)
          p[q] = curve[kr] + (Math.min(curve[kr], soft[kr]) - curve[kr]) * ws;
          p[q + 1] = curve[kg] + (Math.min(curve[kg], soft[kg]) - curve[kg]) * ws;
          p[q + 2] = curve[kb] + (Math.min(curve[kb], soft[kb]) - curve[kb]) * ws;
        }
        p[q + 3] = 255;
      }
    }
    sharpen3(p, w, h, 1.1);
    cleanEdges(p, w, h);
    return p;
  }

  // Xóa mẩu chữ / vệt đen của trang bên cạnh, mép bàn... dính sát mép ảnh:
  // khối tối chạm mép ảnh và nằm gọn trong dải 4,5% sát mép đó -> tô trắng.
  function cleanEdges(p, w, h) {
    const S = Math.max(1, Math.ceil(Math.max(w, h) / 900));
    const sw = Math.ceil(w / S), sh = Math.ceil(h / S), m = new Uint8Array(sw * sh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const q = (y * w + x) << 2;
      if (p[q] + p[q + 1] + p[q + 2] < 3 * 170) m[((y / S) | 0) * sw + ((x / S) | 0)] = 1;
    }
    // nối nét gần nhau (giãn 1 ô)
    const md = new Uint8Array(m.length);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      if (!m[y * sw + x]) continue;
      for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) { const yy = y + j, xx = x + k; if (yy >= 0 && yy < sh && xx >= 0 && xx < sw) md[yy * sw + xx] = 1; }
    }
    // xét riêng từng dải 4,5% sát mỗi mép: khối nằm trong dải mà không lấn tới mép trong của dải
    // (không nối vào nội dung trang) -> mẩu chữ trang bên cạnh, mép sách, bóng -> xóa
    const bx = Math.max(2, Math.ceil(sw * 0.045)), by = Math.max(2, Math.ceil(sh * 0.045));
    const ox = Math.max(1, Math.round(sw * 0.012)), oy = Math.max(1, Math.round(sh * 0.012)); // phải sát mép ngoài
    const kill = new Uint8Array(md.length), lab = new Int32Array(md.length), stack = new Int32Array(md.length), comp = [];
    // mép trên/dưới trước (đường kẻ, vệt đen ngang), rồi mới tới mép trái/phải (bỏ phần góc đã xét)
    const bands = [[0, 0, sw, by, 'y1'], [0, sh - by, sw, sh, 'y0'], [0, by, bx, sh - by, 'x1'], [sw - bx, by, sw, sh - by, 'x0']];
    for (const [X0, Y0, X1, Y1, inner] of bands) {
      lab.fill(0);
      for (let i = 0; i < md.length; i++) if (kill[i]) md[i] = 0;
      for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
        const s0 = y * sw + x;
        if (!md[s0] || lab[s0]) continue;
        let sp = 0, touch = false, outer = false; comp.length = 0;
        stack[sp++] = s0; lab[s0] = 1;
        while (sp) {
          const c = stack[--sp], cx = c % sw, cy = (c / sw) | 0; comp.push(c);
          if ((inner === 'x1' && cx === X1 - 1) || (inner === 'x0' && cx === X0) || (inner === 'y1' && cy === Y1 - 1) || (inner === 'y0' && cy === Y0)) touch = true;
          if ((inner === 'x1' && cx <= ox) || (inner === 'x0' && cx >= sw - 1 - ox) || (inner === 'y1' && cy <= oy) || (inner === 'y0' && cy >= sh - 1 - oy)) outer = true;
          const nb = [cx > X0 ? c - 1 : -1, cx < X1 - 1 ? c + 1 : -1, cy > Y0 ? c - sw : -1, cy < Y1 - 1 ? c + sw : -1];
          for (const q of nb) if (q >= 0 && md[q] && !lab[q]) { lab[q] = 1; stack[sp++] = q; }
        }
        if (!touch && outer) for (const c of comp) kill[c] = 1;
      }
    }
    for (let y = 0; y < h; y++) {
      const ry = ((y / S) | 0) * sw;
      for (let x = 0; x < w; x++) {
        if (kill[ry + ((x / S) | 0)]) { const q = (y * w + x) << 2; p[q] = p[q + 1] = p[q + 2] = 255; }
      }
    }
  }

  // ---------- Làm nét CCCD / thẻ (kiểu CamScanner: sáng, trắng, màu tươi, chữ đanh; ảnh chân dung vẫn tự nhiên) ----------
  function applyCard(d, w, h) {
    const n = w * h, p = new Uint8ClampedArray(d);
    // điểm đen / trắng từng kênh theo phân vị (bỏ 0,5% tối nhất, 1,5% sáng nhất) -> cân bằng trắng + kéo giãn
    const hs = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    let cnt = 0;
    const mx = Math.round(w * 0.04), my = Math.round(h * 0.04); // bỏ mép thẻ (bóng, viền)
    for (let y = my; y < h - my; y += 2) for (let x = mx; x < w - mx; x += 2) { const q = (y * w + x) * 4; hs[0][p[q]]++; hs[1][p[q + 1]]++; hs[2][p[q + 2]]++; cnt++; }
    const pct = (hh, f) => { let s = 0; for (let v = 0; v < 256; v++) { s += hh[v]; if (s >= cnt * f) return v; } return 255; };
    const lo = hs.map((hh) => pct(hh, 0.005)), hi = hs.map((hh) => pct(hh, 0.985));
    const loM = Math.min(...lo); // điểm đen chung -> không lệch màu vùng tối
    const luts = hi.map((wv) => {
      const t = new Uint8Array(256), span = Math.max(40, wv - loM);
      for (let v = 0; v < 256; v++) {
        let u = (v - loM) / span; u = u < 0 ? 0 : u > 1 ? 1 : u;
        u = Math.pow(u, 0.92);                              // sáng lên một chút
        u = u < 0.5 ? 2 * u * u * 0.35 + u * 0.65 : u;     // tối sâu hơn chút ở chữ (tương phản)
        t[v] = Math.round(255 * Math.min(1, u * 1.02));
      }
      return t;
    });
    for (let i = 0; i < n; i++) {
      const q = i * 4;
      let r = luts[0][p[q]], g = luts[1][p[q + 1]], b = luts[2][p[q + 2]];
      const L = 0.299 * r + 0.587 * g + 0.114 * b, s = 1.22; // màu tươi hơn
      p[q] = L + (r - L) * s; p[q + 1] = L + (g - L) * s; p[q + 2] = L + (b - L) * s; p[q + 3] = 255;
    }
    sharpen3(p, w, h, Math.max(w, h) > 1400 ? 1.3 : 0.9);
    return p;
  }

  // ---------- LÀM PHẲNG trang cong (sách mở, giấy cong vênh) ----------
  // Chia vùng chữ thành các dải dọc, đo độ lệch dọc của dòng chữ giữa 2 dải cạnh nhau, cộng dồn từ giữa ra
  // -> đường cong bậc 2 theo x cho từng băng ngang, nội suy theo y -> kéo các dòng chữ thẳng lại.
  // Trang vốn phẳng thì trả lại nguyên ảnh.
  function fBlur(src, w, h, r) {
    const tmp = new Float32Array(src.length), out = new Float32Array(src.length), win = 2 * r + 1;
    for (let y = 0; y < h; y++) { let acc = 0; const row = y * w;
      for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) { tmp[row + x] = acc / win; acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < w; x++) { let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) { out[y * w + x] = acc / win; acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
    return out;
  }
  function solve3(M, b) {
    const a = M.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < 3; c++) {
      let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
      if (Math.abs(a[p][c]) < 1e-9) return null;
      [a[c], a[p]] = [a[p], a[c]];
      for (let r = 0; r < 3; r++) if (r !== c) { const k = a[r][c] / a[c][c]; for (let j = c; j < 4; j++) a[r][j] -= k * a[c][j]; }
    }
    return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
  }
  function flatten(d, W2, H2) {
    // ảnh nhỏ ~760px để phân tích
    const A = 760, k = Math.min(1, A / Math.max(W2, H2));
    const w = Math.max(8, Math.round(W2 * k)), h = Math.max(8, Math.round(H2 * k));
    const g = new Float32Array(w * h), ch = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const sy0 = Math.floor(y * H2 / h), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * H2 / h));
      for (let x = 0; x < w; x++) {
        const sx0 = Math.floor(x * W2 / w), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * W2 / w));
        let r = 0, gg = 0, b = 0, n = 0;
        for (let yy = sy0; yy < sy1; yy += 2) for (let xx = sx0; xx < sx1; xx += 2) { const p = (yy * W2 + xx) * 4; r += d[p]; gg += d[p + 1]; b += d[p + 2]; n++; }
        r /= n; gg /= n; b /= n;
        g[y * w + x] = 0.299 * r + 0.587 * gg + 0.114 * b;
        ch[y * w + x] = Math.max(r, gg, b) - Math.min(r, gg, b);
      }
    }
    // nét chữ: tối rõ so với nền giấy sáng, ít màu xung quanh
    const rr = Math.max(4, Math.round(Math.max(w, h) / 40));
    const bg = fBlur(fBlur(g, w, h, rr), w, h, rr), bgc = fBlur(fBlur(ch, w, h, rr), w, h, rr);
    const ink = new Uint8Array(w * h);
    for (let i = 0; i < ink.length; i++) {
      if (!(bg[i] > 110 && g[i] < bg[i] * 0.8 && bg[i] - g[i] > 20)) continue;
      if (bgc[i] > 42 || (ch[i] > 70 && g[i] > 80)) continue;
      ink[i] = 1;
    }
    const colSum = new Float32Array(w), rowSum = new Float32Array(h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = ink[y * w + x]; colSum[x] += v; rowSum[y] += v; }
    const firstLast = (arr, thr) => { let a = 0, b = arr.length - 1; while (a < b && arr[a] < thr) a++; while (b > a && arr[b] < thr) b--; return [a, b]; };
    const [tx0, tx1] = firstLast(colSum, h * 0.01), [ty0, ty1] = firstLast(rowSum, w * 0.01);
    if (tx1 - tx0 < w * 0.4 || ty1 - ty0 < h * 0.3) return null;
    const NS = 12, NB = 4, sw = (tx1 - tx0) / NS;
    const P = [];
    for (let s = 0; s < NS; s++) {
      const a = Math.round(tx0 + s * sw), b = Math.round(tx0 + (s + 1) * sw), pr = new Float32Array(h);
      for (let y = 0; y < h; y++) { let t = 0; for (let x = a; x < b; x++) t += ink[y * w + x]; pr[y] = t; }
      P.push(fBlur(pr, h, 1, 1));
    }
    // khoảng cách dòng (tự tương quan)
    const tot = new Float32Array(h); for (const pr of P) for (let y = 0; y < h; y++) tot[y] += pr[y];
    let mean = 0; for (let y = ty0; y <= ty1; y++) mean += tot[y]; mean /= (ty1 - ty0 + 1);
    let bestLag = 0, bestAc = 0, prevAc = Infinity, descending = true;
    for (let lag = 4; lag < (ty1 - ty0) / 3; lag++) {
      let ac = 0; for (let y = ty0; y + lag <= ty1; y++) ac += (tot[y] - mean) * (tot[y + lag] - mean);
      if (descending) { if (ac > prevAc) descending = false; prevAc = ac; continue; }
      if (ac > bestAc) { bestAc = ac; bestLag = lag; } else if (bestLag && ac < bestAc * 0.7) break;
    }
    if (!bestLag) return null;
    const maxShift = Math.max(1, Math.round(bestLag * 0.4)), bandH = (ty1 - ty0) / NB;
    const bandC = [], fits = [];
    for (let bnd = 0; bnd < NB; bnd++) {
      const ya = Math.round(ty0 + bnd * bandH), yb = Math.round(ty0 + (bnd + 1) * bandH);
      bandC.push((ya + yb) / 2);
      const step = [], conf = [];
      for (let s = 0; s < NS - 1; s++) {
        let bd = 0, bv = -1, n0 = 0, n1 = 0;
        for (let y = ya; y < yb; y++) { n0 += P[s][y] * P[s][y]; n1 += P[s + 1][y] * P[s + 1][y]; }
        for (let dd = -maxShift; dd <= maxShift; dd++) {
          let v = 0; for (let y = ya; y < yb; y++) { const yy = y + dd; if (yy >= 0 && yy < h) v += P[s][y] * P[s + 1][yy]; }
          if (v > bv) { bv = v; bd = dd; }
        }
        const c = n0 && n1 ? bv / Math.sqrt(n0 * n1) : 0;
        step.push(c > 0.35 ? bd : 0); conf.push(c > 0.35 ? c : 0);
      }
      const mid = NS >> 1, D = new Float32Array(NS), Wt = new Float32Array(NS);
      Wt[mid] = 1;
      for (let s = mid; s < NS - 1; s++) { D[s + 1] = D[s] + step[s]; Wt[s + 1] = conf[s]; }
      for (let s = mid - 1; s >= 0; s--) { D[s] = D[s + 1] - step[s]; Wt[s] = conf[s]; }
      const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Y = [0, 0, 0];
      for (let s = 0; s < NS; s++) {
        const t = ((tx0 + (s + 0.5) * sw) - w / 2) / (w / 2), v = [1, t, t * t], wt = Wt[s];
        for (let i = 0; i < 3; i++) { Y[i] += wt * v[i] * D[s]; for (let j = 0; j < 3; j++) S[i][j] += wt * v[i] * v[j]; }
      }
      fits.push(solve3(S, Y) || [0, 0, 0]);
    }
    let maxD = 0;
    for (const f of fits) for (const t of [-1, -0.5, 0, 0.5, 1]) maxD = Math.max(maxD, Math.abs(f[1] * t + f[2] * t * t));
    if (maxD < 1.2) return null; // trang vốn đã phẳng
    const f = W2 / w, lim = H2 * 0.06;
    const Db = fits.map((c) => {
      const arr = new Float32Array(W2);
      for (let x = 0; x < W2; x++) { const t = (x / f - w / 2) / (w / 2); const v = (c[1] * t + c[2] * t * t) * f; arr[x] = Math.max(-lim, Math.min(lim, v)); }
      return arr;
    });
    const o = new Uint8ClampedArray(W2 * H2 * 4), off = new Float32Array(W2), row = W2 * 4;
    let i = 0;
    for (let y = 0; y < H2; y++) {
      const ya = y / f; let bi = 0;
      while (bi < NB - 2 && ya > bandC[bi + 1]) bi++;
      let t = (ya - bandC[bi]) / (bandC[bi + 1] - bandC[bi]); t = t < 0 ? 0 : t > 1 ? 1 : t;
      const A0 = Db[bi], A1 = Db[bi + 1];
      for (let x = 0; x < W2; x++) off[x] = A0[x] * (1 - t) + A1[x] * t;
      for (let x = 0; x < W2; x++, i += 4) {
        let sy = y + off[x]; if (sy < 0) sy = 0; else if (sy > H2 - 1.001) sy = H2 - 1.001;
        const iy = sy | 0, fy = sy - iy, p = (iy * W2 + x) << 2, p2 = Math.min(p + row, d.length - 4);
        o[i] = d[p] * (1 - fy) + d[p2] * fy;
        o[i + 1] = d[p + 1] * (1 - fy) + d[p2 + 1] * fy;
        o[i + 2] = d[p + 2] * (1 - fy) + d[p2 + 2] * fy;
        o[i + 3] = 255;
      }
    }
    return o;
  }

  /** filter id: 'document' (Làm nét) | 'original'  (còn giữ 'bw', 'gray', 'classic' cho tương thích) */
  function applyFilter(d, w, h, filter) {
    const f = String(filter || 'document');
    if (f === 'original') return d;
    if (f === 'gray') return applyGray(d);
    if (f === 'classic') return applyDocument(d, w, h);
    if (f === 'card') return applyCard(d, w, h);
    if (f === 'magic2') return applyMagic(d, w, h);
    if (f === 'bw' || f.startsWith('bw:')) return applyBlackWhite(d, w, h, f.startsWith('bw:') ? +f.slice(3) : 50);
    return applyDocV14(d, w, h);
  }

  root.Detector = { flatten, detectQuad, refine, plausibility, isFullBleed, pickBest, scaleQuad, warp, warpSize, applyFilter, polyArea, orderCorners };
})(typeof self !== 'undefined' ? self : globalThis);
