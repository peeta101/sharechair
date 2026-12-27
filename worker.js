// Share Chair — the scan runs here, off the page thread, so the page stays smooth.
/* global cv, ShareChairScan */
self.importScripts('opencv.js', 'scan.js');
let ready = null, layout = null;
function cvReady() {
  if (ready) return ready;
  ready = new Promise(res => {
    const done = c => { ShareChairScan.setCV(c); self.cv = c; res(); };
    if (self.cv instanceof Promise) self.cv.then(done);
    else if (self.cv && self.cv.Mat) done(self.cv);
    else self.cv.onRuntimeInitialized = () => done(self.cv);
  });
  return ready;
}
cvReady().then(() => self.postMessage({ t: 'ready' }));
// the page decodes the printed sheet's picture for us (works on every phone)
let refWait = null;
const getRef = sheet => new Promise(res => { refWait = res; self.postMessage({ t: 'ref', key: sheet.key }); });
self.onmessage = async e => {
  const m = e.data;
  if (m.t === 'ref') { if (refWait) { const f = refWait; refWait = null; f(m.img); } return; }
  if (m.t !== 'scan') return;
  await cvReady();
  if (!layout) layout = await (await fetch('layout.json')).json();
  let M = null;
  try {
    M = new cv.Mat(m.h, m.w, cv.CV_8UC4); M.data.set(m.data);
    const r = await ShareChairScan.scanSheet(M, layout, s => self.postMessage({ t: 'step', s }), getRef);
    const tr = [];
    if (r.pieces) for (const p of Object.values(r.pieces)) { delete p.debug; tr.push(p.texture.buffer, p.engrave.buffer); }
    if (r.warped) tr.push(r.warped.buffer);
    self.postMessage({ t: 'done', r }, tr);
  } catch (err) {
    self.postMessage({ t: 'done', r: { ok: false, reason: 'error', error: String(err && err.stack || err) } });
  } finally { if (M) M.delete(); }
};
