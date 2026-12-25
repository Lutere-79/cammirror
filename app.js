// CamMirror web : la caméra arrière d'un iPhone affichée sur un autre appareil.
// Vidéo en WebRTC, directement d'appareil à appareil. Le serveur PeerJS public
// ne sert qu'à se trouver (quelques messages au démarrage), jamais à transporter l'image.
'use strict';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// --- Code privé de la maison -------------------------------------------------
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let s = '';
  bytes.forEach((b, i) => { s += ALPHABET[b % ALPHABET.length]; if (i === 3 || i === 7) s += '-'; });
  return s;
}
const validCode = (c) => /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(c || '');

let code = (params.get('c') || '').toLowerCase();
let isNewCode = false;
if (!validCode(code)) code = localStorage.getItem('cm.code') || '';
if (!validCode(code)) { code = newCode(); isNewCode = true; }
localStorage.setItem('cm.code', code);
if (params.get('c') !== code) {
  params.set('c', code);
  history.replaceState(null, '', location.pathname + '?' + params.toString());
}
const shareUrl = location.origin + location.pathname + '?c=' + code;
const CAMERA_ID = 'cammirror-' + code.replace(/-/g, '');

// Options PeerJS (les paramètres srv/port ne servent qu'aux tests).
function peerOptions() {
  const o = {
    debug: 1,
    config: { iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ] },
  };
  if (params.get('srv')) {
    o.host = params.get('srv'); o.port = +(params.get('port') || 9000);
    o.path = '/'; o.secure = location.protocol === 'https:';
  }
  return o;
}

// --- Navigation entre écrans --------------------------------------------------
const screens = ['setup', 'choose', 'camera', 'monitor', 'settings'];
function show(name) { screens.forEach((s) => $(s).classList.toggle('hidden', s !== name)); }

let role = localStorage.getItem('cm.role');
function start() {
  if (params.get('role') === 'camera' || params.get('role') === 'monitor') role = params.get('role');
  window.role = role;
  if (role === 'camera') startCamera();
  else if (role === 'monitor') startMonitor();
  else show('choose');
}
function pickRole(r) { localStorage.setItem('cm.role', r); location.reload(); }

$('pickCamera').onclick = () => pickRole('camera');
$('pickMonitor').onclick = () => pickRole('monitor');
$('setupLink').textContent = shareUrl;
$('setupCode').textContent = code;
$('settingsCode').textContent = code;
async function copyLink(btn) {
  try {
    if (navigator.share && /iPhone|iPad|Android/.test(navigator.userAgent)) {
      await navigator.share({ title: 'CamMirror', url: shareUrl });
    } else {
      await navigator.clipboard.writeText(shareUrl);
      btn.textContent = 'Lien copié ✓';
    }
  } catch (e) { /* partage annulé */ }
}
$('copyLink').onclick = (e) => copyLink(e.currentTarget);
$('shareLink').onclick = (e) => copyLink(e.currentTarget);
$('setupContinue').onclick = () => { localStorage.setItem('cm.setupDone', '1'); start(); };
document.querySelectorAll('[data-action="settings"]').forEach((b) => {
  b.onclick = (e) => { e.stopPropagation(); show('settings'); };
});
$('closeSettings').onclick = () => location.reload();
$('switchRole').onclick = () => { localStorage.removeItem('cm.role'); location.reload(); };

// Garder l'écran allumé (Safari 16.4+).
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } } catch (e) { /* refusé : sans gravité */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });

// =============================================================================
// CAMÉRA : l'iPhone qui filme
// =============================================================================
// Réglages de la caméra : mémorisés sur l'iPhone qui filme, modifiables depuis
// l'iPhone lui-même ou depuis n'importe quel écran connecté.
// Seuls les réglages que Safari expose réellement sont proposés (getCapabilities).
const RES = {
  720: { width: 1280, height: 720, label: '720p', bitrate: 3_000_000 },
  1080: { width: 1920, height: 1080, label: 'HD', bitrate: 6_000_000 },
  2160: { width: 3840, height: 2160, label: '4K', bitrate: 16_000_000 },
};
const FPS = [25, 30, 50, 60];
const DEFAULTS = { lens: 'wide', zoom: 1, res: '1080', fps: 30, wb: 'auto', kelvin: 5000,
  exp: 'auto', expComp: 0, focus: 'auto', torch: false };
let cam = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('cm.cam') || '{}') };
let lenses = {};        // { ultra: deviceId, wide: deviceId, tele: deviceId }
let localStream = null;
let restarting = false;
const viewers = new Map(); // id -> { conn, call }

