// Share Chair — phone version: scan result -> 3D chair (three.js), at real size (1 unit = 1 m).
// Same layout rules as the exhibit (godot/scripts/chair/chair_builder.gd):
//  · seat drawn from above: paper x -> +X, paper y -> +Z (front, toward the viewer)
//  · back and legs drawn from the front: paper x -> +X, paper y -> down
//  · each leg hangs flush under a seat corner: its outer top corner on the seat's side edge
//  · the back stands on the seat's rear edge, centred, leaning back 8°
//  · every leg keeps its drawn length: unequal legs make the chair tilt (or fall)
import * as THREE from 'three';

export const WOODS = {
  teak: { th: 'ไม้สัก', en: 'Teak', rho: 655, col: '#A97C50' },
  pradu: { th: 'ไม้ประดู่', en: 'Padauk', rho: 850, col: '#A0522D' },
  oak: { th: 'ไม้โอ๊ค', en: 'Oak', rho: 755, col: '#C9A66B' },
  walnut: { th: 'ไม้วอลนัท', en: 'Walnut', rho: 610, col: '#6E4B37' },
  maple: { th: 'ไม้เมเปิ้ล', en: 'Hard Maple', rho: 705, col: '#E3CDA4' },
  rubberwood: { th: 'ไม้ยางพารา', en: 'Rubberwood', rho: 595, col: '#D2B48C' },
  pine: { th: 'ไม้สน', en: 'Pine', rho: 515, col: '#DDBF85' },
};
const CFG = { seat_t: 20, back_t: 18, leg_t: 22, recline: 8, embed: 5 };
const LEG_Q = { leg1: [-1, 1], leg2: [1, 1], leg3: [-1, -1], leg4: [1, -1] };   // [right?, front?]

// ------------------------------------------------------------------ 2D geometry helpers (mm)
function centroid(P) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0; i < P.length; i++) { const [x0, y0] = P[i], [x1, y1] = P[(i + 1) % P.length], c = x0 * y1 - x1 * y0; a += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c; }
  if (Math.abs(a) < 1e-6) { const n = P.length; return [P.reduce((s, p) => s + p[0], 0) / n, P.reduce((s, p) => s + p[1], 0) / n]; }
  return [cx / (3 * a), cy / (3 * a)];
}
function area(P) { let s = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s) / 2; }
function bbox(P) { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const [x, y] of P) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } return { x0, y0, x1, y1 }; }
function inPoly(P, x, y) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, yi] = P[i], [xj, yj] = P[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; }
function scanIntervals(P, y) {                  // [x0,x1] spans of the polygon on a horizontal line
  const xs = [];
  for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; if ((a[1] - y) * (b[1] - y) < 0 || (a[1] === y && b[1] !== y)) { if (a[1] === b[1]) continue; xs.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])); } }
  xs.sort((p, q) => p - q); const out = []; for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]); return out;
}
function topBand(P, band) {                    // x extent of the polygon in its top `band` mm
  let top = 1e9; for (const p of P) top = Math.min(top, p[1]);
  const yb = top + band; let lo = 1e9, hi = -1e9;
  for (let k = 0; k < P.length; k++) {
    const a = P[k], b = P[(k + 1) % P.length];
    if (a[1] <= yb) { lo = Math.min(lo, a[0]); hi = Math.max(hi, a[0]); }
    if ((a[1] - yb) * (b[1] - yb) < 0) { const xi = a[0] + (b[0] - a[0]) * (yb - a[1]) / (b[1] - a[1]); lo = Math.min(lo, xi); hi = Math.max(hi, xi); }
  }
  return { top, lo, hi };
}

