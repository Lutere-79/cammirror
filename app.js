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
const QUALITY = {
  540: { width: 960, height: 540, bitrate: 1_500_000 },
  720: { width: 1280, height: 720, bitrate: 3_000_000 },
  1080: { width: 1920, height: 1080, bitrate: 6_000_000 },
};
let localStream = null;
const viewers = new Map(); // id -> { conn, call }

function camStatus(text, ok) {
  $('camStatus').textContent = text;
  $('camStatus').classList.toggle('ok', !!ok);
}
function updateCamStatus() {
  const n = [...viewers.values()].filter((v) => v.call).length;
  if (n === 0) camStatus('En attente d\u2019un écran');
  else camStatus(n === 1 ? '● 1 écran connecté' : `● ${n} écrans connectés`, true);
}

async function openCamera() {
  const q = QUALITY[$('quality').value];
  const video = { width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: 30 } };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...video, facingMode: { exact: 'environment' } } });
  } catch (e) {
    if (e.name === 'NotAllowedError') throw e;
    // Ordinateur ou appareil sans caméra arrière : on prend la caméra disponible.
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
  }
  const track = stream.getVideoTracks()[0];
  try { track.contentHint = 'motion'; } catch (e) {}
  track.addEventListener('ended', () => { if (!document.hidden) restartCamera(); });
  return stream;
}

function applyBitrate(pc) {
  const q = QUALITY[$('quality').value];
  pc.getSenders().forEach((s) => {
    if (!s.track || s.track.kind !== 'video') return;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = q.bitrate;
    s.setParameters(p).catch(() => {});
  });
}

async function restartCamera() {
  try {
    const old = localStream;
    localStream = await openCamera();
    $('localVideo').srcObject = localStream;
    const track = localStream.getVideoTracks()[0];
    for (const v of viewers.values()) {
      if (!v.call || !v.call.peerConnection) continue;
      for (const s of v.call.peerConnection.getSenders()) {
        if (s.track === null || s.track.kind === 'video') await s.replaceTrack(track).catch(() => {});
      }
      applyBitrate(v.call.peerConnection);
    }
    if (old) old.getTracks().forEach((t) => { if (t !== track) t.stop(); });
  } catch (e) {
    camStatus('Caméra indisponible : ' + e.name);
  }
}

async function startCamera() {
  show('camera');
  $('quality').value = localStorage.getItem('cm.quality') || '720';
  $('quality').onchange = () => { localStorage.setItem('cm.quality', $('quality').value); restartCamera(); };
  $('camStartBtn').onclick = () => { $('camStart').classList.add('hidden'); startCamera(); };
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
  $('localVideo').srcObject = localStream;
  keepAwake();
  connectCameraPeer();

  // iOS coupe la caméra quand la page passe en arrière-plan : on la relance au retour.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const t = localStream && localStream.getVideoTracks()[0];
    if (!t || t.readyState === 'ended' || t.muted) restartCamera();
    if (cameraPeer && cameraPeer.disconnected && !cameraPeer.destroyed) cameraPeer.reconnect();
  });

  // Battement de cœur vers les écrans pour qu'ils détectent une coupure.
  setInterval(() => {
    for (const v of viewers.values()) if (v.conn.open) v.conn.send({ t: 'ping' });
  }, 2000);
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
let monPeer = null, monConn = null, monCall = null, lastPing = 0, retryTimer = null;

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
  conn.on('data', () => { lastPing = Date.now(); });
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
    hideTimer = setTimeout(() => { if (isPlaying()) document.body.classList.add('faded'); }, 4000);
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