function camStatus(text, ok) {
  $('camStatus').textContent = text;
  $('camStatus').classList.toggle('ok', !!ok);
}
function updateCamStatus() {
  const n = [...viewers.values()].filter((v) => v.call).length;
  if (n === 0) camStatus('En attente');
  else camStatus(n === 1 ? '● 1 écran' : `● ${n} écrans`, true);
}
const videoTrack = () => localStream && localStream.getVideoTracks()[0];

// Trouver les objectifs arrière de l'iPhone d'après leur nom
// (« Caméra arrière », « … ultra grand-angle », « … téléobjectif »).
async function findLenses() {
  const found = {};
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    for (const d of devs) {
      const l = d.label.toLowerCase();
      if (/front|avant|facetime/.test(l)) continue;
      if (/dual|double|triple|trois|objectifs/.test(l)) continue; // caméras virtuelles qui changent d'objectif seules
      if (/ultra/.test(l)) found.ultra = found.ultra || d.deviceId;
      else if (/t[ée]l[ée]/.test(l)) found.tele = found.tele || d.deviceId;
      else if (/back|arri[èe]re|rear/.test(l)) found.wide = found.wide || d.deviceId;
    }
  } catch (e) {}
  lenses = found;
}

async function openCamera() {
  const r = RES[cam.res] || RES[1080];
  const video = { width: { ideal: r.width }, height: { ideal: r.height },
    frameRate: { ideal: cam.fps, max: cam.fps } };
  const devLens = cam.lens === 'x2' ? 'wide' : cam.lens;
  if (lenses[devLens]) video.deviceId = { exact: lenses[devLens] };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: video.deviceId ? video : { ...video, facingMode: { exact: 'environment' } } });
  } catch (e) {
    if (e.name === 'NotAllowedError') throw e;
    // Ordinateur ou appareil sans caméra arrière : on prend la caméra disponible.
    delete video.deviceId;
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
  }
  const track = stream.getVideoTracks()[0];
  try { track.contentHint = 'motion'; } catch (e) {}
  track.addEventListener('ended', () => { if (!restarting && !document.hidden) restartCamera(); });
  return stream;
}

function capsOf(track) {
  try { return (track && track.getCapabilities) ? track.getCapabilities() : {}; } catch (e) { return {}; }
}

// Applique zoom, balance des blancs, exposition, mise au point et torche.
async function applyImageSettings() {
  const track = videoTrack();
  if (!track) return;
  const c = capsOf(track);
  const want = {};
  if (c.zoom) {
    const z = cam.lens === 'x2' ? Math.max(cam.zoom, 2) : cam.zoom;
    want.zoom = Math.min(c.zoom.max, Math.max(c.zoom.min, z));
  }
  if (c.whiteBalanceMode) {
    const manual = cam.wb !== 'auto';
    const mode = manual ? 'manual' : 'continuous';
    if (c.whiteBalanceMode.includes(mode)) want.whiteBalanceMode = mode;
    if (cam.wb === 'kelvin' && c.colorTemperature) {
      want.colorTemperature = Math.min(c.colorTemperature.max, Math.max(c.colorTemperature.min, cam.kelvin));
    }
  }
  if (c.exposureMode) {
    const mode = cam.exp === 'manual' ? 'manual' : 'continuous';
    if (c.exposureMode.includes(mode)) want.exposureMode = mode;
  }
  if (c.exposureCompensation) {
    want.exposureCompensation = Math.min(c.exposureCompensation.max, Math.max(c.exposureCompensation.min, cam.expComp));
  }
  if (c.focusMode) {
    const mode = cam.focus === 'lock' ? 'manual' : 'continuous';
    if (c.focusMode.includes(mode)) want.focusMode = mode;
  }
  if (c.torch) want.torch = !!cam.torch;
  if (!Object.keys(want).length) return;
  try { await track.applyConstraints({ advanced: [want] }); }
  catch (e) {
    // Certains navigateurs refusent la forme « advanced » : on essaie réglage par réglage.
    for (const [k, v] of Object.entries(want)) {
      try { await track.applyConstraints({ advanced: [{ [k]: v }] }); }
      catch (e2) { try { await track.applyConstraints({ [k]: v }); } catch (e3) {} }
    }
  }
}

function applyBitrate(pc) {
  const r = RES[cam.res] || RES[1080];
  const bitrate = Math.round(r.bitrate * Math.max(1, cam.fps / 30));
  pc.getSenders().forEach((s) => {
    if (!s.track || s.track.kind !== 'video') return;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = bitrate;
    p.encodings[0].maxFramerate = cam.fps;
    s.setParameters(p).catch(() => {});
  });
}

