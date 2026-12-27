// Share Chair — phone version: photograph the sheet, the phone reads it and builds the chair.
import { Chair, Viewer, WOODS } from './chair.js';

const $ = id => document.getElementById(id);
const PAL = ['#3C8BC6', '#7A2E2A', '#2D5A48', '#D8A23A', '#E2532A', '#7E9A8C', '#2B3A55', '#B8577A', '#2A2724'];
const STEP = { markers: ['หามุมกระดาษ', 'Finding the corners'], light: ['ปรับแสง', 'Evening out the light'],
  back: ['อ่านพนักพิง', 'Reading the back'], seat: ['อ่านที่นั่ง', 'Reading the seat'],
  leg1: ['อ่านขา 1', 'Reading leg 1'], leg2: ['อ่านขา 2', 'Reading leg 2'], leg3: ['อ่านขา 3', 'Reading leg 3'], leg4: ['อ่านขา 4', 'Reading leg 4'] };

// ---------------------------------------------------------------- screens
function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('on', s.id === id);
  window.scrollTo(0, 0);
  if (id === 'chair' && viewer) requestAnimationFrame(() => viewer.resize());
}
function say(el, th, en) { el.textContent = th; if (en) { const s = document.createElement('span'); s.className = 'en'; s.textContent = en; el.appendChild(s); } }

// ---------------------------------------------------------------- scanner worker
let worker = null, workerReady = false, pending = null;
function startWorker() {
  if (worker) return;
  worker = new Worker('worker.js');
  worker.onmessage = e => {
    const m = e.data;
    if (m.t === 'ready') { workerReady = true; if (pending) { const p = pending; pending = null; worker.postMessage(p.msg, [p.msg.data.buffer]); } }
    else if (m.t === 'step') { const s = STEP[m.s]; if (s) say($('step'), s[0] + '…', s[1]); }
    else if (m.t === 'ref') sendRef(m.key);
    else if (m.t === 'done') onScanned(m.r);
  };
  worker.onerror = () => fail('error');
}
startWorker();
// picture of the printed sheet (wood grain or paper colour): the reader divides it out of the photo
async function sendRef(key) {
  let img = null;
  try {
    const im = new Image(); im.src = 'refs/' + key + '.jpg'; await im.decode();
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    const g = c.getContext('2d'); g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height); img = { w: c.width, h: c.height, data: d.data };
  } catch (e) { /* wood sheets are still read without it */ }
  worker.postMessage({ t: 'ref', img }, img ? [img.data.buffer] : []);
}

// ---------------------------------------------------------------- photo in
async function readPhoto(file) {
  // EXIF rotation applied; 12 MP phone photos come down to 2200 px on the long side (plenty for
  // the corner marks, and much faster)
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) { bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(file); }); }
  const W0 = bmp.width, H0 = bmp.height, f = Math.min(1, 2200 / Math.max(W0, H0));
  const c = document.createElement('canvas'); c.width = Math.round(W0 * f); c.height = Math.round(H0 * f);
  const g = c.getContext('2d'); g.drawImage(bmp, 0, 0, c.width, c.height);
  return { img: g.getImageData(0, 0, c.width, c.height), url: c.toDataURL('image/jpeg', 0.6) };
}
async function onPhoto(file) {
  if (!file) return;
  show('work'); say($('step'), 'กำลังเตรียม…', 'Getting ready'); $('workimg').src = '';
  try {
    const { img, url } = await readPhoto(file);
    $('workimg').src = url;
    if (!workerReady) say($('step'), 'กำลังเตรียมตัวอ่านภาพ ครั้งแรกอาจนานหน่อย', 'First time: loading the reader');
    const msg = { t: 'scan', w: img.width, h: img.height, data: img.data };
    if (workerReady) worker.postMessage(msg, [msg.data.buffer]); else pending = { msg };
  } catch (e) { fail('photo'); }
}
for (const id of ['cam', 'pick']) $(id).addEventListener('change', e => { onPhoto(e.target.files[0]); e.target.value = ''; });

function fail(reason) {
  const t = {
    markers: ['ไม่เห็นมุมกระดาษครบ', 'All four corner marks must be in the photo', 'ถ่ายให้เห็นสี่เหลี่ยมดำที่มุมทั้ง 4 มุม กระดาษเต็มภาพ ไม่มีเงาบัง'],
    empty: ['ยังไม่เห็นภาพวาด', 'No drawing found', 'วาดชิ้นส่วนเก้าอี้ด้วยปากกาดำในกรอบ แล้วถ่ายใหม่'],
    net: ['โหลดข้อมูลกระดาษสีไม่ได้', 'Could not load this colour sheet', 'เช็กอินเทอร์เน็ต แล้วส่งรูปอีกครั้ง'],
    photo: ['เปิดรูปนี้ไม่ได้', 'Could not open this photo', 'ลองถ่ายใหม่อีกครั้ง'],
    error: ['อ่านภาพไม่สำเร็จ', 'Something went wrong', 'ลองถ่ายใหม่อีกครั้ง'],
  }[reason] || ['อ่านภาพไม่สำเร็จ', 'Something went wrong', 'ลองถ่ายใหม่อีกครั้ง'];
  say($('errh'), t[0], t[1]); $('errp').textContent = t[2]; $('err').classList.remove('hide');
  show('home');
}