// legs flush under the seat corners (port of ChairBuilder._flush_leg_tops)
function placeLegs(seat, legs, legT) {
  const sb = bbox(seat), mid = centroid(seat), half = legT / 2, tops = {};
  for (const id of Object.keys(legs)) {
    const { lo, hi } = legs[id].band, ox = (lo + hi) / 2;
    const [qx, qz] = LEG_Q[id], right = qx > 0, front = qz > 0;
    const z0 = front ? sb.y1 - half - 1 : sb.y0 + half + 1;
    let placed = false, best = 1e9, corner = null;
    for (let st = 0; st < Math.floor((sb.y1 - sb.y0) * 0.45); st++) {
      const zz = front ? z0 - st : z0 + st; let edge = right ? 1e9 : -1e9, ok = true;
      for (const dz of [-half, 0, half]) {
        const ivs = scanIntervals(seat, zz + dz); if (!ivs.length) { ok = false; break; }
        let iv = ivs[0]; for (const c of ivs) if (c[1] - c[0] > iv[1] - iv[0]) iv = c;
        edge = right ? Math.min(edge, iv[1]) : Math.max(edge, iv[0]);
      }
      if (!ok) continue;
      const xOut = right ? edge - 1 : edge + 1, cx = right ? xOut - (hi - ox) : xOut - (lo - ox);
      if (!corner) corner = { top: [cx, zz], x: xOut };
      const x0 = cx + (lo - ox), x1 = cx + (hi - ox); let inside = true;
      for (const px of [x0 + 1, (x0 + x1) / 2, x1 - 1]) for (const dz of [-half + 1, 0, half - 1]) if (!inPoly(seat, px, zz + dz)) inside = false;
      if (inside) {
        const xin = right ? sb.x1 - x1 : x0 - sb.x0, sc = xin + st;
        if (!placed || sc < best) { best = sc; tops[id] = [cx, zz]; }
        placed = true;
      }
      if (placed && st > best) break;
    }
    if (placed && ((tops[id][0] < mid[0]) === right || (tops[id][1] < mid[1]) === front)) placed = false;
    if (!placed && corner && !((corner.x < mid[0]) === right)) tops[id] = corner.top;
    else if (!placed) {                         // odd seat: its own corner point for this leg
      const hw = Math.max((sb.x1 - sb.x0) / 2, 1), hh = Math.max((sb.y1 - sb.y0) / 2, 1); let bp = mid, bs = -1e9;
      for (const v of seat) { const s = qx * (v[0] - mid[0]) / hw + qz * (v[1] - mid[1]) / hh; if (s > bs) { bs = s; bp = v; } }
      tops[id] = [right ? bp[0] - (hi - ox) : bp[0] - (lo - ox), front ? bp[1] - half : bp[1] + half];
    }
  }
  return tops;
}
// the back stands on the seat's rear edge, centred on the seat
function backMount(back, seat, backT) {
  const bb = bbox(back), sc = centroid(seat), sb = bbox(seat);
  // rear-most line of the seat where the back's base still has seat under its middle
  let z = sb.y0 + backT / 2 + 2;
  for (let st = 0; st < (sb.y1 - sb.y0) * 0.5; st++) {
    const zz = sb.y0 + backT / 2 + 2 + st, ivs = scanIntervals(seat, zz - backT / 2), ivs2 = scanIntervals(seat, zz + backT / 2);
    if (ivs.some(iv => iv[0] < sc[0] - 10 && iv[1] > sc[0] + 10) && ivs2.some(iv => iv[0] < sc[0] - 10 && iv[1] > sc[0] + 10)) { z = zz; break; }
  }
  // the drawn bottom: the line most of the base sits on (lowest 8 mm band); the rest sinks in
  const yref = bb.y1 - CFG.embed;
  return { bx: (bb.x0 + bb.x1) / 2, yref, seatPt: [sc[0], z] };
}