async function restartCamera() {
  if (restarting) return;
  restarting = true;
  try {
    // iOS ne filme qu'avec une caméra à la fois : on coupe l'ancienne d'abord.
    if (localStream) localStream.getTracks().forEach((t) => t.stop());
    localStream = await openCamera();
    $('localVideo').srcObject = localStream;
    await applyImageSettings();
    const track = videoTrack();
    for (const v of viewers.values()) {
      if (!v.call || !v.call.peerConnection) continue;
      for (const s of v.call.peerConnection.getSenders()) {
        if (s.track === null || s.track.kind === 'video') await s.replaceTrack(track).catch(() => {});
      }
      applyBitrate(v.call.peerConnection);
    }
  } catch (e) {
    camStatus('Caméra indisponible : ' + e.name);
  } finally {
    restarting = false;
    broadcastState();
  }
}

// Description des réglages disponibles, envoyée aux écrans et utilisée par le panneau.
function camState() {
  const track = videoTrack();
  const c = capsOf(track);
  let s = {};
  try { s = track ? track.getSettings() : {}; } catch (e) {}
  const lensList = [];
  if (lenses.ultra) lensList.push('ultra');
  if (lenses.wide || !Object.keys(lenses).length) lensList.push('wide');
  if (c.zoom && c.zoom.max >= 2) lensList.push('x2');
  if (lenses.tele) lensList.push('tele');
  const maxW = c.width ? c.width.max : 1920;
  const maxF = c.frameRate ? c.frameRate.max : 30;
  return {
    t: 'state',
    cam,
    lenses: lensList,
    res: Object.keys(RES).filter((k) => RES[k].width <= Math.max(maxW, c.height ? c.height.max : 0) || k === '720'),
    fps: FPS.filter((f) => f <= Math.max(30, Math.round(maxF))),
    zoom: c.zoom ? { min: c.zoom.min, max: Math.min(c.zoom.max, 15), step: c.zoom.step || 0.1 } : null,
    wbLock: !!(c.whiteBalanceMode && c.whiteBalanceMode.includes('manual')),
    kelvin: c.colorTemperature ? { min: c.colorTemperature.min, max: c.colorTemperature.max } : null,
    expManual: !!(c.exposureMode && c.exposureMode.includes('manual')),
    expComp: c.exposureCompensation || null,
    focusLock: !!(c.focusMode && c.focusMode.includes('manual')),
    torch: !!c.torch,
    actual: { w: s.width, h: s.height, fps: s.frameRate ? Math.round(s.frameRate) : null },
    rec: { on: rec.on, elapsed: rec.on ? (Date.now() - rec.start) / 1000 : 0,
      remain: rec.on && rec.remain != null ? rec.remain - (Date.now() - rec.start) / 1000 : rec.remain,
      clips: clipsCache.length },
  };
}

function broadcastState() {
  const st = camState();
  for (const v of viewers.values()) if (v.conn.open) v.conn.send(st);
  if (!$('camPanel').classList.contains('hidden')) showPanel($('camPanel'), st, setCam);
}

// Changement d'un réglage (depuis l'iPhone ou depuis un écran).
let applyTimer = null;
function setCam(key, value) {
  if (key === 'rec') { if (value) startRec(); else stopRec(); return; }
  if (!(key in DEFAULTS)) return;
  // Changer d'objectif, de définition ou d'images/s relance la caméra : interdit pendant l'enregistrement.
  if (rec.on && ['lens', 'res', 'fps'].includes(key)) { broadcastState(); return; }
  const prev = cam[key];
  cam[key] = value;
  if (key === 'lens') cam.zoom = value === 'x2' ? 2 : 1;
  localStorage.setItem('cm.cam', JSON.stringify(cam));
  if (['lens', 'res', 'fps'].includes(key)) {
    if (prev !== value || key === 'lens') restartCamera();
  } else {
    clearTimeout(applyTimer);
    applyTimer = setTimeout(() => applyImageSettings().then(broadcastState), 60);
  }
}

// --- Enregistrement (sur l'iPhone qui filme, en pleine qualité) ------------------
// Les morceaux sont écrits au fil de l'eau dans le stockage du navigateur (IndexedDB),
// pas en mémoire : un long enregistrement ne fait pas planter la page, et une coupure
// garde ce qui a déjà été filmé.
const REC_BITRATE = { 720: 6_000_000, 1080: 12_000_000, 2160: 30_000_000 };
let recorder = null;
const rec = { on: false, start: 0, clip: null, seq: 0, bytes: 0, remain: null };
let clipsCache = [];

