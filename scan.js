/* Share Chair — phone scanner.
 * A port of tools/capture_warp.py + tools/extract_pieces.py (exhibit PC version) to OpenCV.js,
 * so the whole scan runs in the visitor's phone. Same template, same drawing rules:
 *   black outline = cut line · colour outside the line is cut away · lines inside = engraving ·
 *   a closed loop with an X = through-hole · an empty leg frame = a plain leg.
 * Coordinates: paper px at PPM px/mm, real mm = paper mm * layout.scale (1:10).
 */
(function (root) {
'use strict';
const PPM = 10.0;
const ROI_PAD_MM = 0.6;
const FRAME_STRIP_PX = 18;
const GAP_CLOSE_MM = 6.0, BRIDGE_INK_MM = 2.5, STROKE_MODE_USED = 0.5, STROKE_LINEISH = 1.6;
const STROKE_MIN_W_MM = 3.0, HOLE_EDGE_MM = 0.35, DEFAULT_SEAT_MM = 380.0, DEFAULT_LEG_MM = [40.0, 430.0];
const SPILL_REACH_MM = 5.0, MAX_POLY_PTS = 600;
const OPT = { max_gap_mm: 8.0, min_area_mm2: 2.0, smooth_px: 2.5, simplify_mm: 0.6 };
let cv = root.cv;

// ------------------------------------------------------------------ small helpers
function R(v) { return Math.round(v); }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function sum(m) { let s = 0; for (let i = 0; i < m.length; i++) s += m[i] ? 1 : 0; return s; }
function and(a, b) { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] && b[i] ? 1 : 0; return o; }
function or(a, b) { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] || b[i] ? 1 : 0; return o; }
function andNot(a, b) { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] && !b[i] ? 1 : 0; return o; }
function any(m) { for (let i = 0; i < m.length; i++) if (m[i]) return true; return false; }
function zeros(n) { return new Uint8Array(n); }
function median(arr) { if (!arr.length) return 0; const a = Float64Array.from(arr).sort(); const k = a.length >> 1; return a.length % 2 ? a[k] : 0.5 * (a[k - 1] + a[k]); }
function percentile(arr, p) { if (!arr.length) return 0; const a = Float64Array.from(arr).sort(); const i = (a.length - 1) * p / 100; const lo = Math.floor(i), hi = Math.ceil(i); return a[lo] + (a[hi] - a[lo]) * (i - lo); }

// ---- OpenCV bridges (masks are Uint8Array 0/1, w*h)
function mat8(m, w, h, scale) {
  const M = new cv.Mat(h, w, cv.CV_8UC1);
  if (scale) { const d = M.data; for (let i = 0; i < m.length; i++) d[i] = m[i] ? 255 : 0; } else M.data.set(m);
  return M;
}
function unmat8(M, bin) { const d = M.data, o = new Uint8Array(d.length); if (bin) for (let i = 0; i < d.length; i++) o[i] = d[i] > 0 ? 1 : 0; else o.set(d); M.delete(); return o; }
function matF(a, w, h) { const M = new cv.Mat(h, w, cv.CV_32FC1); M.data32F.set(a); return M; }
function unmatF(M) { const o = new Float32Array(M.data32F); M.delete(); return o; }
const _kern = {};
function disk(r) { r = Math.max(1, R(r)); if (!_kern['d' + r]) _kern['d' + r] = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1)); return _kern['d' + r]; }
function box3() { if (!_kern.b3) _kern.b3 = cv.Mat.ones(3, 3, cv.CV_8U); return _kern.b3; }
function morph(m, w, h, op, k) {
  const S = mat8(m, w, h), D = new cv.Mat();
  const anchor = new cv.Point(-1, -1);
  if (op === 'dilate') cv.dilate(S, D, k, anchor, 1, cv.BORDER_CONSTANT, cv.morphologyDefaultBorderValue());
  else if (op === 'erode') cv.erode(S, D, k, anchor, 1, cv.BORDER_CONSTANT, cv.morphologyDefaultBorderValue());
  else cv.morphologyEx(S, D, { open: cv.MORPH_OPEN, close: cv.MORPH_CLOSE }[op], k, anchor, 1, cv.BORDER_CONSTANT, cv.morphologyDefaultBorderValue());
  S.delete(); return unmat8(D, true);
}
const dilate = (m, w, h, k) => morph(m, w, h, 'dilate', k);
const erode = (m, w, h, k) => morph(m, w, h, 'erode', k);
function cc(m, w, h, conn) {
  const S = mat8(m, w, h), L = new cv.Mat(), St = new cv.Mat(), C = new cv.Mat();
  const n = cv.connectedComponentsWithStats(S, L, St, C, conn || 8, cv.CV_32S);
  const out = { n, lab: new Int32Array(L.data32S), st: new Int32Array(St.data32S) };
  S.delete(); L.delete(); St.delete(); C.delete();
  out.area = i => out.st[i * 5 + 4];
  return out;
}
function distT(m, w, h) {                       // distance to nearest 0 (like cv2.distanceTransform)
  const S = mat8(m, w, h), D = new cv.Mat();
  cv.distanceTransform(S, D, cv.DIST_L2, 3); S.delete(); return unmatF(D);
}
function innerDist(m, w, h) {                   // outside the image counts as outside
  const W = w + 2, H = h + 2, p = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p[(y + 1) * W + x + 1] = m[y * w + x] ? 1 : 0;
  const d = distT(p, W, H), o = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = d[(y + 1) * W + x + 1];
  return o;
}
function flood(barrier, w, h, conn8) {        // reachable from outside the image through non-barrier
  const W = w + 2, H = h + 2, vis = new Uint8Array(W * H), bar = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bar[(y + 1) * W + x + 1] = barrier[y * w + x] ? 1 : 0;
  const st = new Int32Array(W * H); let sp = 0; st[sp++] = 0; vis[0] = 1;
  const nb = conn8 ? [-1, 1, -W, W, -W - 1, -W + 1, W - 1, W + 1] : [-1, 1, -W, W];
  while (sp) {
    const i = st[--sp], x = i % W;
    for (const d of nb) {
      const j = i + d; if (j < 0 || j >= W * H) continue;
      const xj = j % W; if (Math.abs(xj - x) > 1) continue;
      if (!vis[j] && !bar[j]) { vis[j] = 1; st[sp++] = j; }
    }
  }
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = vis[(y + 1) * W + x + 1];
  return o;
}
function fillHoles(m, w, h) { const out = flood(m, w, h, true); const o = new Uint8Array(w * h); for (let i = 0; i < o.length; i++) o[i] = out[i] ? 0 : 1; return o; }
function outsideOf(barrier, w, h) { return flood(barrier, w, h, false); }
function removeSmall(m, w, h, minPx, conn) {
  const c = cc(m, w, h, conn || 8); if (c.n <= 1) return Uint8Array.from(m, v => v ? 1 : 0);
  const keep = new Uint8Array(c.n); for (let i = 1; i < c.n; i++) keep[i] = c.area(i) >= minPx ? 1 : 0;
  const o = new Uint8Array(m.length); for (let i = 0; i < o.length; i++) o[i] = keep[c.lab[i]]; return o;
}
function gauss(a, w, h, sig) { const S = matF(a, w, h), D = new cv.Mat(); cv.GaussianBlur(S, D, new cv.Size(0, 0), sig, sig, cv.BORDER_DEFAULT); S.delete(); return unmatF(D); }
function bbox(m, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1];
}
function crop2(a, w, h, x0, y0, x1, y1, ch) {
  ch = ch || 1; const W = x1 - x0, H = y1 - y0, o = new a.constructor(W * H * ch);
  for (let y = 0; y < H; y++) o.set(a.subarray(((y + y0) * w + x0) * ch, ((y + y0) * w + x1) * ch), y * W * ch);
  return o;
}
function neighbours(sk, w, h) {               // 8-neighbour count of each skeleton pixel
  const nb = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!sk[i]) continue; let c = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue; const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < w && Y < h && sk[Y * w + X]) c++;
    }
    nb[i] = c;
  }
  return nb;
}
// junction = 3+ separate branches around the pixel (crossing number), so the staircase steps a
// thinned diagonal line has do not count (a plain neighbour count would mark them all)
function junctions(sk, w, h) {
  const o = new Uint8Array(w * h), P = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : sk[y * w + x];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!sk[y * w + x]) continue;
    const r = [P(x, y - 1), P(x + 1, y - 1), P(x + 1, y), P(x + 1, y + 1), P(x, y + 1), P(x - 1, y + 1), P(x - 1, y), P(x - 1, y - 1)];
    let t = 0; for (let k = 0; k < 8; k++) if (!r[k] && r[(k + 1) % 8]) t++;
    if (t >= 3) o[y * w + x] = 1;
  }
  return o;
}
// Zhang–Suen thinning (stands in for skimage.morphology.skeletonize)
function skeletonize(m, w, h) {
  const a = new Uint8Array(w * h); for (let i = 0; i < a.length; i++) a[i] = m[i] ? 1 : 0;
  const del = []; let changed = true;
  const P = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : a[y * w + x];
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      del.length = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (!a[y * w + x]) continue;
        const p2 = P(x, y - 1), p3 = P(x + 1, y - 1), p4 = P(x + 1, y), p5 = P(x + 1, y + 1), p6 = P(x, y + 1), p7 = P(x - 1, y + 1), p8 = P(x - 1, y), p9 = P(x - 1, y - 1);
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9; if (B < 2 || B > 6) continue;
        const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2]; let A = 0; for (let k = 0; k < 8; k++) if (!seq[k] && seq[k + 1]) A++;
        if (A !== 1) continue;
        if (step === 0) { if (p2 * p4 * p6 || p4 * p6 * p8) continue; } else { if (p2 * p4 * p8 || p2 * p6 * p8) continue; }
        del.push(y * w + x);
      }
      if (del.length) { changed = true; for (const i of del) a[i] = 0; }
    }
  }
  return a;
}
function drawLine(m, w, h, x0, y0, x1, y1, thick) {
  const M = mat8(m, w, h); cv.line(M, new cv.Point(x0, y0), new cv.Point(x1, y1), new cv.Scalar(1), thick || 3); return unmat8(M, true);
}