// ------------------------------------------------------------------ wood surface (baked to a canvas)
function hash(x, y) { let h = x * 374761393 + y * 668265263; h = (h ^ (h >>> 13)) * 1274126177; return ((h ^ (h >>> 16)) >>> 0) / 4294967295; }
function vnoise(x, y) { const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi, u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1); return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v; }
function hex(c) { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
// flat-sawn board: cathedral rings along the grain (paper y), fine fibres, pores. 1 px = 1 mm * res
function woodPixel(wood, X, Y, seed) {
  const base = hex(wood.col);
  const wob = 22 * vnoise(X * 0.006 + seed, Y * 0.0016) + 9 * vnoise(X * 0.02, Y * 0.004 + seed);
  const d = Math.sqrt(Math.pow(X - 60 * Math.sin(seed) + wob, 2) * 1.0 + Math.pow((Y * 0.12) % 140 - 70, 2) * 0.02);
  const f = d * 0.11 + 2.5 * vnoise(X * 0.03, Y * 0.01 + seed);
  const ring = Math.pow(0.5 + 0.5 * Math.cos(f * Math.PI * 2), 6);       // late wood: narrow dark bands
  const fib = vnoise(X * 0.9, Y * 0.05 + seed) - 0.5;
  const pore = vnoise(X * 2.3 + seed, Y * 0.18) > 0.86 ? 1 : 0;
  const k = 1.08 - 0.30 * ring + 0.06 * fib - 0.06 * pore + 0.05 * (vnoise(X * 0.004, Y * 0.002 + seed) - 0.5);
  return [base[0] * k, base[1] * k, base[2] * k];
}
const RES = 2;                                  // texture px per mm (the paper scan is 1 px per mm)
function bakePiece(piece, wood, seed, opts) {
  const w = piece.tex_w, h = piece.tex_h, W = w * RES, H = h * RES;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(W, H), d = img.data;
  const T = piece.texture, E = piece.engrave, over = opts && opts.color ? hex(opts.color) : null;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.min(w - 1, (x / RES) | 0), sy = Math.min(h - 1, (y / RES) | 0), si = sy * w + sx, o = (y * W + x) * 4;
    let [r, g, b] = woodPixel(wood, x / RES * 1.0, y / RES * 1.0, seed);
    const a = over ? 1 : T[si * 4 + 3] / 255;
    if (a > 0) {
      const pc = over || [T[si * 4], T[si * 4 + 1], T[si * 4 + 2]];
      const L = (r + g + b) / (hex(wood.col).reduce((s, v) => s + v, 0) + 1), rip = 1 + 0.06 * (L - 1);   // grain as a faint ripple under the paint
      r = r * (1 - a) + pc[0] * rip * a; g = g * (1 - a) + pc[1] * rip * a; b = b * (1 - a) + pc[2] * rip * a;
    }
    const e = E[si] / 255;
    if (e > 0) { const burn = [46, 26, 14]; r = r * (1 - 0.85 * e) + burn[0] * 0.85 * e; g = g * (1 - 0.85 * e) + burn[1] * 0.85 * e; b = b * (1 - 0.85 * e) + burn[2] * 0.85 * e; }
    d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.flipY = false; tex.anisotropy = 4;
  return tex;
}
function sideColor(piece, wood, over) {
  if (over) return new THREE.Color(over);
  if (piece.paint_cover >= 0.6 && piece.paint_main_rgb) return new THREE.Color().setRGB(...piece.paint_main_rgb.map(v => v / 255), THREE.SRGBColorSpace);
  const c = hex(wood.col).map(v => v * 0.92 / 255); return new THREE.Color().setRGB(...c, THREE.SRGBColorSpace);
}

// extrude one drawn piece. map(x,y) -> shape coords (y up). Caps get UV = paper mm / texture size.
function boardGeometry(piece, map, t) {
  const toV = P => P.map(([x, y]) => { const [a, b] = map(x, y); return new THREE.Vector2(a, b); });
  let outer = toV(piece.polygon_mm); if (THREE.ShapeUtils.isClockWise(outer)) outer.reverse();
  const shape = new THREE.Shape(outer);
  for (const hp of piece.holes_mm || []) { let v = toV(hp); if (!THREE.ShapeUtils.isClockWise(v)) v.reverse(); shape.holes.push(new THREE.Path(v)); }
  const g = new THREE.ExtrudeGeometry(shape, { depth: t, bevelEnabled: true, bevelThickness: 0.8, bevelSize: 0.8, bevelSegments: 1, curveSegments: 4 });
  g.translate(0, 0, -t / 2);
  // UVs from the paper position (inverse map), caps and sides alike
  const pos = g.attributes.position, uv = g.attributes.uv, inv = map.inv;
  for (let i = 0; i < pos.count; i++) { const [px, py] = inv(pos.getX(i), pos.getY(i)); uv.setXY(i, px / piece.tex_w, py / piece.tex_h); }
  uv.needsUpdate = true; g.computeVertexNormals();
  return g;
}

// ------------------------------------------------------------------ chair
export class Chair {
  constructor(scan, woodId) {
    this.scan = scan; this.wood = WOODS[woodId] || WOODS.teak; this.woodId = woodId;
    this.group = new THREE.Group();           // world placement (rest pose)
    this.body = new THREE.Group();            // chair frame: origin = seat centroid on the floor plane (upright)
    this.group.add(this.body);
    this.parts = {}; this.notes = [];
    this.build();
  }
  build() {
    const P = this.scan.pieces, seat = P.seat;
    if (!seat) { this.notes.push('no seat'); return; }
    const seatPoly = seat.polygon_mm, sc = centroid(seatPoly);
    const legs = {}; let lmax = 0;
    for (const id of ['leg1', 'leg2', 'leg3', 'leg4']) if (P[id]) { const band = topBand(P[id].polygon_mm, 10), bb = bbox(P[id].polygon_mm); legs[id] = { band, L: bb.y1 - band.top, top: band.top }; lmax = Math.max(lmax, legs[id].L); }
    const tops = placeLegs(seatPoly, legs, CFG.leg_t);
    const under = lmax, mass = [];
    this.seatUnder = under;
    const mk = (id, geo, piece) => {
      const tex = bakePiece(piece, this.wood, { seat: 1.3, back: 2.1, leg1: 3.7, leg2: 4.4, leg3: 5.9, leg4: 6.2 }[id] || 1);
      const capMat = new THREE.MeshPhysicalMaterial({ map: tex, roughness: 0.62, clearcoat: 0.25, clearcoatRoughness: 0.5 });
      const sideMat = new THREE.MeshPhysicalMaterial({ color: sideColor(piece, this.wood), roughness: 0.7, clearcoat: 0.15 });
      const m = new THREE.Mesh(geo, [capMat, sideMat]); m.castShadow = true; m.receiveShadow = true;
      this.parts[id] = { mesh: m, piece, capMat, sideMat, tex };
      return m;
    };
    // seat: shape x = paper x, shape y = -(paper y) so after rotating -90° about X: shape y -> -Z... use +Z front
    const sMap = (x, y) => [x - sc[0], -(y - sc[1])]; sMap.inv = (a, b) => [a + sc[0], -b + sc[1]];
    const sg = boardGeometry(seat, sMap, CFG.seat_t);
    const sm = mk('seat', sg, seat);
    sm.rotation.x = -Math.PI / 2;                // shape y (= -paper y) -> -Z ... i.e. paper y -> +Z (front)
    sm.position.set(0, under + CFG.seat_t / 2, 0);
    this.body.add(sm);
    mass.push({ m: area(seatPoly) * CFG.seat_t, p: [0, under + CFG.seat_t / 2, 0] });
    // legs
    this.feet = [];
    for (const id of Object.keys(legs)) {
      const L = P[id], lg = legs[id], ox = (lg.band.lo + lg.band.hi) / 2;
      const lMap = (x, y) => [x - ox, -(y - lg.top)]; lMap.inv = (a, b) => [a + ox, -b + lg.top];
      const m = mk(id, boardGeometry(L, lMap, CFG.leg_t), L);
      const tx = tops[id][0] - sc[0], tz = tops[id][1] - sc[1];
      m.position.set(tx, under, tz); this.body.add(m);
      const c = centroid(L.polygon_mm);
      mass.push({ m: area(L.polygon_mm) * CFG.leg_t, p: [tx + c[0] - ox, under - (c[1] - lg.top), tz] });
      // feet: the bottom points of the leg outline, front and back face
      const bb = bbox(L.polygon_mm);
      for (const [x, y] of L.polygon_mm) if (y > bb.y1 - 4) for (const dz of [-CFG.leg_t / 2, CFG.leg_t / 2]) this.feet.push([tx + x - ox, under - (y - lg.top), tz + dz]);
    }
    // back
    if (P.back) {
      const B = P.back, mt = backMount(B.polygon_mm, seatPoly, CFG.back_t);
      const bMap = (x, y) => [x - mt.bx, -(y - mt.yref)]; bMap.inv = (a, b) => [a + mt.bx, -b + mt.yref];
      const m = mk('back', boardGeometry(B, bMap, CFG.back_t), B);
      m.rotation.x = -CFG.recline * Math.PI / 180;
      m.position.set(mt.seatPt[0] - sc[0], under + CFG.seat_t, mt.seatPt[1] - sc[1]);
      this.body.add(m);
      const c = centroid(B.polygon_mm), hgt = mt.yref - c[1];
      mass.push({ m: area(B.polygon_mm) * CFG.back_t, p: [m.position.x + c[0] - mt.bx, under + CFG.seat_t + hgt * Math.cos(0.14), m.position.z - hgt * Math.sin(0.14)] });
    }
    const M = mass.reduce((s, q) => s + q.m, 0);
    this.com = [0, 1, 2].map(k => mass.reduce((s, q) => s + q.m * q.p[k], 0) / M);
    this.body.scale.setScalar(0.001);
    this.rest = this.restPose();
    this.applyPose(this.rest.q, 1);
  }
  // Where the chair comes to rest on the floor: the support plane through three feet with every
  // other foot above it. Stable if the centre of mass sits over the feet that touch the floor.
  restPose() {
    const F = this.feet; if (F.length < 3) return { q: new THREE.Quaternion(), stable: true, tilt: 0 };
    // a few candidate points per leg (extremes) keep this cheap
    const pts = []; const seen = new Set();
    for (const p of F) { const k = p.map(v => Math.round(v / 3)).join(','); if (!seen.has(k)) { seen.add(k); pts.push(new THREE.Vector3(...p)); } }
    const C = new THREE.Vector3(...this.com); let best = null;
    const lowest = Math.min(...pts.map(p => p.y));
    for (let a = 0; a < pts.length; a++) for (let b = a + 1; b < pts.length; b++) for (let c = b + 1; c < pts.length; c++) {
      const A = pts[a], Bp = pts[b], Cp = pts[c];
      const n = new THREE.Vector3().subVectors(Bp, A).cross(new THREE.Vector3().subVectors(Cp, A)); if (n.length() < 1e-6) continue;
      n.normalize(); if (n.y < 0) n.negate(); if (n.y < 0.5) continue;
      let ok = true; for (const p of pts) if (new THREE.Vector3().subVectors(p, A).dot(n) < -0.5) { ok = false; break; }
      if (!ok) continue;
      // support polygon = points on the plane; COM projected along n must fall inside it
      const on = pts.filter(p => Math.abs(new THREE.Vector3().subVectors(p, A).dot(n)) < 0.8);
      const q = new THREE.Quaternion().setFromUnitVectors(n, new THREE.Vector3(0, 1, 0));
      const on2 = on.map(p => p.clone().applyQuaternion(q)), c2 = C.clone().applyQuaternion(q);
      const hull = hull2(on2.map(p => [p.x, p.z]));
      const inside = hull.length >= 3 && inPoly(hull, c2.x, c2.z);
      const tilt = Math.acos(Math.min(1, n.y));
      // the chair settles toward the side its centre of mass leans to: of the stable planes, the
      // one reached first from upright (smallest tilt)
      if (inside && (!best || tilt < best.tilt)) best = { q, tilt, stable: true };
    }
    if (!best) {                                // no stable stance: it falls over
      const flat = pts.filter(p => p.y < lowest + 2), hull = hull2(flat.map(p => [p.x, p.z]));
      // tip over the support edge nearest the centre of mass
      let dir = new THREE.Vector3(C.x, 0, C.z); if (hull.length) { const hc = centroid(hull); dir.set(C.x - hc[0], 0, C.z - hc[1]); }
      if (dir.length() < 1e-3) dir.set(0, 0, -1); dir.normalize();
      const axis = new THREE.Vector3(dir.z, 0, -dir.x).normalize();
      return { q: new THREE.Quaternion().setFromAxisAngle(axis, -Math.PI / 2 * 0.92), stable: false, fell: true, tilt: Math.PI / 2 };
    }
    return best;
  }
  // put the chair on the floor in orientation q (t = 0..1 of the way from upright)
  applyPose(q, t) {
    const qq = new THREE.Quaternion().slerp(q, t);
    this.body.quaternion.copy(qq);
    this.body.position.set(0, 0, 0); this.body.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.body);
    this.body.position.y = -box.min.y;
    // keep the chair centred on the floor spot
    const c = box.getCenter(new THREE.Vector3()); this.body.position.x = -c.x; this.body.position.z = -c.z;
  }
  verdict() {
    if (this.rest.fell) return { th: 'ล้ม', en: 'It falls over', kind: 'fall' };
    const deg = this.rest.tilt * 180 / Math.PI;
    if (deg > 4) return { th: 'ยืนได้ แต่เอียง ' + Math.round(deg) + '°', en: 'Stands, tilted ' + Math.round(deg) + '°', kind: 'tilt' };
    return { th: 'ยืนได้มั่นคง', en: 'Stands firm', kind: 'ok' };
  }
  // colours: null = as drawn; {'*': '#hex'} or {seat:'#hex', ...}
  setColors(map) {
    for (const [id, p] of Object.entries(this.parts)) {
      const c = map ? (map[id] || map['*']) : null;
      if (p.tex) p.tex.dispose();
      p.tex = bakePiece(p.piece, this.wood, { seat: 1.3, back: 2.1, leg1: 3.7, leg2: 4.4, leg3: 5.9, leg4: 6.2 }[id] || 1, c ? { color: c } : null);
      p.capMat.map = p.tex; p.capMat.needsUpdate = true;
      p.sideMat.color = sideColor(p.piece, this.wood, c);
    }
  }
  // each piece's main paint, or the wood where it is mostly bare; near-repeats dropped
  ownColors() {
    const out = [];
    for (const id of ['back', 'seat', 'leg1', 'leg2', 'leg3', 'leg4']) {
      const p = this.parts[id]; if (!p) continue;
      const c = p.piece.paint_cover >= 0.5 && p.piece.paint_main_rgb ? p.piece.paint_main_rgb : hex(this.wood.col);
      if (!out.some(o => Math.abs(o[0] - c[0]) + Math.abs(o[1] - c[1]) + Math.abs(o[2] - c[2]) < 64)) out.push(c);
    }
    return out.map(c => `rgb(${c.join(',')})`);
  }
  dispose() { for (const p of Object.values(this.parts)) { p.tex.dispose(); p.mesh.geometry.dispose(); p.capMat.dispose(); p.sideMat.dispose(); } }
}
function hull2(P) {
  if (P.length < 3) return P.slice();
  const pts = P.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (const p of pts.slice().reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

// ------------------------------------------------------------------ viewer
export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
    r.outputColorSpace = THREE.SRGBColorSpace; r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 1.05;
    const s = this.scene = new THREE.Scene(); s.background = new THREE.Color('#E9E4DA');
    this.cam = new THREE.PerspectiveCamera(28, 1, 0.05, 20);
    s.add(new THREE.HemisphereLight(0xfffaf0, 0xb8ad9c, 1.15));
    const sun = this.sun = new THREE.DirectionalLight(0xfff4e6, 2.1); sun.position.set(-1.2, 2.6, 1.6);
    sun.castShadow = true; sun.shadow.mapSize.set(1024, 1024); sun.shadow.radius = 6; sun.shadow.blurSamples = 12;
    Object.assign(sun.shadow.camera, { left: -1, right: 1, top: 1, bottom: -1, near: 0.5, far: 6 }); sun.shadow.bias = -0.0005;
    s.add(sun);
    const fill = new THREE.DirectionalLight(0xe8eeff, 0.45); fill.position.set(1.5, 1.0, -1); s.add(fill);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.ShadowMaterial({ opacity: 0.16 }));
    floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; s.add(floor);
    this.yaw = 0.6; this.pitch = 0.32; this.dist = 2.3; this.target = new THREE.Vector3(0, 0.38, 0);
    this.chair = null; this.anim = null; this._bind(); this.resize();
    const loop = () => { this._tick(); this.raf = requestAnimationFrame(loop); }; loop();
    window.addEventListener('resize', () => this.resize());
  }
  resize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight; if (!w || !h) return;
    this.renderer.setSize(w, h, false); this.cam.aspect = w / h; this.cam.updateProjectionMatrix(); this.dirty = true;
  }
  setChair(ch) {
    if (this.chair) { this.scene.remove(this.chair.group); this.chair.dispose(); }
    this.chair = ch; if (!ch) return; this.scene.add(ch.group);
    const box = new THREE.Box3().setFromObject(ch.group), size = box.getSize(new THREE.Vector3());
    this.target.set(0, Math.max(0.2, size.y * 0.45), 0);
    this.dist = Math.max(1.4, Math.max(size.x, size.y, size.z) * 2.6);
    this.dirty = true;
  }
  balanceTest(done) {                           // lift upright, drop, settle into the rest pose
    const ch = this.chair; if (!ch) return; const t0 = performance.now(), fall = ch.rest.fell;
    this.anim = (now) => {
      const t = (now - t0) / 1000;
      if (t < 0.35) { ch.applyPose(ch.rest.q, 0); ch.body.position.y += 0.08 * (1 - t / 0.35) + 0.0; }
      else if (t < 0.6) { const k = (t - 0.35) / 0.25; ch.applyPose(ch.rest.q, 0); ch.body.position.y += 0.08 * (1 - k * k) * 0; }
      else { const k = Math.min(1, (t - 0.6) / (fall ? 0.9 : 0.6)), e = fall ? k * k : 1 - Math.pow(1 - k, 3); ch.applyPose(ch.rest.q, e);
        if (k >= 1) { this.anim = null; done && done(ch.verdict()); } }
      this.dirty = true;
    };
  }
  _bind() {
    const c = this.canvas, pts = new Map(); let pinch0 = 0, dist0 = 0;
    c.style.touchAction = 'none';
    c.addEventListener('pointerdown', e => { c.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch0 = Math.hypot(a[0] - b[0], a[1] - b[1]); dist0 = this.dist; } this.onTouch && this.onTouch(); });
    c.addEventListener('pointermove', e => {
      if (!pts.has(e.pointerId)) return; const p = pts.get(e.pointerId), dx = e.clientX - p[0], dy = e.clientY - p[1]; pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size === 1) { this.yaw -= dx * 0.008; this.pitch = Math.min(1.35, Math.max(0.02, this.pitch + dy * 0.006)); }
      else if (pts.size === 2) { const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch0 > 0) this.dist = Math.min(5, Math.max(0.7, dist0 * pinch0 / d)); }
      this.dirty = true;
    });
    const up = e => { pts.delete(e.pointerId); pinch0 = 0; };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', e => { e.preventDefault(); this.dist = Math.min(5, Math.max(0.7, this.dist * (e.deltaY > 0 ? 1.08 : 0.93))); this.dirty = true; }, { passive: false });
  }
  _tick() {
    if (this.anim) this.anim(performance.now());
    if (!this.dirty) return; this.dirty = false;
    const t = this.target, cp = Math.cos(this.pitch);
    this.cam.position.set(t.x + this.dist * cp * Math.sin(this.yaw), t.y + this.dist * Math.sin(this.pitch), t.z + this.dist * cp * Math.cos(this.yaw));
    this.cam.lookAt(t); this.renderer.render(this.scene, this.cam);
  }
  snapshot() { this.dirty = true; this._tick(); return this.canvas.toDataURL('image/jpeg', 0.92); }
}