let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('cammirror', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('clips', { keyPath: 'id' });
      r.result.createObjectStore('chunks', { keyPath: ['clip', 'seq'] });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function dbDo(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const out = fn(tx.objectStore(store));
    tx.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    tx.onerror = () => rej(tx.error);
  });
}
async function listClips() {
  clipsCache = (await dbDo('clips', 'readonly', (s) => s.getAll())) || [];
  clipsCache.sort((a, b) => b.id - a.id);
  return clipsCache;
}
async function clipBlob(clip) {
  const range = IDBKeyRange.bound([clip.id, 0], [clip.id, Infinity]);
  const parts = await dbDo('chunks', 'readonly', (s) => s.getAll(range));
  return new Blob(parts.map((p) => p.blob), { type: clip.mime });
}
async function deleteClip(id) {
  await dbDo('chunks', 'readwrite', (s) => s.delete(IDBKeyRange.bound([id, 0], [id, Infinity])));
  await dbDo('clips', 'readwrite', (s) => s.delete(id));
  await listClips();
  renderClips();
  updateRemaining();
}

function recMime() {
  const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  return types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}
const recBitrate = () => Math.round((REC_BITRATE[cam.res] || REC_BITRATE[1080]) * Math.max(1, cam.fps / 30));

async function updateRemaining() {
  try {
    const e = await navigator.storage.estimate();
    const free = Math.max(0, (e.quota || 0) - (e.usage || 0));
    rec.remain = e.quota ? Math.floor(free * 8 / recBitrate()) : null;
  } catch (err) { rec.remain = null; }
  updateRecUI();
}

async function startRec() {
  if (rec.on) return;
  const track = videoTrack();
  if (!window.MediaRecorder || !track) { camStatus('Enregistrement non disponible'); return; }
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
  const mime = recMime();
  const id = Date.now();
  try {
    recorder = new MediaRecorder(new MediaStream([track]),
      mime ? { mimeType: mime, videoBitsPerSecond: recBitrate() } : { videoBitsPerSecond: recBitrate() });
  } catch (e) { camStatus('Enregistrement impossible : ' + e.name); return; }
  Object.assign(rec, { on: true, start: Date.now(), clip: id, seq: 0, bytes: 0 });
  const clip = { id, mime: recorder.mimeType || mime || 'video/mp4', size: 0, dur: 0,
    label: `${RES[cam.res].label} · ${cam.fps} i/s` };
  await dbDo('clips', 'readwrite', (s) => s.put(clip));
  let writes = Promise.resolve();
  recorder.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    const seq = rec.seq++;
    rec.bytes += ev.data.size;
    const blob = ev.data;
    writes = writes.then(() => dbDo('chunks', 'readwrite', (s) => s.put({ clip: id, seq, blob })))
      .catch(() => { camStatus('Stockage plein : arrêt'); stopRec(); });
  };
  recorder.onstop = async () => {
    await writes;
    clip.size = rec.bytes;
    clip.dur = Math.round((Date.now() - rec.start) / 1000);
    await dbDo('clips', 'readwrite', (s) => s.put(clip));
    rec.on = false;
    recorder = null;
    await listClips();
    renderClips();
    updateRemaining();
    broadcastState();
    $('clipsBtn').classList.add('attention');
  };
  recorder.start(1000);
  updateRecUI();
  updateRemaining();
  broadcastState();
}
function stopRec() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}
function toggleRec() { if (rec.on) stopRec(); else startRec(); }