// ------------------------------------------------------------------ lighting
function rgbFromMat(M) {                      // RGBA/RGB Mat -> RGB Uint8Array
  const w = M.cols, h = M.rows, c = M.channels(), d = M.data, o = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < w * h; i++, j += c) { o[i * 3] = d[j]; o[i * 3 + 1] = d[j + 1]; o[i * 3 + 2] = d[j + 2]; }
  return o;
}
function matRGB(a, w, h) { const M = new cv.Mat(h, w, cv.CV_8UC3); M.data.set(a); return M; }
function cvt(a, w, h, code, outCh) { const S = matRGB(a, w, h), D = new cv.Mat(); cv.cvtColor(S, D, code); S.delete(); const o = new Uint8Array(D.data); D.delete(); return o; }

// normalise light: divide by a smooth estimate of the paper white (only paper pixels count)
function normalizeLight(rgb, w, h, frac, sigma, ref, satMax, erodeK) {
  const sw = Math.max(8, Math.floor(w / frac)), shh = Math.max(8, Math.floor(h / frac));
  const S = matRGB(rgb, w, h), small = new cv.Mat(); cv.resize(S, small, new cv.Size(sw, shh), 0, 0, cv.INTER_AREA); S.delete();
  const sm = new Uint8Array(small.data); small.delete();
  const gray = cvt(sm, sw, shh, cv.COLOR_RGB2GRAY), hsv = cvt(sm, sw, shh, cv.COLOR_RGB2HSV);
  const r0 = Math.max(percentile(gray, ref), 1);
  let paper = new Uint8Array(sw * shh);
  for (let i = 0; i < paper.length; i++) paper[i] = gray[i] > (ref === 90 ? 0.6 : 0.72) * r0 && hsv[i * 3 + 1] < satMax ? 1 : 0;
  paper = erode(paper, sw, shh, erodeK);
  const n = sw * shh, pf = new Float32Array(n); let cnt = 0; const glob = [0, 0, 0];
  for (let i = 0; i < n; i++) { pf[i] = paper[i]; if (paper[i]) { cnt++; for (let c = 0; c < 3; c++) glob[c] += sm[i * 3 + c]; } }
  if (cnt < 50) { for (let c = 0; c < 3; c++) { const v = []; for (let i = 0; i < n; i++) v.push(sm[i * 3 + c]); glob[c] = percentile(v, 90); } }
  else for (let c = 0; c < 3; c++) glob[c] /= cnt;
  const den = gauss(pf, sw, shh, sigma);
  const bgS = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = sm[i * 3 + c] * pf[i];
    const num = gauss(f, sw, shh, sigma);
    for (let i = 0; i < n; i++) bgS[i * 3 + c] = den[i] < 0.02 ? glob[c] : num[i] / Math.max(den[i], 1e-4);
  }
  const B = new cv.Mat(shh, sw, cv.CV_32FC3); B.data32F.set(bgS); const Bb = new cv.Mat();
  cv.resize(B, Bb, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR); B.delete();
  const bg = Bb.data32F, o = new Uint8Array(w * h * 3), lo = ref === 90 ? 20 : 1;
  for (let i = 0; i < o.length; i++) o[i] = clamp(rgb[i] / Math.max(bg[i], lo) * 245, 0, 255);
  Bb.delete(); return o;
}
// capture_warp.normalize_light (full res there; 1/4 res here: same blur scale, phones need speed)
const normalizeFlat = (rgb, w, h) => normalizeLight(rgb, w, h, 4, 15, 85, 45, box3());
// extract_pieces.normalize_illumination
const normalizeIllum = (rgb, w, h) => normalizeLight(rgb, w, h, 4, 25, 90, 40, box3());

// ------------------------------------------------------------------ features / ink
function colorFeatures(rgb, w, h) {
  const g = cvt(rgb, w, h, cv.COLOR_RGB2GRAY), lab = cvt(rgb, w, h, cv.COLOR_RGB2Lab);
  const n = w * h, dark = new Float32Array(n), chroma = new Float32Array(n), bh = new Float32Array(n);
  for (let i = 0; i < n; i++) { dark[i] = clamp(1 - g[i] / 245, 0, 1); chroma[i] = Math.hypot(lab[i * 3 + 1] - 128, lab[i * 3 + 2] - 128); }
  const G = new cv.Mat(h, w, cv.CV_8UC1); G.data.set(g); const D = new cv.Mat();
  cv.morphologyEx(G, D, cv.MORPH_BLACKHAT, disk(7)); G.delete();
  for (let i = 0; i < n; i++) bh[i] = D.data[i] / 245; D.delete();
  return { dark, chroma, bh, gray: g };
}
function inkAndFill(F, w, h, band) {
  const { dark, chroma, bh } = F, n = w * h;
  const strong = zeros(n), cand = zeros(n);
  for (let i = 0; i < n; i++) {
    const inkish = chroma[i] < 28 || dark[i] > 0.68;
    const s = (dark[i] > 0.55 && chroma[i] < 35) || (dark[i] > 0.75 && chroma[i] < 60) || (bh[i] > 0.3 && dark[i] > 0.42 && chroma[i] < 70 && inkish);
    let wk = (dark[i] > 0.25 && chroma[i] < 22) || (bh[i] > 0.2 && dark[i] > 0.25 && chroma[i] < 70 && inkish);
    if (band[i] && !s) wk = false;
    strong[i] = s ? 1 : 0; cand[i] = s || wk ? 1 : 0;
  }
  const c = cc(cand, w, h, 8); let ink = zeros(n), pencil = false;
  if (c.n > 1) {
    const hs = new Uint8Array(c.n); for (let i = 0; i < n; i++) if (strong[i]) hs[c.lab[i]] = 1; hs[0] = 0;
    const ns = sum(strong), nc = sum(cand);
    if (ns < 150 && nc > 400) { pencil = true; for (let i = 0; i < n; i++) { const l = c.lab[i]; ink[i] = l && c.area(l) >= 60 ? 1 : 0; } }
    else for (let i = 0; i < n; i++) { const l = c.lab[i]; ink[i] = hs[l] && c.area(l) >= 25 ? 1 : 0; }
  }
  ink = morph(ink, w, h, 'close', box3());
  let fill = zeros(n); for (let i = 0; i < n; i++) fill[i] = chroma[i] > 16 && dark[i] < 0.75 && !ink[i] ? 1 : 0;
  fill = morph(fill, w, h, 'open', box3()); fill = morph(fill, w, h, 'close', disk(3));
  for (let i = 0; i < n; i++) if (ink[i] || band[i]) fill[i] = 0;
  fill = removeSmall(fill, w, h, 60);
  return { ink, fill, pencil };
}
function strokeHalf(ink, w, h) {
  if (sum(ink) < 20) return 3.0;
  const sk = skeletonize(ink, w, h), dt = innerDist(ink, w, h), v = [];
  for (let i = 0; i < sk.length; i++) if (sk[i]) v.push(dt[i]);
  return clamp(v.length ? median(v) : 3, 1.5, 6);
}
function endpoints(sk, w, h) { const nb = neighbours(sk, w, h), e = []; for (let i = 0; i < sk.length; i++) if (sk[i] && nb[i] === 1) e.push(i); return { e, nb }; }

function bridgeGaps(ink, w, h, maxGap, local, spur) {
  local = local || 150; spur = spur || 12;
  const sk = skeletonize(ink, w, h); if (sum(sk) < 10) return [ink, 0];
  const { e: ends, nb } = endpoints(sk, w, h); if (ends.length > 60) return [ink, 0];
  const pts = []; for (let i = 0; i < sk.length; i++) if (sk[i]) pts.push(i);
  let out = ink, nbr = 0;
  for (const s of ends) {
    const dist = new Map([[s, 0]]), q = [s]; let junc = null, qi = 0;
    while (qi < q.length) {
      const p = q[qi++], d = dist.get(p); if (d >= local) continue; const px = p % w, py = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue; const X = px + dx, Y = py + dy; if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X; if (sk[j] && !dist.has(j)) { dist.set(j, d + 1); if (junc === null && nb[j] >= 3) junc = d + 1; q.push(j); }
      }
    }
    if (junc !== null && junc < spur) continue;
    const ex = s % w, ey = (s / w) | 0; let best = -1, bd = 1e9;
    for (const p of pts) { if (dist.has(p)) continue; const dd = Math.hypot(p % w - ex, ((p / w) | 0) - ey); if (dd <= maxGap && dd < bd) { bd = dd; best = p; } }
    if (best >= 0) { out = drawLine(out, w, h, ex, ey, best % w, (best / w) | 0, 3); nbr++; }
  }
  return [out, nbr];
}
function pairEndpoints(ink, w, h, maxD) {
  const sk = skeletonize(ink, w, h), { e } = endpoints(sk, w, h);
  if (e.length < 2 || e.length > 80) return [ink, 0];
  const nn = e.map((a, i) => { let b = -1, bd = 1e9; for (let j = 0; j < e.length; j++) if (j !== i) { const d = Math.hypot(e[j] % w - a % w, ((e[j] / w) | 0) - ((a / w) | 0)); if (d < bd) { bd = d; b = j; } } return [b, bd]; });
  let out = ink, n = 0;
  for (let a = 0; a < e.length; a++) { const [b, d] = nn[a]; if (b > a && nn[b][0] === a && d > 3 && d <= maxD) { out = drawLine(out, w, h, e[a] % w, (e[a] / w) | 0, e[b] % w, (e[b] / w) | 0, 3); n++; } }
  return [out, n];
}
function inkClosure(ink, w, h, r) {
  if (sum(ink) < 50) return null;
  const pad = Math.floor(r / 2) + 2, sw = Math.floor(w / 2), shh = Math.floor(h / 2);
  const S = mat8(ink, w, h, true), sm = new cv.Mat(); cv.resize(S, sm, new cv.Size(sw, shh), 0, 0, cv.INTER_AREA); S.delete();
  const W = sw + 2 * pad, H = shh + 2 * pad, p = new Uint8Array(W * H); let inkS = 0;
  for (let y = 0; y < shh; y++) for (let x = 0; x < sw; x++) { const v = sm.data[y * sw + x] > 40 ? 1 : 0; p[(y + pad) * W + x + pad] = v; inkS += v; }
  sm.delete();
  const cl = morph(p, W, H, 'close', disk(r / 2)), K = fillHoles(cl, W, H);
  const Kc = new Uint8Array(sw * shh); let ks = 0;
  for (let y = 0; y < shh; y++) for (let x = 0; x < sw; x++) { Kc[y * sw + x] = K[(y + pad) * W + x + pad]; ks += Kc[y * sw + x]; }
  if (ks <= 3 * inkS) return null;
  const M = mat8(Kc, sw, shh), D = new cv.Mat(); cv.resize(M, D, new cv.Size(w, h), 0, 0, cv.INTER_NEAREST); M.delete();
  return unmat8(D, true);
}