// ---------------------------------------------------------------- chair
let viewer = null, chair = null, current = null;
function onScanned(r) {
  if (!r.ok) { if (r.error) console.error(r.error); fail(r.reason); return; }
  $('err').classList.add('hide');
  current = { id: Date.now().toString(36), time: Date.now(), wood: r.wood || 'teak', color: r.color || null, pieces: r.pieces };
  openChair(current, true);
}
function openChair(rec, isNew) {
  show('chair');
  if (!viewer) { viewer = new Viewer($('view')); viewer.onTouch = () => $('hint').classList.add('fade'); }
  const wood = WOODS[rec.wood] ? rec.wood : 'teak';
  chair = new Chair({ pieces: rec.pieces }, wood);
  viewer.setChair(chair);
  say($('woodth'), rec.color ? rec.color.name_th : WOODS[wood].th); $('wooden').textContent = rec.color ? rec.color.name_en : WOODS[wood].en;
  origSwatch(chair.ownColors());
  $('verdict').textContent = ''; $('hint').classList.remove('fade');
  toOrig();
  // the chair arrives upright, then settles (or falls) the way it would on a real floor
  chair.applyPose(chair.rest.q, 0); viewer.dirty = true;
  setTimeout(() => viewer.balanceTest(v => { say($('verdict'), v.th, v.en); $('verdict').dataset.kind = v.kind; if (isNew) save(rec); }), 700);
}
$('test').addEventListener('click', () => {
  if (!chair) return; $('verdict').textContent = '';
  viewer.balanceTest(v => { say($('verdict'), v.th, v.en); $('verdict').dataset.kind = v.kind; });
});
// colours
function pickColor(spec, map, el) {
  for (const b of document.querySelectorAll('#sw button, .opt a')) b.classList.toggle('on', b === el);
  if (chair) { chair.setColors(map); viewer.dirty = true; }
}
PAL.forEach(h => { const b = document.createElement('button'); b.style.background = h; b.setAttribute('aria-label', h);
  b.addEventListener('click', () => pickColor(h, { '*': h }, b)); $('sw').appendChild(b); });
// the first circle holds the chair's own colours: tap it (or the word) to go back to the drawing
const orig = document.createElement('button'); orig.className = 'orig'; orig.setAttribute('aria-label', 'สีเดิม Original colour');
$('sw').insertBefore(orig, $('sw').firstChild);
function toOrig() { pickColor('', null, orig); $('c_orig').classList.add('on'); }
function origSwatch(a) {
  const n = a.length; if (!n) return;
  orig.style.background = n === 1 ? a[0] : 'conic-gradient(' + a.map((c, i) => `${c} ${i * 360 / n}deg ${(i + 1) * 360 / n}deg`).join(',') + ')';
}
orig.addEventListener('click', toOrig);
$('c_orig').addEventListener('click', e => { e.preventDefault(); toOrig(); });
$('c_rand').addEventListener('click', e => {
  e.preventDefault(); if (!chair) return;
  let bag = [], m = {};
  for (const id of Object.keys(chair.parts)) { if (!bag.length) bag = PAL.slice(0, 8).sort(() => Math.random() - 0.5); m[id] = bag.pop(); }
  pickColor('', m, e.currentTarget);
});
// save picture
$('savepic').addEventListener('click', e => {
  e.preventDefault(); if (!viewer) return;
  const url = viewer.snapshot(), a = document.createElement('a');
  a.href = url; a.download = 'share-chair.jpg';
  // inside a sandboxed frame downloads are refused, and iPhones save from a long press: show it
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || window.self !== window.top) { $('picimg').src = url; $('pic').classList.remove('hide'); return; }
  document.body.appendChild(a); a.click(); a.remove();
});
$('pic').addEventListener('click', () => $('pic').classList.add('hide'));
$('again').addEventListener('click', e => { e.preventDefault(); show('home'); listMine(); });

// ---------------------------------------------------------------- my chairs (kept in this phone only)
function db() {
  return new Promise((res, rej) => { const q = indexedDB.open('sharechair', 1); q.onupgradeneeded = () => q.result.createObjectStore('chairs', { keyPath: 'id' }); q.onsuccess = () => res(q.result); q.onerror = rej; });
}
async function save(rec) {
  try {
    rec.thumb = viewer.snapshot();
    const d = await db(), tx = d.transaction('chairs', 'readwrite'), st = tx.objectStore('chairs'); st.put(rec);
    const all = await new Promise(r => { const q = st.getAll(); q.onsuccess = () => r(q.result); });
    all.sort((a, b) => b.time - a.time).slice(24).forEach(o => st.delete(o.id));
  } catch (e) { /* private mode: no storage, fine */ }
}
async function listMine() {
  let all = [];
  try { const d = await db(); all = await new Promise(r => { const q = d.transaction('chairs').objectStore('chairs').getAll(); q.onsuccess = () => r(q.result); }); } catch (e) { }
  all.sort((a, b) => b.time - a.time);
  const box = $('mine'); box.innerHTML = '';
  $('minesec').classList.toggle('hide', !all.length);
  for (const rec of all) {
    const b = document.createElement('button'); b.className = 'th';
    const im = document.createElement('img'); im.src = rec.thumb || ''; im.alt = ''; b.appendChild(im);
    b.addEventListener('click', () => openChair(rec, false)); box.appendChild(b);
  }
}
listMine();
show('home');