const fmtDur = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0');
};
const fmtRemain = (s) => {
  if (s == null) return '';
  if (s > 3600 * 10) return 'reste > 10 h';
  if (s >= 3600) return `reste ≈ ${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  return `reste ≈ ${Math.floor(s / 60)} min`;
};
function updateRecUI() {
  const btn = $('recBtn');
  btn.classList.toggle('on', rec.on);
  const pill = $('recPill');
  if (rec.on) {
    pill.textContent = `● REC ${fmtDur((Date.now() - rec.start) / 1000)}  ${fmtRemain(rec.remainLive)}`;
    pill.classList.add('rec');
  } else {
    pill.textContent = fmtRemain(rec.remain);
    pill.classList.remove('rec');
  }
  pill.classList.toggle('hidden', !pill.textContent);
}
// Pendant l'enregistrement, « reste » = espace libre mesuré au départ, moins ce qui est écrit.
setInterval(() => {
  if (!$('recBtn') || role !== 'camera') return;
  if (rec.on && rec.remain != null) {
    rec.remainLive = rec.remain - (Date.now() - rec.start) / 1000;
  }
  updateRecUI();
}, 500);

async function saveClip(clip, btn) {
  const blob = await clipBlob(clip);
  const ext = clip.mime.includes('mp4') ? 'mp4' : 'webm';
  const d = new Date(clip.id);
  const p = (n) => String(n).padStart(2, '0');
  const name = `CamMirror ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}h${p(d.getMinutes())}.${ext}`;
  const file = new File([blob], name, { type: clip.mime });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] }); // iPhone : « Enregistrer la vidéo » → Photos
      if (btn) btn.textContent = 'Partagé ✓';
      return;
    }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function renderClips() {
  const el = $('clipsPanel');
  $('clipsBtn').textContent = `🎞 ${clipsCache.length}`;
  $('clipsBtn').classList.toggle('hidden', !clipsCache.length);
  if (el.classList.contains('hidden')) return;
  const mb = (b) => (b / 1e6 >= 1000 ? (b / 1e9).toFixed(1).replace('.', ',') + ' Go' : b < 1e6 ? '< 1 Mo' : Math.round(b / 1e6) + ' Mo');
  el.innerHTML = `<div class="ph"><b>Vidéos sur cet iPhone</b><button class="pill" data-close>Fermer</button></div>
    <p class="na">« Enregistrer » ouvre le menu de partage : choisis « Enregistrer la vidéo » pour la mettre dans Photos.
    Supprime-la ici ensuite pour libérer la place.</p>` +
    (clipsCache.length ? clipsCache.map((c) => `<div class="row clip">
      <div class="rt">${new Date(c.id).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
      <span>${fmtDur(c.dur)} · ${mb(c.size)} · ${c.label || ''}</span></div>
      <div class="seg"><button data-save="${c.id}">Enregistrer</button><button data-del="${c.id}" class="danger">Supprimer</button></div>
    </div>`).join('') : '<p class="na">Aucune vidéo.</p>');
  el.onclick = (e) => e.stopPropagation();
  el.querySelector('[data-close]').onclick = () => el.classList.add('hidden');
  el.querySelectorAll('[data-save]').forEach((b) => {
    b.onclick = () => saveClip(clipsCache.find((c) => c.id === +b.dataset.save), b);
  });
  el.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.confirm) deleteClip(+b.dataset.del);
      else { b.dataset.confirm = '1'; b.textContent = 'Confirmer ?'; }
    };
  });
}

function setupRecording() {
  $('recBtn').onclick = (e) => { e.stopPropagation(); toggleRec(); };
  $('clipsBtn').onclick = (e) => {
    e.stopPropagation();
    $('clipsBtn').classList.remove('attention');
    $('clipsPanel').classList.toggle('hidden');
    renderClips();
  };
  listClips().then(renderClips);
  updateRemaining();
  setInterval(() => { if (rec.on) { broadcastState(); } }, 5000);
}

async function startCamera() {
  show('camera');
  $('camStartBtn').onclick = () => { $('camStart').classList.add('hidden'); startCamera(); };
  $('camSettingsBtn').onclick = (e) => {
    e.stopPropagation();
    $('camPanel').classList.toggle('hidden');
    if (!$('camPanel').classList.contains('hidden')) showPanel($('camPanel'), camState(), setCam);
  };
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    camStatus('Ouvre cette page en https dans Safari');
    return;
  }
  try {
    localStream = await openCamera();
  } catch (e) {
    camStatus(e.name === 'NotAllowedError' ? 'Accès à la caméra refusé' : 'Caméra indisponible');
    $('camStart').classList.remove('hidden');
    return;
  }
  // Les noms des objectifs ne sont visibles qu'après l'autorisation : on les cherche maintenant,
  // puis on rouvre sur l'objectif mémorisé si besoin.
  await findLenses();
  const devLens = cam.lens === 'x2' ? 'wide' : cam.lens;
  if (!lenses[devLens] && cam.lens !== 'x2') cam.lens = 'wide';
  const curId = videoTrack().getSettings().deviceId;
  if (lenses[devLens] && curId !== lenses[devLens]) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = await openCamera();
  }
  $('localVideo').srcObject = localStream;
  await applyImageSettings();
  keepAwake();
  connectCameraPeer();
  setupRecording();

  // iOS coupe la caméra quand la page passe en arrière-plan : on la relance au retour.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const t = videoTrack();
    if (!t || t.readyState === 'ended' || t.muted) restartCamera();
    if (cameraPeer && cameraPeer.disconnected && !cameraPeer.destroyed) cameraPeer.reconnect();
  });

  // Battement de cœur vers les écrans pour qu'ils détectent une coupure.
  setInterval(() => {
    for (const v of viewers.values()) if (v.conn.open) v.conn.send({ t: 'ping' });
  }, 2000);
}

// --- Panneau de réglages (le même sur l'iPhone qui filme et sur les écrans) ----
// Ne pas redessiner le panneau pendant qu'on fait glisser un curseur.
function showPanel(el, st, set) {
  if (el.dataset.dragging === '1') { el._pending = st; return; }
  renderPanel(el, st, set);
  if (!el._dragInit) {
    el._dragInit = true;
    el.addEventListener('pointerdown', (e) => { if (e.target.type === 'range') el.dataset.dragging = '1'; });
    const up = () => {
      if (el.dataset.dragging !== '1') return;
      el.dataset.dragging = '';
      if (el._pending) { const p = el._pending; el._pending = null; setTimeout(() => showPanel(el, p, set), 300); }
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }
}
const LENS_LABEL = { ultra: '0,5×', wide: '1×', x2: '2×', tele: 'Télé' };
function renderPanel(el, st, set) {
  const c = st.cam;
  const seg = (key, items) => `<div class="seg">${items.map(([v, label]) =>
    `<button data-k="${key}" data-v="${v}" class="${String(c[key]) === String(v) ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  const row = (title, body, note) => `<div class="row"><div class="rt">${title}${note ? `<span>${note}</span>` : ''}</div>${body}</div>`;
  const slider = (key, min, max, step, val, fmt) =>
    `<div class="sl"><input type="range" data-k="${key}" min="${min}" max="${max}" step="${step}" value="${val}"><output>${fmt(val)}</output></div>`;
  let h = '';
  h += row('Objectif', seg('lens', st.lenses.map((l) => [l, LENS_LABEL[l]])));
  if (st.zoom) {
    const fmtZ = (v) => (+v).toFixed(1).replace('.', ',') + '×';
    h += row('Zoom', slider('zoom', st.zoom.min, st.zoom.max, Math.max(0.1, st.zoom.step), c.zoom, fmtZ));
  } else h += row('Zoom', '<p class="na">Non disponible sur cet appareil</p>');
  h += row('Définition', seg('res', st.res.map((r) => [r, RES[r].label])),
    st.actual.w ? `réel : ${st.actual.w}×${st.actual.h}` : '');
  h += row('Images / s', seg('fps', st.fps.map((f) => [f, f])), st.actual.fps ? `réel : ${st.actual.fps}` : '');
  const wbItems = [['auto', 'Auto']];
  if (st.wbLock) wbItems.push(['lock', 'Bloquée']);
  if (st.kelvin) wbItems.push(['kelvin', 'Kelvin']);
  let wb = seg('wb', wbItems);
  if (st.kelvin && c.wb === 'kelvin') {
    const kmin = Math.max(3000, Math.ceil(st.kelvin.min / 200) * 200);
    const kmax = Math.min(7000, Math.floor(st.kelvin.max / 200) * 200);
    wb += slider('kelvin', kmin, kmax, 200, c.kelvin, (v) => v + ' K');
  }
  h += row('Balance des blancs', wb, st.kelvin ? '' : (st.wbLock ? 'Kelvin non géré par Safari' : 'non réglable ici'));
  let ex = st.expManual ? seg('exp', [['auto', 'Auto'], ['manual', st.expComp ? 'Manuelle' : 'Bloquée']]) : '';
  if (st.expComp) {
    const fmtE = (v) => ((+v > 0 ? '+' : '') + (+v).toFixed(1)).replace('.', ',') + ' IL';
    ex += slider('expComp', st.expComp.min, st.expComp.max, st.expComp.step || 0.1, c.expComp, fmtE);
  }
  h += row('Exposition', ex || '<p class="na">Automatique (Safari ne permet pas le réglage manuel)</p>');
  if (st.focusLock) h += row('Mise au point', seg('focus', [['auto', 'Auto'], ['lock', 'Bloquée']]));
  if (st.torch) h += row('Lampe', seg('torch', [[false, 'Éteinte'], [true, 'Allumée']]));
  const locked = st.rec && st.rec.on;
  if (locked) h = '<p class="na">Pendant l\u2019enregistrement, objectif, définition et images/s sont bloqués.</p>' + h;
  el.innerHTML = `<div class="ph"><b>Réglages caméra</b><button class="pill" data-close>Fermer</button></div>${h}`;

  el.querySelector('[data-close]').onclick = (e) => { e.stopPropagation(); el.classList.add('hidden'); };
  el.onclick = (e) => e.stopPropagation();
  el.querySelectorAll('.seg button').forEach((b) => {
    if (locked && ['lens', 'res', 'fps'].includes(b.dataset.k)) b.disabled = true;
    b.onclick = () => {
      let v = b.dataset.v;
      if (v === 'true' || v === 'false') v = v === 'true';
      else if (b.dataset.k === 'fps') v = +v;
      b.parentNode.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      set(b.dataset.k, v);
    };
  });
  el.querySelectorAll('input[type=range]').forEach((inp) => {
    const out = inp.nextElementSibling;
    const fmt = { zoom: (v) => (+v).toFixed(1).replace('.', ',') + '×', kelvin: (v) => v + ' K',
      expComp: (v) => ((+v > 0 ? '+' : '') + (+v).toFixed(1)).replace('.', ',') + ' IL' }[inp.dataset.k];
    let last = 0;
    inp.oninput = () => {
      out.textContent = fmt(inp.value);
      if (Date.now() - last > 120) { last = Date.now(); set(inp.dataset.k, +inp.value); }
    };
    inp.onchange = () => set(inp.dataset.k, +inp.value);
  });
}

let cameraPeer = null;
function connectCameraPeer() {
  camStatus('Connexion…');
  const peer = new Peer(CAMERA_ID, peerOptions());
  cameraPeer = peer;
  peer.on('open', updateCamStatus);
  peer.on('disconnected', () => {
    // Perte du serveur de rendez-vous : les écrans déjà connectés continuent.
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
  });
  peer.on('error', (err) => {
    if (err.type === 'unavailable-id') {
      // Une ancienne session de cette caméra est encore enregistrée : on réessaie.
      camStatus('Reconnexion…');
      peer.destroy();
      setTimeout(connectCameraPeer, 3000);
    } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
      camStatus('Pas de connexion internet ?');
      setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 3000);
    }
  });
  // Un écran se présente : on lui envoie l'image.
  peer.on('connection', (conn) => {
    conn.on('open', () => {
      const prev = viewers.get(conn.peer);
      if (prev) { prev.call && prev.call.close(); prev.conn.close(); }
      const call = peer.call(conn.peer, localStream);
      const entry = { conn, call };
      conn.send(camState());
      conn.on('data', (d) => { if (d && d.t === 'set') setCam(d.k, d.v); });
      viewers.set(conn.peer, entry);
      const pc = call.peerConnection;
      if (pc) {
        pc.addEventListener('connectionstatechange', () => {
          if (pc.connectionState === 'connected') applyBitrate(pc);
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop();
        });
      }
      const drop = () => {
        if (viewers.get(conn.peer) !== entry) return;
        viewers.delete(conn.peer);
        call.close(); conn.close();
        updateCamStatus();
      };
      call.on('close', drop);
      call.on('error', drop);
      conn.on('close', drop);
      updateCamStatus();
    });
  });
}

// =============================================================================
// ÉCRAN : iPad, autre iPhone, ordinateur
// =============================================================================
let monPeer = null, monConn = null, monCall = null, lastPing = 0, retryTimer = null, monState = null, monStateAt = 0;
function updateMonRec() {
  const r = monState && monState.rec;
  const btn = $('monRecBtn'), pill = $('monRecPill');
  btn.classList.toggle('hidden', !r);
  if (!r) { pill.classList.add('hidden'); return; }
  btn.classList.toggle('on', r.on);
  btn.textContent = r.on ? '■ STOP' : '● REC';
  const dt = (Date.now() - monStateAt) / 1000;
  pill.textContent = r.on ? `● REC ${fmtDur(r.elapsed + dt)}  ${fmtRemain(r.remain != null ? r.remain - dt : null)}`
    : fmtRemain(r.remain);
  pill.classList.toggle('rec', r.on);
  pill.classList.toggle('hidden', !pill.textContent);
}
setInterval(() => { if (role === 'monitor' && monState) updateMonRec(); }, 500);
function remoteSet(k, v) {
  if (monConn && monConn.open) monConn.send({ t: 'set', k, v });
}

function monStatus(text) {
  $('monStatus').textContent = text;
  $('monWaiting').classList.remove('hidden');
}

function startMonitor() {
  show('monitor');
  setupMonitorControls();
  keepAwake();
  monPeer = new Peer(peerOptions());
  monPeer.on('open', () => tryConnect());
  monPeer.on('disconnected', () => {
    setTimeout(() => { if (!monPeer.destroyed && monPeer.disconnected) monPeer.reconnect(); }, 2000);
  });
  monPeer.on('error', (err) => {
    if (err.type === 'peer-unavailable') { monStatus('En attente de la caméra…'); scheduleRetry(2000); }
    else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
      monStatus('Pas de connexion internet ?');
      setTimeout(() => { if (!monPeer.destroyed && monPeer.disconnected) monPeer.reconnect(); }, 3000);
      scheduleRetry(4000);
    }
  });
  monPeer.on('call', (call) => {
    if (monCall) monCall.close();
    monCall = call;
    call.answer();
    call.on('stream', (stream) => {
      const v = $('remoteVideo');
      v.srcObject = stream;
      v.play().catch(() => monStatus('Touche l\u2019écran pour afficher l\u2019image'));
    });
    call.on('close', () => { if (monCall === call) lost(); });
  });
  monPeer.on('open', () => monStatus('Recherche de la caméra…'));

  // Surveillance : sans nouvelles de la caméra pendant 7 s, on se reconnecte.
  setInterval(() => {
    if (monConn && monConn.open && lastPing && Date.now() - lastPing > 7000) lost();
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (!monConn || !monConn.open)) tryConnect();
  });
}

function scheduleRetry(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(tryConnect, ms);
}

function tryConnect() {
  clearTimeout(retryTimer);
  if (!monPeer || monPeer.destroyed) return;
  if (monPeer.disconnected) { monPeer.reconnect(); scheduleRetry(2000); return; }
  if (monConn) monConn.close();
  lastPing = 0;
  const conn = monPeer.connect(CAMERA_ID, { reliable: true });
  monConn = conn;
  conn.on('open', () => { lastPing = Date.now(); });
  conn.on('data', (d) => {
    lastPing = Date.now();
    if (d && d.t === 'state') {
      monState = d;
      monStateAt = Date.now();
      updateMonRec();
      $('monCamBtn').classList.remove('hidden');
      if (!$('monPanel').classList.contains('hidden')) showPanel($('monPanel'), d, remoteSet);
    }
  });
  conn.on('close', () => { if (monConn === conn) lost(); });
  // Si rien ne se passe en 10 s (réseau bloqué…), on recommence.
  scheduleRetry(10000);
  const check = setInterval(() => {
    if (monConn !== conn) return clearInterval(check);
    if (isPlaying()) { clearTimeout(retryTimer); clearInterval(check); }
  }, 500);
}

function isPlaying() {
  const v = $('remoteVideo');
  return v.srcObject && v.readyState >= 2 && !v.paused;
}

function lost() {
  if (monCall) { const c = monCall; monCall = null; c.close(); }
  if (monConn) { const c = monConn; monConn = null; c.close(); }
  $('remoteVideo').srcObject = null;
  $('monFps').classList.add('hidden');
  $('monCamBtn').classList.add('hidden');
  $('monPanel').classList.add('hidden');
  monState = null; updateMonRec();
  monStatus('Caméra déconnectée, reconnexion…');
  scheduleRetry(1500);
}

function setupMonitorControls() {
  const v = $('remoteVideo');
  const state = JSON.parse(localStorage.getItem('cm.view') || '{}');
  const apply = () => {
    v.style.transform = `${state.rotate ? 'rotate(180deg) ' : ''}${state.mirror ? 'scaleX(-1)' : ''}`;
    v.classList.toggle('fill', !!state.fill);
    $('btnMirror').classList.toggle('on', !!state.mirror);
    $('btnRotate').classList.toggle('on', !!state.rotate);
    $('btnFit').textContent = state.fill ? 'Ajuster' : 'Remplir';
    localStorage.setItem('cm.view', JSON.stringify(state));
  };
  const toggle = (k) => (e) => { e.stopPropagation(); state[k] = !state[k]; apply(); bumpControls(); };
  $('monCamBtn').onclick = (e) => {
    e.stopPropagation();
    $('monPanel').classList.toggle('hidden');
    if (!$('monPanel').classList.contains('hidden') && monState) showPanel($('monPanel'), monState, remoteSet);
    bumpControls();
  };
  $('monRecBtn').onclick = (e) => {
    e.stopPropagation();
    if (monState && monState.rec) remoteSet('rec', !monState.rec.on);
    bumpControls();
  };
  $('btnMirror').onclick = toggle('mirror');
  $('btnRotate').onclick = toggle('rotate');
  $('btnFit').onclick = toggle('fill');
  $('btnFull').onclick = (e) => {
    e.stopPropagation();
    const el = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen(); // iPhone
  };
  if (!document.documentElement.requestFullscreen && !document.documentElement.webkitRequestFullscreen) {
    // Sur iPhone, le plein écran passe par l'ajout à l'écran d'accueil.
    $('btnFull').classList.add('hidden');
  }
  apply();

  // Toucher l'écran : afficher / masquer les boutons. Ils se masquent seuls après 4 s.
  let hideTimer = null;
  function bumpControls() {
    document.body.classList.remove('faded');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (isPlaying() && $('monPanel').classList.contains('hidden')) document.body.classList.add('faded');
    }, 4000);
  }
  $('monitor').addEventListener('click', () => {
    if (v.paused && v.srcObject) v.play().catch(() => {});
    if (document.body.classList.contains('faded')) bumpControls();
    else if (isPlaying()) document.body.classList.add('faded');
  });
  v.addEventListener('playing', () => { $('monWaiting').classList.add('hidden'); bumpControls(); });

  // Compteur d'images par seconde.
  let lastFrames = 0;
  setInterval(() => {
    if (!isPlaying() || !v.getVideoPlaybackQuality) return;
    const f = v.getVideoPlaybackQuality().totalVideoFrames;
    if (lastFrames && f >= lastFrames) {
      $('monFps').textContent = `${f - lastFrames} i/s · ${v.videoWidth}×${v.videoHeight}`;
      $('monFps').classList.remove('hidden');
    }
    lastFrames = f;
  }, 1000);
}

// --- Démarrage ----------------------------------------------------------------
if (isNewCode && !localStorage.getItem('cm.role')) show('setup');
else start();