// ------------------------------------------------------------------ shape
function buildShape(ink, fill, w, h, half, minArea) {
  const n = w * h, barrier = or(ink, fill), O = outsideOf(barrier, w, h);
  const C = new Uint8Array(n); for (let i = 0; i < n; i++) C[i] = O[i] ? 0 : 1;
  const b = cc(C, w, h, 8); if (b.n <= 1) return null;
  const inner = new Float64Array(b.n); for (let i = 0; i < n; i++) if (C[i] && !ink[i]) inner[b.lab[i]]++;
  inner[0] = 0; let mb = 0; for (let i = 1; i < b.n; i++) if (inner[i] > inner[mb]) mb = i;
  if (inner[mb] < minArea) return null;
  const big = []; for (let i = 1; i < b.n; i++) if (i !== mb && inner[i] > 0.15 * inner[mb]) big.push(i);
  const blob = new Uint8Array(n); for (let i = 0; i < n; i++) blob[i] = b.lab[i] === mb ? 1 : 0;
  const nearBlobs = [];
  if (big.length) {
    const nb = new Uint8Array(n); for (let i = 0; i < n; i++) nb[i] = blob[i] ? 0 : 1;
    const dm = distT(nb, w, h);
    for (const k of big) { let mn = 1e9; for (let i = 0; i < n; i++) if (b.lab[i] === k && dm[i] < mn) mn = dm[i]; if (mn < 15 * PPM) nearBlobs.push(k); }
  }
  const interior = new Uint8Array(n); for (let i = 0; i < n; i++) interior[i] = C[i] && !ink[i] && blob[i] ? 1 : 0;
  const c = cc(interior, w, h, 4); let main = 0;
  for (let i = 1; i < c.n; i++) if (c.area(i) > (main ? c.area(main) : 0)) main = i;
  const Od = dilate(O, w, h, box3()), er = erode(interior, w, h, box3()), dti = distT(interior, w, h);
  const per = new Float64Array(c.n), touch = new Float64Array(c.n), thick = new Float64Array(c.n);
  for (let i = 0; i < n; i++) { const l = c.lab[i]; if (!l) continue; if (dti[i] > thick[l]) thick[l] = dti[i]; if (!er[i]) { per[l]++; if (Od[i]) touch[l]++; } }
  const keep = new Uint8Array(c.n), spill = new Uint8Array(c.n); keep[main] = 1;
  for (let i = 1; i < c.n; i++) {
    if (i === main || c.area(i) < 4) continue;
    const fo = touch[i] / Math.max(per[i], 1);
    if (fo > 0.2 && (c.area(i) < 0.5 * c.area(main) || thick[i] < 2 * PPM)) spill[i] = 1;
    else if (fo <= 0.2) keep[i] = 1; else spill[i] = 1;
  }
  let S0 = new Uint8Array(n), spillPx = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const l = c.lab[i]; if (!interior[i]) continue; S0[i] = keep[l]; spillPx[i] = spill[l] && fill[i] ? 1 : 0; }
  let K = inkClosure(ink, w, h, GAP_CLOSE_MM * PPM);
  if (K && sum(andNot(S0, K)) > 50) {
    const [inkB, nbr] = pairEndpoints(ink, w, h, 2 * GAP_CLOSE_MM * PPM);
    if (nbr) { const Kb = fillHoles(inkB, w, h); if (sum(Kb) >= 0.9 * sum(K)) K = Kb; }
  }
  if (K) {
    const Kd = dilate(K, w, h, box3()); let inter = and(S0, Kd), cut = andNot(S0, Kd);
    if (any(cut)) {
      const nk = new Uint8Array(n); for (let i = 0; i < n; i++) nk[i] = Kd[i] ? 0 : 1;
      const dK = distT(nk, w, h), lc = cc(cut, w, h, 8), reach = new Float64Array(lc.n);
      for (let i = 0; i < n; i++) if (lc.lab[i] && dK[i] > reach[lc.lab[i]]) reach[lc.lab[i]] = dK[i];
      for (let i = 0; i < n; i++) { const l = lc.lab[i]; if (l && reach[l] > SPILL_REACH_MM * PPM) { inter[i] = 1; cut[i] = 0; } }
    }
    if (sum(cut) > 50 && sum(inter) >= 0.8 * sum(S0)) {
      for (let i = 0; i < n; i++) if (cut[i] && fill[i]) spillPx[i] = 1;
      S0 = inter;
      const c2 = cc(S0, w, h, 4);
      if (c2.n > 2) {
        let tot = 0; for (let i = 1; i < c2.n; i++) tot += c2.area(i);
        const ok = new Uint8Array(c2.n); for (let i = 1; i < c2.n; i++) ok[i] = c2.area(i) >= Math.max(50, 0.002 * tot) ? 1 : 0;
        for (let i = 0; i < n; i++) if (S0[i] && !ok[c2.lab[i]]) { if (fill[i]) spillPx[i] = 1; S0[i] = 0; }
      }
    }
  }
  return { S0, spill: spillPx, blob, O, nBig: big.length, nearBlobs };
}

function completeShape(S0, ink, w, h, half, blob) {
  const n = w * h, r = Math.max(1, R(half));
  const S0d = dilate(S0, w, h, disk(r)); let S = new Uint8Array(n);
  for (let i = 0; i < n; i++) S[i] = S0[i] || (ink[i] && S0d[i]) ? 1 : 0;
  const Sx = fillHoles(S, w, h);
  const rt = Math.max(R(2.2 * half), 6);
  let thick = morph(ink, w, h, 'open', disk(rt)); thick = and(dilate(thick, w, h, box3()), ink);
  const thickExt = new Uint8Array(n);
  if (any(thick)) {
    const c = cc(thick, w, h, 8), near = dilate(Sx, w, h, disk(r + 2));
    const nsx = new Uint8Array(n); for (let i = 0; i < n; i++) nsx[i] = Sx[i] ? 0 : 1; const dsx = distT(nsx, w, h);
    const nr = new Uint8Array(c.n), bl = new Uint8Array(c.n), out = new Float64Array(c.n), pr = new Float64Array(c.n);
    for (let i = 0; i < n; i++) { const l = c.lab[i]; if (!l) continue; if (near[i]) nr[l] = 1; if (blob[i]) bl[l] = 1; if (!Sx[i]) out[l]++; if (dsx[i] > pr[l]) pr[l] = dsx[i]; }
    const okc = new Uint8Array(c.n);
    for (let l = 1; l < c.n; l++) okc[l] = nr[l] && bl[l] && out[l] > Math.max(200, 4 * rt * rt) && pr[l] >= Math.max(2 * rt, 1.5 * PPM) ? 1 : 0;
    for (let i = 0; i < n; i++) if (okc[c.lab[i]]) thickExt[i] = 1;
  }
  if (any(thickExt)) {
    const a = dilate(thickExt, w, h, disk(rt)), b2 = dilate(Sx, w, h, disk(rt));
    for (let i = 0; i < n; i++) S[i] = Sx[i] || thickExt[i] || (ink[i] && a[i] && b2[i]) ? 1 : 0;
  } else S = Sx;
  S = morph(S, w, h, 'close', box3()); S = morph(S, w, h, 'open', box3()); S = fillHoles(S, w, h);
  const c = cc(S, w, h, 8);
  if (c.n > 2) {
    let big = 1; for (let i = 2; i < c.n; i++) if (c.area(i) > c.area(big)) big = i;
    const whole = Uint8Array.from(S); S = new Uint8Array(n); for (let i = 0; i < n; i++) S[i] = c.lab[i] === big ? 1 : 0;
    let nParts = 0; for (let i = 1; i < c.n; i++) if (c.area(i) >= 0.05 * c.area(big)) nParts++;
    if (nParts > 1) {
      const Rr = Math.max(R(2 * half + 3), R(BRIDGE_INK_MM * PPM)), near = dilate(whole, w, h, disk(Rr));
      const br = new Uint8Array(n); for (let i = 0; i < n; i++) br[i] = whole[i] || (ink[i] && near[i]) ? 1 : 0;
      const bridge = fillHoles(br, w, h), lb = cc(bridge, w, h, 8);
      let k = 0; for (let i = 0; i < n; i++) if (c.lab[i] === big) { k = lb.lab[i]; break; }
      let joined = new Uint8Array(n); for (let i = 0; i < n; i++) joined[i] = lb.lab[i] === k && (whole[i] || ink[i]) ? 1 : 0;
      joined = fillHoles(morph(joined, w, h, 'open', box3()), w, h);
      const parts = new Set(); for (let i = 0; i < n; i++) if (joined[i] && c.lab[i]) parts.add(c.lab[i]);
      if (parts.size > 1 && sum(joined) > sum(S)) {
        const c2 = cc(joined, w, h, 8);
        if (c2.n > 1) { let bb = 1; for (let i = 2; i < c2.n; i++) if (c2.area(i) > c2.area(bb)) bb = i; for (let i = 0; i < n; i++) S[i] = c2.lab[i] === bb ? 1 : 0; }
      }
    }
  }
  return [S, and(thickExt, S)];
}

function strokeShape(ink, fill, w, h, half) {
  const m = removeSmall(or(ink, fill), w, h, 40); if (sum(m) < 150) return null;
  const r = Math.max(1, R(STROKE_MIN_W_MM * PPM / 2 - half));
  const S = fillHoles(dilate(m, w, h, disk(r)), w, h); let last = null;
  for (const j of [0, 1.5, 3.0, 4.5]) {
    const T = j === 0 ? S : fillHoles(morph(S, w, h, 'close', disk(j * PPM)), w, h);
    const c = cc(T, w, h, 8); last = c; if (c.n <= 2) return T;
  }
  let b = 1; for (let i = 2; i < last.n; i++) if (last.area(i) > last.area(b)) b = i;
  const o = new Uint8Array(w * h); for (let i = 0; i < o.length; i++) o[i] = last.lab[i] === b ? 1 : 0; return o;
}

function hullOf(m, w, h) {
  const pts = []; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) pts.push(x, y);
  const S = new Uint8Array(w * h); if (pts.length < 6) return S;
  const P = cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, pts), Hm = new cv.Mat(); cv.convexHull(P, Hm, false, true);
  const M = mat8(S, w, h), V = new cv.MatVector(); V.push_back(Hm); cv.fillPoly(M, V, new cv.Scalar(1));
  P.delete(); Hm.delete(); V.delete(); return unmat8(M, true);
}

// ---- through-holes: a closed loop with an X drawn in it
function pruneSpurs(sk, w, h, k) {
  let P = Uint8Array.from(sk);
  for (let it = 0; it < k; it++) { const nb = neighbours(P, w, h); let ch = false; for (let i = 0; i < P.length; i++) if (P[i] && nb[i] <= 1) { P[i] = 0; ch = true; } if (!ch) break; }
  return P;
}
// Is there an X centred in the region? junctions of the pruned skeleton, then count arms leaving a
// circle around the junction: 4 arms in two straight lines (not an axis-aligned +), or 3 + stubby.
function xMark(region, inner, w, h, half, small) {
  const core = erode(region, w, h, disk(small ? 2 * half + 2 : 2 * half + 3)), ink = and(inner, core);
  if (sum(ink) < (small ? 15 : 30)) return null;
  const bb = bbox(region, w, h), size = Math.min(bb[2] - bb[0], bb[3] - bb[1]);
  const armMin = Math.max(1.2 * PPM, 0.08 * size) * (small ? 0.5 : 1);
  const sk = skeletonize(ink, w, h), core_sk = pruneSpurs(sk, w, h, R(2 * half + 2)), jn = junctions(core_sk, w, h);
  const J = []; for (let i = 0; i < jn.length; i++) if (jn[i]) J.push(i);
  if (!J.length) return null;
  // group junction pixels
  const merge = Math.min(Math.max(4 * half + 6, 0.35 * Math.max(bb[2] - bb[0], bb[3] - bb[1])) / 2, 6 * PPM);
  // group junction pixels: connected after growing each by `merge` (union-find on distance)
  const par = J.map((_, i) => i), find = i => par[i] === i ? i : (par[i] = find(par[i]));
  for (let a = 0; a < J.length; a++) for (let b = a + 1; b < J.length; b++)
    if (Math.hypot(J[a] % w - J[b] % w, ((J[a] / w) | 0) - ((J[b] / w) | 0)) <= 2 * merge) par[find(a)] = find(b);
  const gmap = {}; J.forEach((j, i) => { const r = find(i); (gmap[r] = gmap[r] || []).push([j % w, (j / w) | 0]); });
  for (const px of Object.values(gmap)) {
    const mx = median(px.map(p => p[0])), my = median(px.map(p => p[1]));
    let near = px.filter(p => Math.hypot(p[0] - mx, p[1] - my) <= Math.max(3 * half, 6));
    if (near.length < Math.max(1, 0.3 * px.length)) near = px;       // narrow X: crossing spread along a line
    const cx = near.reduce((s, p) => s + p[0], 0) / near.length, cy = near.reduce((s, p) => s + p[1], 0) / near.length;
    const spread = Math.max(...near.map(p => Math.hypot(p[0] - cx, p[1] - cy)));
    const rc = spread + half + 2;
    // arms: skeleton components outside the circle that touch its rim
    const arms = new Uint8Array(w * h); for (let i = 0; i < sk.length; i++) if (sk[i] && Math.hypot(i % w - cx, ((i / w) | 0) - cy) > rc + 1) arms[i] = 1;
    const c = cc(arms, w, h, 8), touch = new Uint8Array(c.n), far = new Float64Array(c.n), fx = new Float64Array(c.n), fy = new Float64Array(c.n);
    for (let i = 0; i < arms.length; i++) { const l = c.lab[i]; if (!l) continue; const x = i % w, y = (i / w) | 0, d = Math.hypot(x - cx, y - cy); if (d <= rc + 4) touch[l] = 1; if (d > far[l]) { far[l] = d; fx[l] = x; fy[l] = y; } }
    const ang = [];
    for (let l = 1; l < c.n; l++) { if (!touch[l] || c.area(l) < 3) continue; if (far[l] < Math.max(rc + 1, 0.3 * armMin + half)) continue; ang.push(((Math.atan2(fy[l] - cy, fx[l] - cx) * 180 / Math.PI) + 360) % 360); }
    if (ang.length === 3) {                        // stubby X: two arms make a line, the third crosses it
      const a = ang.slice().sort((p, q) => p - q);
      for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) if (Math.abs(Math.abs(a[j] - a[i]) - 180) <= 35) {
        const k = 3 - i - j, lineA = a[i] % 180, d = Math.abs(((a[k] % 180) - lineA + 180) % 180); const dd = Math.min(d, 180 - d);
        if (dd > 25 && dd < 155) return [cx, cy];
      }
      continue;
    }
    if (ang.length !== 4) continue;
    ang.sort((p, q) => p - q);
    if (Math.abs(ang[2] - ang[0] - 180) > 25 || Math.abs(ang[3] - ang[1] - 180) > 25) continue;
    const l1 = (((ang[0] + ang[2] - 180) / 2) % 180 + 180) % 180, l2 = (((ang[1] + ang[3] - 180) / 2) % 180 + 180) % 180;
    let bt = Math.abs(l1 - l2) % 180; bt = Math.min(bt, 180 - bt); if (bt < 12) continue;
    const axis = a => Math.min(a % 90, 90 - a % 90); if (axis(l1) < 8 && axis(l2) < 8) continue;
    return [cx, cy];
  }
  return null;
}
function xSlot(region, inner, w, h, half) {      // long narrow loop with one small X in it
  const bb = bbox(region, w, h); if (!bb) return null; const W = bb[2] - bb[0], H = bb[3] - bb[1];
  if (Math.max(W, H) < 2.8 * Math.min(W, H)) return null;
  const core = erode(region, w, h, disk(R(2 * half + 2))); if (sum(core) < 40) return null;
  const ink = and(inner, core), c = cc(ink, w, h, 8), big = []; for (let i = 1; i < c.n; i++) if (c.area(i) >= 30) big.push(i);
  if (big.length !== 1) return null; const k = big[0], cw = c.st[k * 5 + 2], ch = c.st[k * 5 + 3];
  if (Math.max(cw, ch) > 2.6 * Math.min(cw, ch)) return null;
  const cb = bbox(core, w, h), across = Math.min(cb[2] - cb[0], cb[3] - cb[1]); if (Math.min(cw, ch) < 0.5 * across) return null;
  const comp = new Uint8Array(w * h); let sx = 0, sy = 0, cn = 0; for (let i = 0; i < comp.length; i++) if (c.lab[i] === k) { comp[i] = 1; sx += i % w; sy += (i / w) | 0; cn++; }
  const sk = skeletonize(comp, w, h), ns = sum(sk); if (ns < 8 || cn / ns > 3.4 * Math.max(half, 1)) return null;
  const jn = junctions(sk, w, h); let junc = false; for (let i = 0; i < sk.length; i++) if (jn[i]) { junc = true; break; }
  return junc ? [sx / cn, sy / cn] : null;
}
function manyMarks(region, inner, w, h, half) {  // tufted seat: several crosses in one loop = pattern
  const core = erode(region, w, h, disk(2 * half + 3)), c = cc(and(inner, core), w, h, 8);
  let k = 0; for (let i = 1; i < c.n; i++) if (c.area(i) >= 30) k++; return k >= 3;
}
function findHoles(S, ink, w, h, half) {
  const n = w * h, holes = [], din = innerDist(S, w, h), band = 2 * half + 3.5;
  let inner = new Uint8Array(n); for (let i = 0; i < n; i++) inner[i] = ink[i] && S[i] && din[i] > band ? 1 : 0;
  if (sum(inner) < 50) return holes;
  inner = morph(inner, w, h, 'close', disk(Math.max(1, Math.floor(half))));
  const cands = [], c = cc(inner, w, h, 8);
  for (let l = 1; l < c.n; l++) if (c.area(l) >= 40) {
    const m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = c.lab[i] === l ? 1 : 0;
    const f0 = fillHoles(m, w, h); cands.push(f0);
    // a loop drawn with a small gap (pen lifted just before closing): close up to ~2 mm
    const f1 = fillHoles(morph(m, w, h, 'close', disk(R(PPM))), w, h);
    if (sum(f1) > 1.05 * sum(f0)) cands.push(and(f1, S));
  }
  const inkd = dilate(ink, w, h, box3()), free = new Uint8Array(n); for (let i = 0; i < n; i++) free[i] = S[i] && !inner[i] && !inkd[i] ? 1 : 0;
  const f = cc(free, w, h, 4), sS = sum(S);
  if (f.n > 2) for (let l = 1; l < f.n; l++) { const a = f.area(l); if (a >= 700 && a < 0.6 * sS) { let m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = f.lab[i] === l ? 1 : 0; m = morph(m, w, h, 'close', disk(R(2 * half + 3))); cands.push(and(fillHoles(m, w, h), S)); } }
  const found = [];
  for (const Rg of cands) {
    const area = sum(Rg); if (area < 300) continue;
    let ii = 0, enc = 0; for (let i = 0; i < n; i++) if (Rg[i]) { if (inner[i]) ii++; else enc++; }
    if (ii > 0.6 * area) continue;
    const bb = bbox(Rg, w, h), small = Math.max(bb[2] - bb[0], bb[3] - bb[1]) <= 9 * PPM;
    let cpt = null;
    if (small) { cpt = xMark(Rg, inner, w, h, half, true); if (!cpt && enc >= 700) cpt = xMark(Rg, inner, w, h, half, false); }
    else if (enc < 700) continue; else cpt = xMark(Rg, inner, w, h, half, false);
    if (!cpt) cpt = xSlot(Rg, inner, w, h, half);
    if (cpt && manyMarks(Rg, inner, w, h, half)) cpt = null;
    if (cpt) found.push([area, cpt, Rg]);
  }
  found.sort((a, b) => a[0] - b[0]);
  const used = [];
  for (const [, [cx, cy], Rg] of found) {
    if (used.some(([ux, uy]) => Math.hypot(cx - ux, cy - uy) < 3 * half + 6)) continue;
    used.push([cx, cy]);
    const cut = erode(Rg, w, h, disk(Math.max(1, R(half)))); if (sum(cut) < 200) continue;
    let mn = 1e9; for (let i = 0; i < n; i++) if (cut[i] && din[i] < mn) mn = din[i];
    if (mn < HOLE_EDGE_MM * PPM) continue;
    if (holes.some(hm => { for (let i = 0; i < n; i++) if (hm[i] && cut[i]) return true; return false; })) continue;
    holes.push(cut);
  }
  return holes.slice(0, 16);
}

// ---- one frame
function analysePiece(rgb, w, h, band, strip) {
  const notes = []; let conf = 1;
  const minArea = R(OPT.min_area_mm2 * PPM * PPM), F = colorFeatures(rgb, w, h);
  let { ink, fill, pencil } = inkAndFill(F, w, h, band);
  if (strip) for (let i = 0; i < ink.length; i++) if (strip[i]) { ink[i] = 0; fill[i] = 0; }
  const res = { ink, fill, dark: F.dark, status: 'empty', notes };
  if (sum(ink) + sum(fill) < 80) { notes.push('ไม่มีเส้นวาด'); res.confidence = 0; return res; }
  if (pencil) { notes.push('เส้นจางมาก ความแม่นยำลดลง'); conf -= 0.2; }
  const half = sum(ink) > 20 ? strokeHalf(ink, w, h) : 3.0; let status = 'ok';
  let info = buildShape(ink, fill, w, h, half, minArea), used = 0, S = null, te = null;
  const usedOf = (Sm, inkM) => { const d = dilate(Sm, w, h, disk(half + 3)); let a = 0, t = 0; for (let i = 0; i < d.length; i++) if (ink[i]) { t++; if (d[i]) a++; } return a / Math.max(t, 1); };
  if (info) {
    [S, te] = completeShape(info.S0, ink, w, h, half, info.blob); used = usedOf(S);
    if (sum(ink) < Math.max(300, 0.03 * sum(fill))) used = 1;
  }
  if (sum(ink) > 60 && (!info || used < 0.55)) {
    const [inkB, nbr] = bridgeGaps(ink, w, h, R(OPT.max_gap_mm * PPM));
    if (nbr) {
      const ib = buildShape(inkB, fill, w, h, half, minArea);
      if (ib) {
        const [Sb, teb] = completeShape(ib.S0, inkB, w, h, half, ib.blob), ub = usedOf(Sb);
        if (!S || (ub > used + 0.1 && sum(Sb) > sum(S) * 1.2)) { info = ib; S = Sb; te = teb; used = ub; ink = inkB; notes.push('เส้นไม่บรรจบ ต่อให้อัตโนมัติ ' + nbr + ' จุด'); conf -= 0.25; }
      }
    }
  }
  let usedC = used, inkC = ink;
  if (S && any(ink)) {
    const ci = cc(ink, w, h, 8), nearS = dilate(S, w, h, disk(half + 3)), t = new Uint8Array(ci.n);
    for (let i = 0; i < ink.length; i++) if (ink[i] && nearS[i]) t[ci.lab[i]] = 1; t[0] = 0;
    inkC = new Uint8Array(ink.length); let a = 0, b = 0; for (let i = 0; i < ink.length; i++) { inkC[i] = t[ci.lab[i]]; if (inkC[i]) { b++; if (nearS[i]) a++; } }
    if (b) usedC = a / b;
  }
  let fS = 0; if (S) for (let i = 0; i < S.length; i++) if (S[i] && fill[i]) fS++;
  const lineish = usedC < 0.8 && (!S || (sum(S) < STROKE_LINEISH * sum(inkC) && fS < 0.3 * sum(S)));
  if (!info || !S || sum(S) < minArea || usedC < STROKE_MODE_USED || lineish) {
    const Sk = strokeShape(ink, fill, w, h, half);
    if (Sk && (!info || !info.nearBlobs.length || lineish)) {
      notes.push('เส้นไม่ปิดเป็นรูป ใช้ตัวเส้นเป็นชิ้นไม้');
      return Object.assign(res, { status: 'stroke', S: Sk, thickExt: zeros(ink.length), spill: zeros(ink.length), holes: [], half, confidence: Math.max(0.05, conf - 0.3) });
    }
  }
  if (!info || !S || sum(S) < minArea || used < 0.3) {
    const Sh = hullOf(or(ink, fill), w, h); notes.push('เส้นไม่ปิดเลย ใช้ขอบนอกสุดของเส้นแทน');
    return Object.assign(res, { status: sum(Sh) ? 'hull' : 'empty', S: Sh, thickExt: zeros(ink.length), spill: zeros(ink.length), holes: [], half, confidence: Math.max(0.05, conf - 0.5) });
  }
  if (info.nearBlobs.length) {
    const Sh = hullOf(or(ink, fill), w, h); notes.push('เส้นขาดเป็นหลายท่อน ใช้ขอบนอกสุดของเส้นทั้งหมด');
    return Object.assign(res, { status: 'hull', S: Sh, thickExt: zeros(ink.length), spill: zeros(ink.length), holes: [], half, confidence: Math.max(0.05, conf - 0.5) });
  }
  if (info.nBig) { notes.push('พบรูปแยกกัน ' + (info.nBig + 1) + ' รูป ใช้รูปที่ใหญ่ที่สุด'); status = 'multi'; conf -= 0.2; }
  const spill = andNot(info.spill, S);
  const holes = findHoles(S, ink, w, h, half);
  if (holes.length) notes.push('เจาะรูทะลุ ' + holes.length + ' รู');
  return Object.assign(res, { status, S, thickExt: te, spill, holes, half, confidence: Math.max(0.05, Math.min(1, conf)) });
}

function frameRegionShape(ink, w, h, rect, half) {
  const [x0, y0, x1, y1] = rect.map(R); if (sum(ink) < 100) return null;
  const inside = new Uint8Array(w * h); for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) inside[y * w + x] = 1;
  const bar = dilate(ink, w, h, disk(half + 1)), free = andNot(inside, bar), c = cc(free, w, h, 4);
  const total = sum(ink), ra = (x1 - x0) * (y1 - y0); let best = null, bu = 0;
  for (let l = 1; l < c.n; l++) {
    const a = c.area(l); if (a < 0.04 * ra || a > 0.85 * ra) continue;
    const reg = new Uint8Array(w * h); for (let i = 0; i < reg.length; i++) reg[i] = c.lab[i] === l ? 1 : 0;
    const near = dilate(reg, w, h, disk(2 * half + 4)); let u = 0; for (let i = 0; i < near.length; i++) if (ink[i] && near[i]) u++;
    if (u / total > bu) { bu = u / total; best = reg; }
  }
  if (!best || bu < 0.5) return null;
  return and(fillHoles(dilate(best, w, h, disk(half + 1)), w, h), inside);
}
function frameBand(w, h, fr, width) {
  width = width || 7; const M = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0));
  cv.rectangle(M, new cv.Point(R(fr[0]), R(fr[1])), new cv.Point(R(fr[2]), R(fr[3])), new cv.Scalar(1), 2 * width + 1);
  return unmat8(M, true);
}

// ---- polygon
function gauss1dWrap(a, sig) {
  const n = a.length, r = Math.ceil(3 * sig), k = []; let s = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-0.5 * i * i / (sig * sig)); k.push(v); s += v; }
  const o = new Float64Array(n); for (let i = 0; i < n; i++) { let t = 0; for (let j = -r; j <= r; j++) t += a[((i + j) % n + n) % n] * k[j + r]; o[i] = t / s; } return o;
}
function segIntersect(P) {
  const n = P.length; if (n < 4) return false;
  const cr = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  for (let i = 0; i < n; i++) { const a = P[i], b = P[(i + 1) % n];
    for (let j = i + 2; j < n; j++) { if (i === 0 && j === n - 1) continue; const c = P[j], d = P[(j + 1) % n];
      if (cr(c, d, a) * cr(c, d, b) < 0 && cr(a, b, c) * cr(a, b, d) < 0) return true; } }
  return false;
}
function signedArea(P) { let s = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; s += a[0] * b[1] - b[0] * a[1]; } return 0.5 * s; }
function maskToPolygon(m, w, h, sig, eps, maxPts) {
  maxPts = maxPts || MAX_POLY_PTS;
  const M = mat8(m, w, h), cs = new cv.MatVector(), hi = new cv.Mat();
  cv.findContours(M, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE); M.delete(); hi.delete();
  if (!cs.size()) { cs.delete(); return null; }
  let best = 0, ba = -1; for (let i = 0; i < cs.size(); i++) { const c = cs.get(i), a = cv.contourArea(c); if (a > ba) { ba = a; best = i; } c.delete(); }
  const C = cs.get(best), raw = []; for (let i = 0; i < C.rows; i++) raw.push([C.data32S[2 * i], C.data32S[2 * i + 1]]); C.delete(); cs.delete();
  const approx = (pts, e) => { const A = cv.matFromArray(pts.length, 1, cv.CV_32FC2, pts.flat()), D = new cv.Mat(); cv.approxPolyDP(A, D, e, true); const o = []; for (let i = 0; i < D.rows; i++) o.push([D.data32F[2 * i], D.data32F[2 * i + 1]]); A.delete(); D.delete(); return o; };
  const hull = () => { const A = cv.matFromArray(raw.length, 1, cv.CV_32FC2, raw.flat()), D = new cv.Mat(); cv.convexHull(A, D, false, true); const o = []; for (let i = 0; i < D.rows; i++) o.push([D.data32F[2 * i], D.data32F[2 * i + 1]]); A.delete(); D.delete(); return o; };
  let ap = null, ok = false;
  for (const s of [sig, sig * 0.5, 0]) {
    let c = raw;
    if (raw.length > 8 && s > 0) { const xs = gauss1dWrap(raw.map(p => p[0]), s), ys = gauss1dWrap(raw.map(p => p[1]), s); c = raw.map((_, i) => [xs[i], ys[i]]); }
    let e = eps; for (let k = 0; k < 10; k++) { ap = approx(c, e); if (ap.length <= maxPts) break; e *= 1.4; }
    if (ap.length >= 3 && !segIntersect(ap)) { ok = true; break; }
  }
  if (!ok || ap.length < 3) ap = hull();
  return signedArea(ap) >= 0 ? ap : ap.reverse();
}
function rasterPolygon(w, h, poly, holes) {
  const M = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0)), sh = 4;
  const fp = (P, v) => { const pm = cv.matFromArray(P.length, 1, cv.CV_32SC2, P.flat().map(t => R(t * (1 << sh)))), V = new cv.MatVector(); V.push_back(pm); cv.fillPoly(M, V, new cv.Scalar(v), cv.LINE_AA, sh); pm.delete(); V.delete(); };
  fp(poly, 255); for (const hp of holes || []) fp(hp, 0);
  const o = new Uint8Array(M.data); M.delete(); return o;
}

// ---- colours: where the visitor coloured in, the piece is painted in that colour
function nearestFill(col, good, w, h) {      // col: Float32 rgb
  let all = true, some = false; for (let i = 0; i < good.length; i++) { if (good[i]) some = true; else all = false; }
  if (all || !some) return Float32Array.from(col);
  const src = new Uint8Array(w * h); for (let i = 0; i < src.length; i++) src[i] = good[i] ? 0 : 1;
  const S = mat8(src, w, h), D = new cv.Mat(), L = new cv.Mat();
  cv.distanceTransformWithLabels(S, D, L, cv.DIST_L2, 5, cv.DIST_LABEL_PIXEL);
  const lab = L.data32S, idx = []; for (let i = 0; i < good.length; i++) if (good[i]) idx.push(i);
  const o = new Float32Array(col.length);
  for (let i = 0; i < good.length; i++) { const j = idx[Math.max(0, lab[i] - 1)]; o[i * 3] = col[j * 3]; o[i * 3 + 1] = col[j * 3 + 1]; o[i * 3 + 2] = col[j * 3 + 2]; }
  S.delete(); D.delete(); L.delete(); return o;
}
function fillHolesSmall(m, w, h, maxPx) {
  const inv = new Uint8Array(m.length); for (let i = 0; i < m.length; i++) inv[i] = m[i] ? 0 : 1;
  const c = cc(inv, w, h, 4), o = Uint8Array.from(m), okc = new Uint8Array(c.n);
  for (let l = 1; l < c.n; l++) { const x = c.st[l * 5], y = c.st[l * 5 + 1], ww = c.st[l * 5 + 2], hh = c.st[l * 5 + 3]; okc[l] = c.area(l) <= maxPx && x > 0 && y > 0 && x + ww < w && y + hh < h ? 1 : 0; }
  for (let i = 0; i < o.length; i++) if (okc[c.lab[i]]) o[i] = 1; return o;
}
// base [r,g,b]: coloured sheet, the piece is painted this colour wherever the visitor left it bare
function makeTexture(rgb, alpha, ink, keepInk, fill, half, w, h, base) {
  const n = w * h, inside = new Uint8Array(n); for (let i = 0; i < n; i++) inside[i] = alpha[i] > 0 ? 1 : 0;
  const keep = and(keepInk, inside);
  let paint = morph(fill, w, h, 'close', disk(4));
  if (any(paint)) {
    const P = 14, W = w + 2 * P, H = h + 2 * P, op = new Uint8Array(W * H).fill(1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) op[(y + P) * W + x + P] = paint[y * w + x] || !inside[y * w + x] ? 1 : 0;
    const cl = morph(op, W, H, 'close', disk(12));
    const reach = dilate(paint, w, h, disk(14));       // only close to real colour, never a bare corner far away
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (cl[(y + P) * W + x + P] && inside[i] && reach[i]) paint[i] = 1; }
  }
  const near = dilate(paint, w, h, disk(R(2 * half + 3))), inkd = dilate(ink, w, h, box3());
  for (let i = 0; i < n; i++) if (inkd[i] && near[i] && inside[i]) paint[i] = 1;
  paint = and(paint, inside);
  // a piece coloured in nearly all over: the bare specks left are gaps in the crayon, not a choice
  const pin = sum(paint), ins = sum(inside);
  paint = fillHolesSmall(paint, w, h, pin > 0.8 * ins ? Math.max(R(8 * PPM * PPM), R(0.08 * ins)) : R(8 * PPM * PPM));
  paint = removeSmall(paint, w, h, 60);
  if (sum(paint) > 0.8 * ins) {                      // same for bare bits that touch the edge
    const bare = andNot(inside, paint), big = removeSmall(bare, w, h, R(0.08 * ins));
    paint = or(paint, andNot(bare, big));
  }
  paint = or(paint, keep);
  const lab = cvt(rgb, w, h, cv.COLOR_RGB2Lab), chroma = new Float32Array(n);
  for (let i = 0; i < n; i++) chroma[i] = Math.hypot(lab[i * 3 + 1] - 128, lab[i * 3 + 2] - 128);
  let src = new Uint8Array(n); for (let i = 0; i < n; i++) src[i] = fill[i] && !inkd[i] && inside[i] ? 1 : 0;
  if (sum(src) < 20) src = and(fill, inside);
  const wt = new Float32Array(n); for (let i = 0; i < n; i++) wt[i] = src[i] ? chroma[i] + 4 : 0;
  let col = new Float32Array(n * 3);
  if (any(src)) {
    const sig = 1.2 * PPM, den = gauss(wt, w, h, sig), okd = new Uint8Array(n);
    for (let c = 0; c < 3; c++) { const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = rgb[i * 3 + c] * wt[i]; const num = gauss(f, w, h, sig); for (let i = 0; i < n; i++) if (den[i] > 1e-3) { col[i * 3 + c] = num[i] / den[i]; okd[i] = 1; } }
    col = nearestFill(col, okd, w, h);
    const c8 = new Uint8Array(n * 3); for (let i = 0; i < c8.length; i++) c8[i] = clamp(col[i], 0, 255);
    const hsv = cvt(c8, w, h, cv.COLOR_RGB2HSV);
    for (let i = 0; i < n; i++) { hsv[i * 3 + 1] = clamp(hsv[i * 3 + 1] * 1.15, 0, 255); hsv[i * 3 + 2] = clamp(hsv[i * 3 + 2] * 0.95, 0, 255); }
    const back = cvt(hsv, w, h, cv.COLOR_HSV2RGB); for (let i = 0; i < back.length; i++) col[i] = back[i];
  }
  for (let i = 0; i < n; i++) if (keep[i]) { col[i * 3] = 32; col[i * 3 + 1] = 34; col[i * 3 + 2] = 38; }
  if (!any(paint)) col.fill(255); else col = nearestFill(col, paint, w, h);
  const pf = new Float32Array(n); for (let i = 0; i < n; i++) pf[i] = paint[i];
  const cov = gauss(pf, w, h, 0.8), rgba = new Uint8ClampedArray(n * 4);
  let np = 0; const dom = [[], [], []];
  for (let i = 0; i < n; i++) {
    rgba[i * 4] = col[i * 3]; rgba[i * 4 + 1] = col[i * 3 + 1]; rgba[i * 4 + 2] = col[i * 3 + 2];
    rgba[i * 4 + 3] = clamp(cov[i], 0, 1) * alpha[i];
    if (paint[i] && inside[i]) { np++; if (np % 7 === 1) for (let c = 0; c < 3; c++) dom[c].push(col[i * 3 + c]); }
  }
  const frac = np / Math.max(sum(inside), 1);
  if (base) {
    for (let i = 0; i < n; i++) { const c = clamp(cov[i], 0, 1); for (let k = 0; k < 3; k++) rgba[i * 4 + k] = col[i * 3 + k] * c + base[k] * (1 - c); rgba[i * 4 + 3] = alpha[i]; }
    return { rgba, frac: 1, main: frac < 0.6 ? base.slice() : dom.map(median).map(R) };
  }
  return { rgba, frac, main: np ? dom.map(median).map(R) : null };
}
function makeEngrave(dark, eng, alpha, w, h) {
  const reg = dilate(eng, w, h, box3()), e = new Float32Array(w * h);
  for (let i = 0; i < e.length; i++) e[i] = reg[i] ? clamp((dark[i] - 0.2) / 0.4, 0, 1) : 0;
  const g = gauss(e, w, h, 0.6), o = new Uint8Array(w * h); for (let i = 0; i < o.length; i++) o[i] = alpha[i] ? clamp(g[i] * 255, 0, 255) : 0; return o;
}

// ------------------------------------------------------------------ whole sheet
function extractOne(p, norm, W, H, pad, mmpp, base) {
  const x0 = Math.max(0, Math.floor(p.x * PPM) - pad), x1 = Math.min(W, Math.floor((p.x + p.w) * PPM) + pad);
  const y0 = Math.max(0, Math.floor(p.y * PPM) - pad), y1 = Math.min(H, Math.floor((p.y + p.h) * PPM) + pad);
  const w = x1 - x0, h = y1 - y0, crop = crop2(norm, W, H, x0, y0, x1, y1, 3);
  const fr = [p.x * PPM - x0, p.y * PPM - y0, (p.x + p.w) * PPM - x0, (p.y + p.h) * PPM - y0];
  const band = frameBand(w, h, fr);
  let r = analysePiece(crop, w, h, band, null);
  const frameArea = p.w * p.h * PPM * PPM;
  if (r.S && sum(r.S) > 0.86 * frameArea) {
    const strip = frameBand(w, h, fr, FRAME_STRIP_PX);
    const good = rr => (rr.status === 'ok' || rr.status === 'multi') && rr.S && sum(rr.S) > 0.1 * frameArea && sum(rr.S) < 0.85 * sum(r.S);
    let r2 = analysePiece(crop, w, h, band, strip);
    if (!good(r2)) {
      const F = colorFeatures(crop, w, h), f2 = inkAndFill(F, w, h, band);
      for (let i = 0; i < strip.length; i++) if (strip[i]) { f2.ink[i] = 0; f2.fill[i] = 0; }
      const h2 = sum(f2.ink) > 20 ? strokeHalf(f2.ink, w, h) : 3, k = FRAME_STRIP_PX + 1;
      const S3 = frameRegionShape(f2.ink, w, h, [fr[0] + k, fr[1] + k, fr[2] - k, fr[3] - k], h2);
      if (S3) r2 = { ink: f2.ink, fill: f2.fill, dark: F.dark, status: 'ok', notes: [], S: S3, thickExt: zeros(w * h), spill: zeros(w * h), holes: findHoles(S3, f2.ink, w, h, h2), half: h2, confidence: 0.7 };
    }
    if (good(r2)) { r = r2; r.notes.push('รูปวาดชนเส้นกรอบ ตัดตามเส้นที่วาดแทน'); }
  }
  const S = r.S; if (!S || !any(S)) return null;
  const bb = bbox(S, w, h), [bx0, by0, bx1, by1] = bb, sw = bx1 - bx0, shh = by1 - by0;
  const sub = a => crop2(a, w, h, bx0, by0, bx1, by1);
  const m = sub(S), eps = OPT.simplify_mm / mmpp;
  const poly = maskToPolygon(m, sw, shh, OPT.smooth_px, eps);
  const holesPx = [];
  for (const hm of r.holes) { const hp = maskToPolygon(sub(hm), sw, shh, 1.0, eps, 60); if (hp && hp.length >= 3) holesPx.push(hp.reverse()); }
  const alpha = rasterPolygon(sw, shh, poly, holesPx);
  let mbin = new Uint8Array(alpha.length); for (let i = 0; i < alpha.length; i++) mbin[i] = alpha[i] > 127 ? 1 : 0; if (sum(mbin) < 10) mbin = m;
  const inkC = sub(r.ink), keep = sub(r.thickExt || zeros(w * h)), rgbC = crop2(crop, w, h, bx0, by0, bx1, by1, 3);
  const tex = makeTexture(rgbC, alpha, inkC, keep, sub(r.fill), r.half, sw, shh, base);
  const dout = innerDist(mbin, sw, shh), bw = 2 * r.half + 3.5;
  let eng = new Uint8Array(sw * shh); for (let i = 0; i < eng.length; i++) eng[i] = inkC[i] && mbin[i] && dout[i] > bw && !keep[i] ? 1 : 0;
  const ce = cc(eng, sw, shh, 8);
  if (ce.n > 1) { const far = new Float64Array(ce.n); for (let i = 0; i < eng.length; i++) if (dout[i] > far[ce.lab[i]]) far[ce.lab[i]] = dout[i];
    for (let i = 0; i < eng.length; i++) { const l = ce.lab[i]; eng[i] = l && ce.area(l) >= 15 && far[l] > 3 * r.half + 7 ? 1 : 0; } }
  const engrave = makeEngrave(crop2(r.dark, w, h, bx0, by0, bx1, by1), eng, alpha, sw, shh);
  const rnd = P => P.map(([a, b]) => [Math.round(a * mmpp * 100) / 100, Math.round(b * mmpp * 100) / 100]);
  return {
    polygon_mm: rnd(poly), holes_mm: holesPx.map(rnd), bbox_mm: [sw * mmpp, shh * mmpp],
    tex_w: sw, tex_h: shh, texture: tex.rgba, engrave, status: r.status, notes: r.notes,
    paint_cover: tex.frac, paint_main_rgb: tex.main, confidence: r.confidence,
    frame_px: [x0 + bx0, y0 + by0], debug: { S, spill: r.spill, x0, y0, w, h }
  };
}
function defaultPieces(layout, pieces, mmpp, base) {
  if (!Object.keys(pieces).length) return;
  const legs = layout.pieces.filter(q => q.id.startsWith('leg'));
  const lens = Object.entries(pieces).filter(([k]) => k.startsWith('leg')).map(([, v]) => v.bbox_mm[1]);
  let L = lens.length ? median(lens) : DEFAULT_LEG_MM[1]; L = Math.max(L, 0.5 * DEFAULT_LEG_MM[1]);
  for (const q of layout.pieces) {
    if (pieces[q.id] || !(q.id.startsWith('leg') || q.id === 'seat')) continue;
    const isSeat = q.id === 'seat';
    const wmm = isSeat ? DEFAULT_SEAT_MM : DEFAULT_LEG_MM[0], hmm = isSeat ? DEFAULT_SEAT_MM : Math.min(L, Math.max(...legs.map(r => r.h)) * layout.scale);
    const tw = R(wmm / mmpp), th = R(hmm / mmpp);
    const tx = new Uint8ClampedArray(tw * th * 4);
    if (base) for (let i = 0; i < tw * th; i++) { tx[i * 4] = base[0]; tx[i * 4 + 1] = base[1]; tx[i * 4 + 2] = base[2]; tx[i * 4 + 3] = 255; }
    pieces[q.id] = { polygon_mm: [[0, 0], [wmm, 0], [wmm, hmm], [0, hmm]], holes_mm: [], bbox_mm: [wmm, hmm], tex_w: tw, tex_h: th,
      texture: tx, engrave: new Uint8Array(tw * th), status: 'default',
      notes: [isSeat ? 'ไม่มีที่นั่ง ใช้ที่นั่งไม้เรียบแทน' : 'กรอบว่าง ใช้ขาไม้เรียบแทน'], paint_cover: base ? 1 : 0, paint_main_rgb: base ? base.slice() : null, confidence: 1 };
  }
}

// ---- markers + warp (capture_warp.py)
let _det = null;
function detector() {
  if (_det) return _det;
  const p = new cv.aruco_DetectorParameters();
  p.cornerRefinementMethod = cv.CORNER_REFINE_SUBPIX !== undefined ? cv.CORNER_REFINE_SUBPIX : 1;
  p.adaptiveThreshWinSizeMax = 63;
  const d = cv.getPredefinedDictionary(cv.DICT_4X4_100);
  _det = new cv.aruco_ArucoDetector(d, p, new cv.aruco_RefineParameters(10, 3, true));
  return _det;
}
function detectMarkers(grayM, want, groups) {
  const found = {}, att = [];
  att.push(grayM);
  const cl = new cv.Mat(), clahe = new cv.CLAHE(3.0, new cv.Size(8, 8)); clahe.apply(grayM, cl); clahe.delete(); att.push(cl);
  const bl = new cv.Mat(); cv.GaussianBlur(grayM, bl, new cv.Size(0, 0), 1.2); att.push(bl);
  for (const g of att) {
    const corners = new cv.MatVector(), ids = new cv.Mat(), rej = new cv.MatVector();
    detector().detectMarkers(g, corners, ids, rej);
    for (let k = 0; k < ids.data32S.length; k++) {
      const id = ids.data32S[k]; if (want.includes(id) && !found[id]) { const c = corners.get(k); found[id] = [0, 1, 2, 3].map(j => [c.data32F[2 * j], c.data32F[2 * j + 1]]); c.delete(); }
    }
    corners.delete(); ids.delete(); rej.delete();
    if (Object.keys(found).length === want.length) break;
    if (groups && groups.some(gr => gr.every(i => found[i]))) break;
  }
  cl.delete(); bl.delete();
  return found;
}
function resolveSheet(foundAll, layout) {
  const sheets = layout.sheets || []; if (!sheets.length) return [null, layout.markers, foundAll];
  let best = null, bn = 0;
  for (const sh of sheets) { const n = sh.marker_ids.filter(i => foundAll[i]).length; if (n > bn) { bn = n; best = sh; } }
  if (!best) return [null, layout.markers, {}];
  const markers = layout.markers.map((m, k) => Object.assign({}, m, { id: best.marker_ids[k] }));
  const found = {}; for (const i of best.marker_ids) if (foundAll[i]) found[i] = foundAll[i];
  return [best, markers, found];
}

// photo / printed sheet (capture_warp.divide_by_reference): what is left is only what the visitor
// drew, on white. Uneven light and printer colour shift = a smooth cubic surface fitted outside
// the drawing frames. ref: RGB of the printed sheet at the same size.
function solve(A, b, n) {
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r * n + i]) > Math.abs(A[p * n + i])) p = r;
    if (Math.abs(A[p * n + i]) < 1e-12) return null;
    if (p !== i) { for (let c = 0; c < n; c++) { const t = A[i * n + c]; A[i * n + c] = A[p * n + c]; A[p * n + c] = t; } const t = b[i]; b[i] = b[p]; b[p] = t; }
    for (let r = i + 1; r < n; r++) { const f = A[r * n + i] / A[i * n + i]; if (!f) continue; for (let c = i; c < n; c++) A[r * n + c] -= f * A[i * n + c]; b[r] -= f * b[i]; }
  }
  for (let i = n - 1; i >= 0; i--) { for (let c = i + 1; c < n; c++) b[i] -= A[i * n + c] * b[c]; b[i] /= A[i * n + i]; }
  return b;
}
function polyT(x, y) { const o = []; for (let i = 0; i <= 3; i++) for (let j = 0; j <= 3 - i; j++) o.push(Math.pow(x, i) * Math.pow(y, j)); return o; }
function divideByReference(flat, ref, W, H, layout) {
  const S = matRGB(ref, W, H), B = new cv.Mat(); cv.GaussianBlur(S, B, new cv.Size(0, 0), 1.0); S.delete();
  const rb = new Uint8Array(B.data); B.delete();
  const pad = 1.5, m = 2 * PPM, pts = [];
  for (let y = 0; y < H; y += 6) for (let x = 0; x < W; x += 6) {
    if (x < m || y < m || x >= W - m || y >= H - m) continue;
    if (layout.pieces.some(p => x >= (p.x - pad) * PPM && x < (p.x + p.w + pad) * PPM && y >= (p.y - pad) * PPM && y < (p.y + p.h + pad) * PPM)) continue;
    pts.push([y * W + x, polyT(x / W - 0.5, y / H - 0.5)]);
  }
  const N = 10, coef = [];
  for (let c = 0; c < 3; c++) {
    const v = pts.map(p => flat[p[0] * 3 + c] / Math.max(rb[p[0] * 3 + c], 8)); let keep = pts.map(() => true), cf = null;
    for (let it = 0; it < 3; it++) {
      const A = new Float64Array(N * N), b = new Float64Array(N);
      pts.forEach((p, k) => { if (!keep[k]) return; const t = p[1]; for (let i = 0; i < N; i++) { b[i] += t[i] * v[k]; for (let j = 0; j < N; j++) A[i * N + j] += t[i] * t[j]; } });
      const s = solve(A, b, N); if (!s) return null; cf = s;
      const res = pts.map((p, k) => Math.abs(v[k] - p[1].reduce((q, t, i) => q + t * cf[i], 0)));
      const sd = median(res.filter((_, k) => keep[k])) * 1.4826 + 1e-4; keep = res.map(r => r < 2.5 * sd);
    }
    coef.push(cf);
  }
  const o = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    const Y = y / H - 0.5, y2 = Y * Y, y3 = y2 * Y;
    // the cubic collapses to a cubic in x on each row (term order as in polyT)
    const rows = coef.map(k => [k[0] + k[1] * Y + k[2] * y2 + k[3] * y3, k[4] + k[5] * Y + k[6] * y2, k[7] + k[8] * Y, k[9]]);
    for (let x = 0; x < W; x++) {
      const X = x / W - 0.5, i = (y * W + x) * 3;
      for (let c = 0; c < 3; c++) { const r = rows[c], il = ((r[3] * X + r[2]) * X + r[1]) * X + r[0]; o[i + c] = clamp(flat[i + c] / Math.max(rb[i + c] * Math.max(il, 0.05), 1) * 245, 0, 255); }
    }
  }
  return o;
}

/** Read a photo of a sheet. srcMat: RGBA cv.Mat of the photo. Returns {ok, reason, sheet, wood, pieces, warped(ImageData), notes}. */
async function scanSheet(srcMat, layout, onStep, getRef) {
  const step = s => onStep && onStep(s);
  const t0 = Date.now();
  // phones give 12 MP photos: markers are found fine at ~2000 px, and that is much faster
  let img = srcMat, scaled = null; const long = Math.max(img.cols, img.rows);
  if (long > 2200) { scaled = new cv.Mat(); const f = 2200 / long; cv.resize(img, scaled, new cv.Size(R(img.cols * f), R(img.rows * f)), 0, 0, cv.INTER_AREA); img = scaled; }
  const gray = new cv.Mat(); cv.cvtColor(img, gray, img.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
  let want = layout.markers.map(m => m.id); const groups = (layout.sheets || []).map(s => s.marker_ids);
  for (const g of groups) want = want.concat(g); want = [...new Set(want)];
  step('markers');
  const foundAll = detectMarkers(gray, want, groups); gray.delete();
  const [sheet, markers, found] = resolveSheet(foundAll, layout);
  const nf = Object.keys(found).length;
  if (nf < 3) { if (scaled) scaled.delete(); return { ok: false, reason: 'markers', found: nf }; }
  const src = [], dst = [];
  for (const m of markers) if (found[m.id]) { src.push(...found[m.id].flat()); dst.push(...m.corners.flat().map(v => v * PPM)); }
  const S = cv.matFromArray(src.length / 2, 1, cv.CV_32FC2, src), D = cv.matFromArray(dst.length / 2, 1, cv.CV_32FC2, dst);
  const Hm = cv.findHomography(S, D, 0); S.delete(); D.delete();
  if (Hm.empty()) { Hm.delete(); if (scaled) scaled.delete(); return { ok: false, reason: 'homography' }; }
  const W = R(layout.paper.w * PPM), H = R(layout.paper.h * PPM), flat = new cv.Mat();
  cv.warpPerspective(img, flat, Hm, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
  Hm.delete(); if (scaled) scaled.delete();
  const flatRGB = rgbFromMat(flat); flat.delete();
  step('light');
  // the printed sheet's own picture (getRef -> {w, h, data RGBA}): takes the grain or paper colour out
  let warped = null;
  const color = sheet && sheet.color ? sheet.color : null;
  const base = color ? [1, 3, 5].map(i => parseInt(color.hex.substr(i, 2), 16)) : null;
  if (sheet && sheet.reference && getRef) {
    try {
      const rf = await getRef(sheet);
      if (rf && rf.w === W && rf.h === H) { const rgb = new Uint8Array(W * H * 3); for (let i = 0; i < W * H; i++) { rgb[i * 3] = rf.data[i * 4]; rgb[i * 3 + 1] = rf.data[i * 4 + 1]; rgb[i * 3 + 2] = rf.data[i * 4 + 2]; } warped = divideByReference(flatRGB, rgb, W, H, layout); }
    } catch (e) { console.error(e); }
  }
  if (!warped && base) return { ok: false, reason: 'net' };     // coloured paper cannot be read without it
  if (!warped) warped = normalizeFlat(flatRGB, W, H);
  const norm = normalizeIllum(warped, W, H);
  const mmpp = layout.scale / PPM, pad = R(ROI_PAD_MM * PPM), pieces = {}, notes = [];
  for (const p of layout.pieces) {
    step(p.id);
    try { const r = extractOne(p, norm, W, H, pad, mmpp, base); if (r) pieces[p.id] = r; else notes.push(p.id + ': ว่าง'); }
    catch (e) { notes.push(p.id + ': ' + e); console.error(e); }
  }
  defaultPieces(layout, pieces, mmpp, base);
  const any = Object.values(pieces).some(p => p.status !== 'default');
  return { ok: any, reason: any ? '' : 'empty', sheet: sheet ? sheet.key : null, wood: sheet ? sheet.wood : null,
    color, pieces, notes, warped, W, H, ms: Date.now() - t0 };
}

root.ShareChairScan = { scanSheet, setCV: c => { cv = c; }, PPM };
})(typeof window !== 'undefined' ? window : globalThis);
