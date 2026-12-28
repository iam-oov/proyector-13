'use strict';

// Projector control PWA served by the relay at www.valdoh.com/proyector.
// Voice first: the home is the microphone, which talks to the assistant on
// the relay; Ahora, Playlists and Máscara are the same as in apps/control. Every projector call goes through the relay (api/p/<id>/<path>),
// which hands it to the projector over its WebSocket; the projector checks the
// QR's Bearer token itself. UI strings are Spanish.

const $ = (id) => document.getElementById(id);
const POLL_MS = 3000;
const SEEK_S = 10;

// ---------------------------------------------------------------------------
// Storage. localStorage may throw (private mode) or come back empty; the app
// must still work for this visit.

const STORE_KEY = 'proyector.v1';
const ID_RE = /^[a-z0-9]{8,32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

function validProjector(p) {
  return p && ID_RE.test(p.id) && TOKEN_RE.test(p.token) && typeof p.name === 'string';
}

function loadStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const data = raw ? JSON.parse(raw) : {};
    return {
      projectors: Array.isArray(data.projectors) ? data.projectors.filter(validProjector) : [],
      selected: typeof data.selected === 'string' ? data.selected : null,
      phoneName: typeof data.phoneName === 'string' ? data.phoneName : '',
      lastSent: data.lastSent && typeof data.lastSent === 'object' ? data.lastSent : {},
      autoFollow: data.autoFollow !== false,
      pinned: Array.isArray(data.pinned) ? data.pinned.filter((x) => typeof x === 'string') : [],
    };
  } catch {
    return { projectors: [], selected: null, phoneName: '', lastSent: {}, autoFollow: true, pinned: [] };
  }
}

function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    // Not persisted; nothing else to do.
  }
}

const store = loadStore();

// Live state. status per projector id: 'online' | 'offline' | 'unauthorized'
// (missing = not checked yet).
const status = {};
let health = null;
let volume = null;
let checked = false;
let tab = 'voice';
let view = 'tabs';
let ticks = 0;
let volDragging = false;
const announced = new Set();

function current() {
  return store.projectors.find((p) => p.id === store.selected) || store.projectors[0] || null;
}

function stateOf(p) {
  return p ? status[p.id] || 'unknown' : 'unknown';
}

// ---------------------------------------------------------------------------
// Pairing payload. The projector's QR is a link to this page with the payload
// after the # (so the token never reaches the server):
//   https://www.valdoh.com/proyector/#pair?v=1&id=…&n=…&h=…&p=…&t=…
// The old form proyector://pair?… is accepted too. h/p (LAN address) are kept
// only so "Copiar código" stays readable by the Flutter app.

function parsePairing(raw) {
  let text = String(raw || '').trim();
  const hash = text.indexOf('#pair?');
  if (hash > 0) text = text.slice(hash);
  if (!/^proyector:\/\/pair\?/i.test(text) && !text.startsWith('#pair?') && !text.startsWith('pair?')) {
    throw new Error('Ese código no es de un proyector');
  }
  const params = new URLSearchParams(text.slice(text.indexOf('?') + 1));
  const v = Number(params.get('v'));
  if (!v || v > 1) throw new Error('Código de una versión nueva: actualiza el proyector');
  const id = params.get('id') || '';
  const token = params.get('t') || '';
  if (!ID_RE.test(id) || !TOKEN_RE.test(token)) throw new Error('El código está incompleto');
  const name = (params.get('n') || 'Proyector').trim().slice(0, 40) || 'Proyector';
  const out = { id, token, name };
  const host = (params.get('h') || '').trim();
  const port = Number(params.get('p'));
  if (host && !/\s/.test(host) && port > 0 && port < 65536) Object.assign(out, { host, port });
  return out;
}

function pairingLink(p) {
  const q = new URLSearchParams({ v: '1', id: p.id, n: p.name });
  if (p.host && p.port) {
    q.set('h', p.host);
    q.set('p', String(p.port));
  }
  q.set('t', p.token);
  return `${location.origin}${location.pathname}#pair?${q}`;
}

// ---------------------------------------------------------------------------
// Relay calls.

async function api(p, path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${p.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(`api/p/${p.id}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    return { status: 0, data: { ok: false, error: 'Sin conexión a internet' } };
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    // Not JSON (e.g. a Cloudflare error page).
  }
  if (res.status === 503) status[p.id] = 'offline';
  else if (res.status === 401) status[p.id] = 'unauthorized';
  // /health is public, so only an authenticated answer proves the token.
  else if (path !== 'health' && res.status < 500) status[p.id] = 'online';
  return { status: res.status, data };
}

function errorText(r, p) {
  if (r.status === 401) return `El código de ${p.name} cambió: escanea su QR otra vez`;
  if (r.status === 503) return `${p.name} no está conectado`;
  if (r.status === 504) return `${p.name} no contestó a tiempo`;
  return (r.data && r.data.error) || 'Algo falló, intenta otra vez';
}

// ---------------------------------------------------------------------------
// Toast (the app's floating SnackBar).

let toastTimer = 0;
function toast(text, { error = false } = {}) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('error', error);
  el.hidden = false;
  clearTimeout(toastTimer);
  // Long notices need more time to be read.
  toastTimer = setTimeout(() => { el.hidden = true; }, text.length > 90 ? 6000 : error ? 4500 : 3000);
}

// ---------------------------------------------------------------------------
// Sheets.

const sheets = ['sheet-screens', 'sheet-help', 'sheet-feedback', 'sheet-trade', 'sheet-close-pos', 'sheet-trade-confirm', 'sheet-menu', 'sheet-add', 'sheet-paste', 'sheet-phone', 'sheet-rename', 'sheet-confirm', 'sheet-camera-confirm', 'sheet-others', 'sheet-like'];
let afterPhoneName = null;

function openSheet(id) {
  // A leftover notice would cover the sheet's fields.
  $('toast').hidden = true;
  for (const s of sheets) $(s).hidden = s !== id;
  $('scrim').hidden = false;
}

function closeSheets() {
  for (const s of sheets) $(s).hidden = true;
  $('scrim').hidden = true;
  afterPhoneName = null;
}

$('scrim').addEventListener('click', closeSheets);

function defaultPhoneName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  return 'Mi teléfono';
}

function askPhoneName(then) {
  $('phone-input').value = store.phoneName || defaultPhoneName();
  openSheet('sheet-phone');
  afterPhoneName = then;
  $('phone-input').focus();
}

$('phone-save').addEventListener('click', () => {
  const name = $('phone-input').value.trim().slice(0, 40);
  if (!name) {
    $('phone-input').focus();
    return;
  }
  store.phoneName = name;
  saveStore();
  // Every projector shows the new name once it hears from this phone again.
  announced.clear();
  const then = afterPhoneName;
  closeSheets();
  renderAddSheet();
  if (then) then();
  else refresh();
});

// ---------------------------------------------------------------------------
// Adding a projector.

async function addProjector(payload) {
  if (!store.phoneName) {
    askPhoneName(() => addProjector(payload));
    return;
  }
  toast(`Conectando con ${payload.name}…`);
  const r = await api(payload, 'pair', { method: 'POST', body: { phoneName: store.phoneName } });
  if (r.status !== 200 || !r.data.ok) {
    if (r.status === 503) {
      toast(`${payload.name} no está conectado a internet. Préndelo y vuelve a intentar.`, { error: true });
    } else if (r.status === 401) {
      toast('Ese código ya no sirve: en el proyector abre "Vincular teléfono" y escanea el QR nuevo', { error: true });
    } else {
      toast(errorText(r, payload), { error: true });
    }
    return;
  }
  const entry = { ...payload, name: String(r.data.name || payload.name).slice(0, 40) };
  const at = store.projectors.findIndex((p) => p.id === entry.id);
  if (at >= 0) store.projectors[at] = entry;
  else store.projectors.push(entry);
  announced.add(entry.id);
  status[entry.id] = 'online';
  closeSheets();
  toast(`Pantalla "${entry.name}" guardada`);
  select(entry.id);
}

function addFromText(text) {
  try {
    addProjector(parsePairing(text));
  } catch (e) {
    toast(e.message, { error: true });
  }
}

// The 6-digit code the projector shows on its pairing panel. The relay finds
// the projector showing it and hands back the same id/token as the QR.

let redeeming = false;

function openCodeSheet() {
  $('code-input').value = '';
  $('code-error').hidden = true;
  $('link-box').hidden = true;
  $('link-toggle').hidden = false;
  $('paste-input').value = '';
  openSheet('sheet-paste');
  // Synchronously, inside the tap: iOS only raises the keyboard then.
  $('code-input').focus();
}

function codeError(text) {
  $('code-error').textContent = text;
  $('code-error').hidden = false;
}

async function redeemCode() {
  const code = $('code-input').value.replace(/\D/g, '');
  if (redeeming) return;
  if (code.length !== 6) {
    codeError('Son 6 números');
    return;
  }
  redeeming = true;
  $('code-add').disabled = true;
  $('code-add').textContent = 'Buscando…';
  $('code-error').hidden = true;
  try {
    const res = await fetch('api/code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      codeError(data.error || 'No pude revisar el código, intenta otra vez');
      return;
    }
    const payload = { id: data.id, token: data.token, name: String(data.name || 'Proyector').slice(0, 40) };
    if (!validProjector(payload)) {
      codeError('El proyector contestó algo raro: actualízalo');
      return;
    }
    $('code-input').blur();
    addProjector(payload);
  } catch {
    codeError('Sin conexión a internet');
  } finally {
    redeeming = false;
    $('code-add').disabled = false;
    $('code-add').textContent = 'Agregar';
  }
}

$('code-input').addEventListener('input', () => {
  const el = $('code-input');
  const digits = el.value.replace(/\D/g, '').slice(0, 6);
  if (el.value !== digits) el.value = digits;
  $('code-error').hidden = true;
  if (digits.length === 6) redeemCode();
});
$('code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  redeemCode();
});
$('link-toggle').addEventListener('click', () => {
  $('link-toggle').hidden = true;
  $('link-box').hidden = false;
  $('paste-input').focus();
});
$('paste-add').addEventListener('click', () => addFromText($('paste-input').value));
$('paste-clipboard').addEventListener('click', async () => {
  try {
    $('paste-input').value = await navigator.clipboard.readText();
  } catch {
    toast('No pude leer el portapapeles: mantén presionado el cuadro y elige Pegar', { error: true });
  }
});

// ---------------------------------------------------------------------------
// QR scanner: camera + jsQR (Safari has no BarcodeDetector). jsQR is ~250 KB,
// so it loads only when the scanner opens.

let scanStream = null;
let scanLoop = 0;
let jsqrLoading = null;

function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  if (!jsqrLoading) {
    jsqrLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/jsQR.js';
      s.onload = resolve;
      s.onerror = () => { jsqrLoading = null; reject(new Error('jsQR')); };
      document.head.appendChild(s);
    });
  }
  return jsqrLoading;
}

async function openScanner() {
  closeSheets();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('Este navegador no deja usar la cámara. Usa "Tengo un código".', { error: true });
    return;
  }
  $('scanner-text').textContent = 'Apunta la cámara al QR que muestra el proyector';
  $('scanner').hidden = false;
  try {
    const [stream] = await Promise.all([
      // Safari defaults to 640x480, too few pixels for a dense QR seen from
      // across the room. `ideal` never fails; the camera picks what it can.
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      }),
      loadJsQR(),
    ]);
    if ($('scanner').hidden) {
      // Closed while waiting for the permission prompt.
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    scanStream = stream;
    const video = $('scanner-video');
    video.srcObject = stream;
    await video.play().catch(() => {});
    scanFrames(video);
  } catch (e) {
    closeScanner();
    toast(e && e.name === 'NotAllowedError'
      ? 'Sin permiso para la cámara. Actívalo en Ajustes o usa "Tengo un código".'
      : 'No pude abrir la cámara', { error: true });
  }
}

function scanFrames(video) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const frameEl = document.querySelector('.scanner-frame');
  let last = 0;
  let n = 0;
  const tick = (now) => {
    if (!scanStream) return;
    scanLoop = requestAnimationFrame(tick);
    // About five reads per second is plenty and keeps old phones cool.
    if (now - last < 200 || video.readyState < 2) return;
    last = now;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return;
    // Most reads look only inside the on-screen frame, at the camera's full
    // resolution, so the QR keeps its detail. Every third read scans the whole
    // picture, in case the QR is outside the frame.
    const box = ++n % 3 === 0 ? { x: 0, y: 0, w, h } : frameBox(video, frameEl, w, h);
    const scale = Math.min(1, (box.w === w ? 640 : 800) / Math.max(box.w, box.h));
    canvas.width = Math.round(box.w * scale);
    canvas.height = Math.round(box.h * scale);
    ctx.drawImage(video, box.x, box.y, box.w, box.h, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    if (!code || !code.data) return;
    try {
      const payload = parsePairing(code.data);
      closeScanner();
      addProjector(payload);
    } catch (e) {
      $('scanner-text').textContent = e.message;
    }
  };
  scanLoop = requestAnimationFrame(tick);
}

// The on-screen frame in video pixels. The video uses object-fit: cover and
// the frame sits in the middle of the screen, so it maps to a centered square.
function frameBox(video, frameEl, w, h) {
  const r = video.getBoundingClientRect();
  const f = frameEl.getBoundingClientRect();
  const s = Math.max(r.width / w, r.height / h) || 1;
  // A margin, so a QR that touches the border still reads.
  const side = Math.round(Math.min(w, h, (f.width * 1.3) / s));
  return { x: Math.round((w - side) / 2), y: Math.round((h - side) / 2), w: side, h: side };
}

function closeScanner() {
  cancelAnimationFrame(scanLoop);
  if (scanStream) scanStream.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $('scanner-video').srcObject = null;
  $('scanner').hidden = true;
}

$('scanner-close').addEventListener('click', closeScanner);

// ---------------------------------------------------------------------------
// Polling: what the selected projector plays, its volume, and (less often) the
// other projectors' dots.

let refreshing = false;

async function refresh() {
  const p = current();
  if (!p) {
    render();
    return;
  }
  if (refreshing) return;
  refreshing = true;
  try {
    const r = await api(p, 'health');
    if (p !== current()) return;
    if (r.status === 200 && r.data.ok) {
      if (r.data.id && r.data.id !== p.id) status[p.id] = 'offline';
      health = r.data;
      // The projector owns its name.
      if (r.data.name && r.data.name !== p.name) {
        p.name = String(r.data.name).slice(0, 40);
        saveStore();
      }
      // Authenticated: proves the token and fills the slider.
      const v = await api(p, 'volume');
      if (p !== current()) return;
      // A − / + tap waits to be sent: do not jump back to the old level.
      if (v.status === 200 && v.data.ok && Date.now() - volTouched > 2500) volume = v.data;
      if (status[p.id] === 'online' && store.phoneName && !announced.has(p.id)) {
        announced.add(p.id);
        api(p, 'pair', { method: 'POST', body: { phoneName: store.phoneName } });
      }
    } else if (r.status === 0) {
      // This phone is offline; keep showing the last known state.
    } else {
      if (r.status !== 401 && r.status !== 503) status[p.id] = 'offline';
      health = null;
      volume = null;
    }
    checked = true;
  } finally {
    refreshing = false;
  }
  render();
}

async function refreshOthers() {
  const sel = current();
  await Promise.all(store.projectors.filter((p) => p !== sel).map(async (p) => {
    const r = await api(p, 'health');
    if (r.status === 200 && r.data.id === p.id) {
      if (status[p.id] !== 'unauthorized') status[p.id] = 'online';
    } else if (r.status !== 0) {
      status[p.id] = 'offline';
    }
  }));
  if (!$('sheet-screens').hidden) renderScreens();
  renderVoice();
}

// ---------------------------------------------------------------------------
// Ahora: transport and volume.

function queueMode() {
  const q = (health && health.queue) || {};
  return !!(q.active && q.info);
}

/// With a single video playing, "Siguiente" plays the next result of the list
/// it came from (Buscar or the assistant), or else the next of the song's
/// other videos. Null when there is none.
function nextResult(p) {
  const sent = p && store.lastSent[p.id];
  if (!sent) return null;
  for (const list of [results, candidates]) {
    const i = list.findIndex((v) => v.id === sent.id);
    if (i >= 0 && i + 1 < list.length) return list[i + 1];
  }
  return null;
}

async function media(action) {
  const p = current();
  if (!p) return;
  if (projectorMode() === 'spotify' && (action === 'toggle' || action === 'next' || action === 'stop')) {
    await spotifyMedia(p, action);
    return;
  }
  if (action === 'next' && projectorMode() === 'free') {
    // A single video (from Buscar or the voice): the next one of the list it came from.
    const v = nextResult(p);
    if (v) await play(v);
    return;
  }
  let r;
  if (action === 'next') {
    toast('Buscando la siguiente…');
    r = await api(p, 'queue', { method: 'POST', body: { next: true } });
    if (r.status === 200) {
      if (health) health.queue = { active: !!r.data.info, info: r.data.info || null };
      toast(r.data.info ? `Sonando en ${p.name}: ${r.data.info}` : 'Cola terminada');
    }
  } else if (action === 'back' || action === 'fwd') {
    r = await api(p, 'media', { method: 'POST', body: { action: 'seek', by: action === 'fwd' ? SEEK_S : -SEEK_S } });
  } else if (action === 'toggle') {
    const playing = health && health.media && health.media.playing;
    r = await api(p, 'media', { method: 'POST', body: { action: playing ? 'pause' : 'play' } });
    if (r.status === 200 && health && health.media) health.media.playing = !playing;
  } else {
    r = await api(p, 'media', { method: 'POST', body: { action } });
    if (action === 'stop' && r.status === 200) {
      delete store.lastSent[p.id];
      saveStore();
      if (health) {
        health.queue = { active: false, info: null };
        if (health.media) health.media.playing = false;
      }
      toast('Detenido');
    }
  }
  if (r.status === 409) toast('No hay video sonando en la pantalla', { error: true });
  else if (r.status !== 200) toast(errorText(r, p), { error: true });
  render();
  setTimeout(refresh, 900);
}

async function spotifyMedia(p, action) {
  const m = (health && health.media) || {};
  try {
    if (action === 'next') {
      await spotifyNext();
    } else if (action === 'toggle') {
      const wasPlaying = await spotifyToggle();
      if (stateOf(p) === 'online' && m.title) {
        await api(p, 'media', { method: 'POST', body: { action: wasPlaying ? 'pause' : 'play' } });
        m.playing = !wasPlaying;
      }
    } else {
      await spotifyPause();
      if (stateOf(p) === 'online' && (m.title || queueMode())) {
        await api(p, 'media', { method: 'POST', body: { action: 'stop' } });
        if (health) health.queue = { active: false, info: null };
        m.playing = false;
      }
      toast('Detenido');
    }
  } catch (e) {
    toast(e.message, { error: true });
  }
  render();
  setTimeout(refresh, 900);
}

async function setVolume(body) {
  const p = current();
  if (!p) return;
  const r = await api(p, 'volume', { method: 'POST', body });
  if (r.status === 200 && r.data.ok) volume = r.data;
  else toast(errorText(r, p), { error: true });
  renderVolume();
}

$('vol-range').addEventListener('input', () => {
  volDragging = true;
  paintVolume(Number($('vol-range').value));
});
// Sent only on release, like the app's slider.
$('vol-range').addEventListener('change', () => {
  volDragging = false;
  volTouched = Date.now();
  setVolume({ level: Number($('vol-range').value) });
});
$('btn-mute').addEventListener('click', () => setVolume({ mute: !(volume && volume.muted) }));

// − / +: one step of the projector's scale (15 steps whatever its max), shown
// at once and sent 300 ms after the last tap, so a burst of taps is one call.
let volTouched = 0;
let volTimer = 0;
function stepVolume(dir) {
  if (!volume) return;
  const max = volume.max || 15;
  const step = Math.max(1, Math.round(max / 15));
  const level = Math.max(0, Math.min(max, volume.level + dir * step));
  volume = { ...volume, level, muted: false };
  volTouched = Date.now();
  renderVolume();
  clearTimeout(volTimer);
  volTimer = setTimeout(() => setVolume({ level }), 300);
}
$('vol-down').addEventListener('click', () => stepVolume(-1));
$('vol-up').addEventListener('click', () => stepVolume(1));

// ---------------------------------------------------------------------------
// Voz: the home. The microphone (or the field) goes to the assistant, which
// runs it on the projector and says what it did. Without the assistant on the
// server, the field is a plain YouTube search with a list of results.

let searching = false;
let results = [];
let resultsFromAssistant = false;
// Unknown until version.json answers; the microphone waits disabled meanwhile.
let assistantOn = false;
let assistantKnown = false;
let asking = false;
let recognizer = null;
// idle | listening | thinking | result | error
let voice = 'idle';
let saidText = '';
let steps = [];

// Screens pushed over the tabs (a playlist's songs, Máscara): a history entry
// each, so the phone's back gesture closes them like in the app.
function pushView(v) {
  if (view === v) return;
  if (view !== 'tabs') history.replaceState({ v }, '', `#${v}`);
  else history.pushState({ v }, '', `#${v}`);
  view = v;
  render();
}

function popView() {
  if (history.state && history.state.v === view) history.back();
  else {
    view = 'tabs';
    render();
  }
}

window.addEventListener('popstate', () => {
  const v = (history.state && history.state.v) || 'tabs';
  if (v === view) return;
  // A pushed view with nothing to show (e.g. after a reload) goes to the tabs.
  view = (v === 'tracks' && !openList) || (v === 'mask' && !mask) || (v === 'camera' && !camCfg) || !['tracks', 'mask', 'camera'].includes(v) ? 'tabs' : v;
  stopListening();
  render();
});

$('btn-back').addEventListener('click', popView);
$('btn-help').addEventListener('click', openHelp);
// From Ahora or Playlists: straight to listening, inside the tap (iOS only
// lets the microphone start from a user gesture).
$('btn-voice').addEventListener('click', () => {
  setTab('voice');
  listen();
});

/// Fits the field to its text, up to 5 lines (then it scrolls).
function growSearch() {
  const el = $('search-input');
  el.style.height = 'auto';
  const h = Math.min(el.scrollHeight, 140);
  el.style.height = `${Math.max(h, 52)}px`;
  el.style.overflowY = el.scrollHeight > 140 ? 'auto' : 'hidden';
}

// The ✕ first: it narrows the field, so it changes how many lines fit.
function setSearchText(text) {
  $('search-input').value = text;
  $('search-clear').hidden = !text || asking;
  growSearch();
}

$('search-input').addEventListener('input', () => {
  $('search-clear').hidden = !$('search-input').value || asking;
  growSearch();
});
window.addEventListener('resize', growSearch);
if (document.fonts) document.fonts.ready.then(growSearch);
// Enter sends, like the keyboard's send key; it never adds a line.
$('search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('search-form').requestSubmit();
  }
});
$('search-clear').addEventListener('click', () => {
  setSearchText('');
  $('search-input').focus();
});

$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('search-input').value.trim();
  if (!q) return;
  if (assistantOn) ask(q);
  else search(q);
});

/// A typed or tapped example ("Súbele 3") runs right away.
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-say]');
  if (!el) return;
  closeSheets();
  if (tab !== 'voice' || view !== 'tabs') {
    view = 'tabs';
    setTab('voice');
  }
  if (!connected()) return;
  if (assistantOn) ask(el.dataset.say);
  else search(el.dataset.say);
});

async function search(q) {
  if (searching || asking) return;
  searching = true;
  resultsFromAssistant = false;
  $('search-input').blur();
  voice = 'idle';
  $('search-progress').hidden = false;
  renderVoice();
  try {
    const res = await fetch(`api/search?q=${encodeURIComponent(q)}`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'No pude buscar, intenta otra vez');
    results = data.results || [];
    if (!results.length) toast('No encontré nada con eso. Prueba con otras palabras.');
  } catch (err) {
    toast(err.message === 'Failed to fetch' ? 'Sin conexión a internet' : err.message, { error: true });
  } finally {
    searching = false;
    $('search-progress').hidden = true;
    renderVoice();
  }
}

async function play(video) {
  const p = current();
  if (!p) return;
  const r = await api(p, 'play', { method: 'POST', body: { videoId: video.id, title: video.title } });
  if (r.status !== 200 || !r.data.ok) {
    toast(errorText(r, p), { error: true });
    render();
    return false;
  }
  // The row and the Ahora card show what was sent, so no toast.
  store.lastSent[p.id] = { id: video.id, title: video.title, thumb: video.thumb || null, at: Date.now() };
  saveStore();
  renderVoice();
  setTimeout(refresh, 1500);
  return true;
}

// Voice assistant. The relay does the work (Claude + the projector calls), so
// the Anthropic key never reaches this page.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
// Listening this long with no words at all: give up and say why.
// On iPhone Safari the recognizer goes silent when Dictation is off in
// Settings or when the page runs as a home-screen app.
const LISTEN_TIMEOUT_MS = 10000;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Icons added before the manifest said "browser" still open standalone.
const isStandalone = window.navigator.standalone === true
  || window.matchMedia('(display-mode: standalone)').matches;
const voiceBroken = isIOS && isStandalone;

/// The card above the microphone: a headline, an optional detail line and
/// buttons. kind: 'busy' | 'done' | 'error' | undefined.
function assistLine(text, kind, { detail = '', actions = [] } = {}) {
  const el = $('assist-line');
  el.replaceChildren();
  if (kind === 'busy') {
    const s = document.createElement('span');
    s.className = 'spinner';
    el.append(s);
  } else if (kind === 'done') {
    el.insertAdjacentHTML('beforeend', '<svg><use href="#i-sparkle"/></svg>');
  }
  el.append(document.createTextNode(text));
  el.className = `assist-line${kind ? ` ${kind}` : ''}`;
  $('assist-detail').textContent = detail;
  $('assist-detail').hidden = !detail;
  const box = $('assist-actions');
  box.replaceChildren();
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn ${a.primary ? 'primary' : 'soft'}`;
    if (a.icon) b.insertAdjacentHTML('beforeend', `<svg><use href="#${a.icon}"/></svg>`);
    b.append(document.createTextNode(a.label));
    b.addEventListener('click', a.fn);
    box.append(b);
  }
  box.hidden = !actions.length;
  $('assist-card').hidden = false;
}

/// "No te escuché" and friends: the card says why and offers the keyboard.
function voiceFailed(title, detail) {
  voice = 'error';
  steps = [];
  assistLine(title, 'error', {
    detail,
    actions: [{ label: 'Escribirlo', icon: 'i-keyboard', primary: true, fn: () => $('search-input').focus() }],
  });
  renderVoice();
}

/// The guard: only a screen that answers takes orders. Before the first
/// check it counts as not connected, so nothing is sent into the void.
function connected(p = current()) {
  return !!p && stateOf(p) === 'online';
}

async function ask(text) {
  const said = String(text || '').trim();
  const p = current();
  if (!said || !p || asking) return;
  if (!connected(p)) {
    renderVoice();
    return;
  }
  asking = true;
  saidText = said;
  steps = [];
  voice = 'thinking';
  setSearchText('');
  $('search-input').blur();
  $('search-input').disabled = true;
  $('search-send').disabled = true;
  $('search-clear').hidden = true;
  $('assist-card').hidden = true;
  renderVoice();
  try {
    const res = await fetch('api/assistant', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        said,
        selected: p.id,
        projectors: store.projectors.map(({ id, token, name }) => ({ id, token, name })),
      }),
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      voice = 'error';
      assistLine(data.error || 'No pude, intenta otra vez', 'error');
      return;
    }
    voice = 'result';
    steps = Array.isArray(data.steps) ? data.steps.filter((s) => s && typeof s.text === 'string') : [];
    // "Ahora en la recámara": the assistant changed projector.
    if (data.selected && data.selected !== store.selected && store.projectors.some((x) => x.id === data.selected)) {
      select(data.selected);
    }
    const sel = current();
    if (data.played && sel) {
      const first = (data.results || []).find((v) => v.id === data.played.id);
      store.lastSent[sel.id] = { ...data.played, thumb: first ? first.thumb : null, at: Date.now() };
      saveStore();
    }
    resultsFromAssistant = Array.isArray(data.results) && data.results.length > 0;
    results = resultsFromAssistant ? data.results : [];
    const actions = [];
    if (results.length > 1) actions.push({ label: 'No es el video', icon: 'i-library', fn: () => openOthers(results) });
    assistLine(data.reply || 'Listo', 'done', { actions });
    volume = null;
    setTimeout(refresh, 1200);
  } catch {
    voice = 'error';
    assistLine('Sin conexión a internet', 'error');
  } finally {
    asking = false;
    $('search-input').disabled = false;
    $('search-send').disabled = false;
    renderVoice();
  }
}

function stopListening() {
  if (recognizer) recognizer.abort();
}

function listen() {
  if (asking || !assistantOn || !connected()) return;
  if (recognizer) {
    recognizer.stop();
    return;
  }
  if (voiceBroken) {
    // Known dead end: say it now instead of listening for 10 s.
    $('voice-standalone').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  if (!Recognition) {
    voiceFailed('Este navegador no reconoce la voz', 'Escríbelo, o usa el micrófono del teclado y luego Enviar.');
    $('search-input').focus();
    return;
  }
  const r = new Recognition();
  r.lang = 'es-MX';
  r.interimResults = true;
  r.continuous = false;
  let finalText = '';
  let heard = '';
  let failed = false;
  const watchdog = setTimeout(() => {
    if (heard) return;
    failed = true;
    r.abort();
    voiceFailed('No te escuché', isIOS
      ? 'Revisa Ajustes → General → Teclado → Activar dictado. Mientras, el micrófono del teclado siempre funciona.'
      : 'Revisa que el micrófono no lo esté usando otra app, o escríbelo.');
  }, LISTEN_TIMEOUT_MS);
  r.onresult = (e) => {
    let text = '';
    for (const res of e.results) {
      text += res[0].transcript;
      if (res.isFinal) finalText = text;
    }
    heard = text;
    saidText = text;
    renderVoice();
  };
  r.onerror = (e) => {
    failed = true;
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      voiceFailed('El navegador no tiene permiso del micrófono', isIOS
        ? 'Ajustes → Safari → Micrófono → Permitir. Luego regresa y toca el micrófono.'
        : 'Toca el candado junto a la dirección y permite el micrófono.');
    } else if (e.error === 'no-speech') {
      voiceFailed('No te escuché', 'Toca el micrófono y habla cerca del teléfono.');
    } else if (e.error !== 'aborted') {
      voiceFailed('No pude escucharte', 'Intenta otra vez o escríbelo.');
    }
  };
  r.onend = () => {
    clearTimeout(watchdog);
    recognizer = null;
    const text = (finalText || heard).trim();
    if (!failed && text) ask(text);
    else if (voice === 'listening') {
      voice = 'idle';
      renderVoice();
    }
  };
  recognizer = r;
  voice = 'listening';
  saidText = '';
  $('assist-card').hidden = true;
  renderVoice();
  try {
    r.start();
  } catch {
    recognizer = null;
    voiceFailed('No pude abrir el micrófono', 'Intenta otra vez o escríbelo.');
  }
}

$('assist-mic').addEventListener('click', listen);

$('voice-offline-switch').addEventListener('click', () => {
  const id = $('voice-offline-switch').dataset.id;
  if (id) select(id);
});

$('standalone-copy').addEventListener('click', async () => {
  const p = current();
  if (!p) return;
  try {
    await navigator.clipboard.writeText(pairingLink(p));
    toast(store.projectors.length > 1
      ? `Link de ${p.name} copiado. Pégalo en Safari; para las otras pantallas cópialo desde Pantallas → ⋮`
      : 'Link copiado. Pégalo en la barra de Safari');
  } catch {
    copyCode(p);
  }
});

/// The examples under the microphone; "Cambia a …" only with more than one
/// screen, so it names a real one. Camera example only when configured.
function sayExamples(p) {
  const other = store.projectors.find((x) => x.id !== p.id);
  const cam = health && health.camera;
  const list = ['Pon cumbias para limpiar', 'Súbele 3', 'Pausa', 'Adelántalo 5 minutos'];
  if (cam && cam.configured) {
    const label = cam.name ? `de ${cam.name}` : '';
    list.push(cam.open ? 'Cierra la cámara' : `Pon la cámara${label ? ` ${label}` : ''}`);
  }
  if (other) list.push(`Cambia a ${other.name}`);
  return list;
}

function openHelp() {
  const cam = health && health.camera;
  const camBox = $('help-camera-chips');
  camBox.replaceChildren();
  if (cam && cam.configured) {
    const cname = cam.name || 'la cámara';
    const label = cam.name ? `la cámara de ${cam.name}` : 'la cámara';
    for (const say of [
      `Pon ${label}`,
      `Pon ${label} con audio`,
      'Cierra la cámara',
      `Cambia la IP de ${cname} a 110`,
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.say = say;
      b.textContent = `"${say}"`;
      camBox.append(b);
    }
  }
  $('help-camera').hidden = !(cam && cam.configured);

  const others = store.projectors.filter((x) => x !== current());
  const box = $('help-screens-chips');
  box.replaceChildren();
  for (const x of others.slice(0, 2)) {
    for (const say of [`Cambia a ${x.name}`, `En ${x.name} pon cumbias`]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.say = say;
      b.textContent = `"${say}"`;
      box.append(b);
    }
  }
  $('help-screens').hidden = !others.length;
  for (const b of $('sheet-help').querySelectorAll('[data-say]')) b.disabled = !connected();
  openSheet('sheet-help');
}

// ---------------------------------------------------------------------------
// Screens: pick, rename, copy code, remove.

function select(id) {
  if (store.selected !== id) {
    health = null;
    volume = null;
    checked = false;
  }
  store.selected = id;
  saveStore();
  closeSheets();
  render();
  refresh();
}

function openScreens() {
  renderScreens();
  openSheet('sheet-screens');
  checkVersion();
  refreshOthers();
}

let menuFor = null;

function openMenu(p) {
  menuFor = p;
  $('menu-title').textContent = p.name;
  const items = $('menu-items');
  items.replaceChildren();
  const add = (label, fn, danger = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (danger) b.className = 'danger';
    b.addEventListener('click', fn);
    items.append(b);
  };
  add('Renombrar', () => {
    $('rename-input').value = p.name;
    openSheet('sheet-rename');
    $('rename-input').focus();
  });
  add('Máscara de proyección', () => openMask(p));
  add('Cámara IP', () => openCameraConfig(p));
  if (p === current() && screenLinked()) add('Desvincular Spotify del proyector', () => unlinkSpotifyFromScreen(p));
  add('Copiar código (para otro teléfono)', () => copyCode(p));
  add('Eliminar', () => {
    $('confirm-title').textContent = `¿Eliminar ${p.name}?`;
    $('confirm-text').textContent = 'El proyector deja de seguir a Spotify y se corta su cola. Para volver a usarlo hay que escanear su QR.';
    openSheet('sheet-confirm');
  }, true);
  openSheet('sheet-menu');
}

$('rename-save').addEventListener('click', async () => {
  const p = menuFor;
  const name = $('rename-input').value.trim().slice(0, 40);
  if (!p || !name) {
    $('rename-input').focus();
    return;
  }
  closeSheets();
  // The projector owns its name: rename it there when it answers.
  if (stateOf(p) === 'online') {
    const r = await api(p, 'pair', {
      method: 'POST',
      body: { phoneName: store.phoneName || defaultPhoneName(), screenName: name },
    });
    if (r.status === 200 && r.data.ok) p.name = String(r.data.name || name).slice(0, 40);
    else {
      toast(errorText(r, p), { error: true });
      p.name = name;
    }
  } else {
    p.name = name;
  }
  saveStore();
  render();
});

async function copyCode(p) {
  closeSheets();
  const link = pairingLink(p);
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Proyector', text: `Para controlar ${p.name}`, url: link });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(link);
    toast('Código copiado: mándalo por WhatsApp; al abrirlo en el otro teléfono se agrega solo');
  } catch {
    toast('No pude copiar el código', { error: true });
  }
}

$('confirm-ok').addEventListener('click', () => {
  if (menuFor) removeProjector(menuFor);
});

async function removeProjector(p) {
  closeSheets();
  // The projector stops following Spotify, cuts its queue and forgets this
  // phone. At most 4 s: a projector that is off must not block the removal.
  const calls = [
    api(p, 'spotify', { method: 'POST', body: { unlink: true } }).then((r) => r.status === 200),
    api(p, 'queue', { method: 'POST', body: { stop: true } }).then((r) => r.status === 200),
  ];
  if (store.phoneName) {
    calls.push(api(p, 'unpair', { method: 'POST', body: { phoneName: store.phoneName } }).then(() => true));
  }
  const reached = await Promise.race([
    Promise.all(calls).then((all) => all.every(Boolean)),
    new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
  ]);
  store.projectors = store.projectors.filter((x) => x.id !== p.id);
  delete store.lastSent[p.id];
  delete status[p.id];
  if (store.selected === p.id) {
    store.selected = store.projectors[0] ? store.projectors[0].id : null;
    health = null;
    volume = null;
    checked = false;
  }
  saveStore();
  toast(reached
    ? `${p.name} desvinculada: para volver a usarla escanea su QR`
    : `Borré ${p.name}, pero no respondió: si seguía a Spotify, lo sigue. Apágalo en el proyector con "Dejar de seguir a Spotify" o, cuando prenda, escanea su QR y elimínalo otra vez`);
  render();
  refresh();
}

// ---------------------------------------------------------------------------
// Taps.

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-media],[data-action],[data-tab]');
  if (!el) return;
  if (el.dataset.media) media(el.dataset.media);
  else if (el.dataset.tab) setTab(el.dataset.tab);
  else if (el.dataset.action === 'scan') openScanner();
  else if (el.dataset.action === 'paste') openCodeSheet();
  else if (el.dataset.action === 'rename-phone') askPhoneName(null);
  else if (el.dataset.action === 'voice') setTab('voice');
  else if (el.dataset.action === 'feedback') openFeedback();
  else if (el.dataset.action === 'close') closeSheets();
  else if (el.dataset.action === 'spotify-login') spotifyAuthorize('phone');
});

$('btn-send').addEventListener('click', () => sendTrack(track));
for (const b of document.querySelectorAll('[data-follow]')) {
  b.addEventListener('click', () => setFollowMode(b.dataset.follow));
}
$('chip-others').addEventListener('click', () => openOthers(candidates));
$('btn-like').addEventListener('click', likeCurrent);
$('mini-like').addEventListener('click', likeCurrent);
$('spotify-row-btn').addEventListener('click', () => {
  if (spotifyLoggedIn()) spotifyLogout();
  else spotifyAuthorize('phone');
});

// --- Buzón: comments and ideas for whoever runs the page ----------------------

function openFeedback() {
  $('fb-name').value = store.phoneName || '';
  $('fb-error').hidden = true;
  openSheet('sheet-feedback');
  $('fb-text').focus();
}

$('feedback-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('fb-text').value.trim();
  if (!text) {
    $('fb-text').focus();
    return;
  }
  $('fb-send').disabled = true;
  try {
    const res = await fetch('api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, name: $('fb-name').value.trim(), version: APP_VERSION }),
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'No se pudo enviar, intenta otra vez');
    $('fb-text').value = '';
    closeSheets();
    toast('Gracias, ya está en el buzón');
  } catch (err) {
    $('fb-error').textContent = err.message === 'Failed to fetch' ? 'Sin conexión a internet' : err.message;
    $('fb-error').hidden = false;
  } finally {
    $('fb-send').disabled = false;
  }
});

/// The other videos YouTube found: for the Spotify song that was sent, or for
/// what the assistant played (its pick is first in both lists).
function openOthers(from) {
  const p = current();
  const list = $('others-list');
  list.replaceChildren();
  for (const v of from.slice(1)) {
    const li = document.createElement('li');
    li.append(resultRow(v, p, false, () => {
      closeSheets();
      play(v);
    }));
    list.append(li);
  }
  openSheet('sheet-others');
}

$('screen-pick').addEventListener('click', openScreens);
$('btn-add').addEventListener('click', () => {
  renderAddSheet();
  openSheet('sheet-add');
});

// ---------------------------------------------------------------------------
// Rendering.

function setTab(name) {
  tab = name;
  for (const b of document.querySelectorAll('[data-tab]')) b.classList.toggle('on', b.dataset.tab === name);
  render();
  if (name === 'playlists') loadPlaylists();
  if (name === 'trading') loadTrading();
}

function render() {
  const p = current();
  const pushed = !!p && view !== 'tabs';
  const onVoice = !!p && !pushed && tab === 'voice';
  $('top').hidden = !p;
  $('top').classList.toggle('in-search', pushed);
  $('btn-back').hidden = !pushed;
  $('btn-help').hidden = !onVoice || !assistantOn;
  $('btn-voice').hidden = onVoice || pushed || !assistantOn;
  $('btn-voice').disabled = !connected(p);
  $('tabs').hidden = !p || pushed;
  document.body.classList.toggle('no-tabs', !p || pushed);
  $('view-welcome').hidden = !!p;
  $('view-voice').hidden = !onVoice;
  $('view-now').hidden = !p || pushed || tab !== 'now';
  $('view-playlists').hidden = !p || pushed || tab !== 'playlists';
  $('view-trading').hidden = !p || pushed || tab !== 'trading';
  $('view-tracks').hidden = !(pushed && view === 'tracks');
  $('view-mask').hidden = !(pushed && view === 'mask');
  $('view-camera').hidden = !(pushed && view === 'camera');
  $('playlists-login').hidden = spotifyLoggedIn();
  $('playlists-body').hidden = !spotifyLoggedIn();
  if (!p) {
    renderMini(null);
    return;
  }
  renderHeader(p);
  renderNow(p);
  if (onVoice) renderVoice();
  if (typeof renderCameraQuick === 'function') renderCameraQuick(p);
  if (!pushed && tab === 'playlists') renderPlaylists();
  // trading.js loads after this file.
  if (!pushed && tab === 'trading' && typeof renderTrading === 'function') renderTrading();
  if (pushed && view === 'tracks') renderTracks();
  if (pushed && view === 'mask') renderMask();
  if (pushed && view === 'camera' && typeof renderCamera === 'function') renderCamera();
  renderMini(p);
}

/// Mini player: what plays, on every screen except Ahora (which already shows
/// it big) and Máscara (it would cover the canvas). Tap it to go to Ahora.
function renderMini(p) {
  const mini = $('mini');
  const m = (health && health.media) || {};
  const q = (health && health.queue) || {};
  const mode = p ? projectorMode() : 'free';
  const playingSomething = mode !== 'free' || !!m.title;
  const show = !!p && stateOf(p) === 'online' && playingSomething
    && !(view === 'tabs' && tab === 'now') && view !== 'mask' && view !== 'camera';
  mini.hidden = !show;
  document.body.classList.toggle('has-mini', show);
  if (!show) return;

  let title;
  let sub;
  if (mode === 'queue') {
    title = m.title || 'Buscando el video…';
    sub = q.info || '';
  } else if (mode === 'spotify') {
    title = track.title;
    sub = track.artists.join(', ');
  } else {
    title = m.title;
    sub = `En ${p.name}`;
  }
  $('mini-title').textContent = title;
  $('mini-sub').textContent = sub;

  const sent = store.lastSent[p.id];
  let art = '';
  if (sent && ((mode === 'spotify' && sentKey === trackKey(track)) || (mode === 'free' && sameTitle(m.title, sent.title)))) {
    art = sent.thumb || `https://i.ytimg.com/vi/${encodeURIComponent(sent.id)}/mqdefault.jpg`;
  } else if (mode === 'spotify' && track && track.artUrl) {
    art = track.artUrl;
  }
  const box = $('mini-art');
  if (box.dataset.src !== art) {
    box.dataset.src = art;
    box.replaceChildren(placeholder(mode === 'queue'));
    if (art) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = art;
      img.onerror = () => img.remove();
      box.append(img);
    }
  }

  const playing = mode === 'spotify' ? !!(track && track.isPlaying) : !!m.playing;
  $('mini-toggle-icon').setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('mini-toggle').setAttribute('aria-label', playing ? 'Pausar' : 'Reanudar');
  $('mini-toggle').disabled = spotifyBusy || (mode !== 'spotify' && !m.title);
  // Always there; with a single video it plays the next search result.
  $('mini-next').disabled = spotifyBusy || (mode === 'free' && !nextResult(p));
  renderLike($('mini-like'), mode === 'spotify' || !!m.title);
}

$('mini-open').addEventListener('click', () => {
  if (view !== 'tabs') {
    // Close the pushed screen (a playlist, Máscara) the same way back does.
    if (history.state && history.state.v === view) history.back();
    view = 'tabs';
  }
  setTab('now');
});

function renderHeader(p) {
  const st = stateOf(p);
  $('screen-name').textContent = p.name;
  $('screen-dot').className = `dot big${st === 'online' ? ' on' : ''}`;
  // Only when something is wrong: online is already the green dot.
  const problem = !checked ? 'revisando…'
    : st === 'unauthorized' ? 'el código cambió'
      : st === 'online' ? '' : 'sin respuesta';
  $('screen-problem').textContent = problem;
  $('screen-problem').hidden = !problem;
}

function renderNow(p) {
  const st = stateOf(p);
  const online = st === 'online';
  const m = (health && health.media) || {};
  const q = (health && health.queue) || {};
  const mode = projectorMode();
  const logged = spotifyLoggedIn();

  $('now-offline').hidden = !checked || online;
  for (const b of document.querySelectorAll('[data-action="voice"]')) b.disabled = !online;
  $('offline-rescan').hidden = st !== 'unauthorized';
  $('offline-text').textContent = st === 'unauthorized'
    ? `El código de ${p.name} cambió. En el proyector abre "Vincular teléfono" y escanea el QR otra vez.`
    : `${p.name} no responde. Revisa que esté prendido y con internet; esto se actualiza solo.`;

  // Spotify is one more row at the bottom, not the main thing.
  $('spotify-connect').hidden = !spotifyClientId || logged;
  $('open-spotify').hidden = !logged;

  const empty = mode === 'free' && (!online || !m.title);
  $('now-empty').hidden = !empty;
  $('now-playing').hidden = empty;
  $('empty-text').textContent = logged
    ? `Pídelo con la voz, o pon música en Spotify y ${p.name} cambia el video sola.`
    : `Pídelo con la voz: "pon cumbias", "música para dormir".`;

  if (!empty) {
    const sent = store.lastSent[p.id];
    const sentThumb = sent ? sent.thumb || `https://i.ytimg.com/vi/${encodeURIComponent(sent.id)}/hqdefault.jpg` : '';
    // The projector reports the playing title, not the video id; reuse the
    // thumbnail of what this phone sent when it is what plays.
    let thumb = '';
    if (mode === 'spotify') thumb = sent && sentKey === trackKey(track) ? sentThumb : '';
    else if (mode === 'free') thumb = sent && m.title && sameTitle(m.title, sent.title) ? sentThumb : '';
    const albumArt = mode === 'spotify' && track ? track.artUrl : '';
    paintHero(thumb, albumArt, mode === 'queue');

    const showing = showingTrack();
    const sendable = mode === 'spotify' && logged && !!track && !showing && online;
    $('hero-send').hidden = !sendable;
    $('hero-send-text').textContent = `No está en ${p.name}`;
    $('btn-send').disabled = spotifyBusy;
    $('btn-send').querySelector('span').textContent = spotifyBusy ? 'Buscando…' : 'Enviar el video';

    renderLike($('btn-like'), online && !sendable && (mode === 'spotify' || !!m.title));

    const live = mode === 'spotify' ? showing : !!m.title;
    const chip = $('hero-chip');
    chip.hidden = !online || sendable;
    chip.className = `live-chip on-hero${live ? ' on with-icon' : ''}`;
    chip.querySelector('svg').toggleAttribute('hidden', !live);
    $('hero-chip-text').textContent = live ? `Reproduciéndose en ${p.name}`
      : mode === 'spotify' && followingSpotify() ? 'Esperando canción' : `No en ${p.name}`;

    if (mode === 'queue') {
      $('now-title').textContent = m.title || 'Buscando el video…';
      $('now-sub').textContent = q.info || '';
    } else if (mode === 'spotify') {
      $('now-title').textContent = track.title;
      $('now-sub').textContent = track.artists.join(', ');
    } else {
      $('now-title').textContent = m.title || 'Nada sonando';
      $('now-sub').textContent = `En ${p.name}`;
    }
  }

  // Transport: Detener · −10 · Play/Pausa · +10 · Siguiente.
  $('transport').classList.toggle('dimmed', empty);
  const video = online && !!m.title;
  const playing = mode === 'spotify' ? !!(track && track.isPlaying) : !!m.playing;
  for (const b of document.querySelectorAll('#transport [data-media]')) {
    const a = b.dataset.media;
    let ok;
    if (a === 'stop') ok = mode !== 'free' || video;
    else if (a === 'toggle') ok = mode === 'spotify' || video;
    else if (a === 'next') ok = mode !== 'free' || (video && !!nextResult(p));
    else ok = video;
    b.disabled = !ok || spotifyBusy;
  }
  $('icon-play').toggleAttribute('hidden', playing);
  $('icon-pause').toggleAttribute('hidden', !playing);
  $('btn-toggle').setAttribute('aria-label', playing ? 'Pausar' : 'Reanudar');

  $('volume').hidden = !(online && volume);
  renderVolume();

  // Without the projector, the buttons still drive the phone's Spotify.
  $('control-hint').hidden = online || !checked || mode !== 'spotify';

  const others = empty ? 0 : candidates.length - 1;
  $('chips').hidden = others <= 0;
  $('chip-others').hidden = others <= 0;
  $('chip-others-label').textContent = `Otro video (${others})`;
  renderFollow(p, online, logged);
}

/// "Video de lo que suena en Spotify": Apagado · Página abierta · Siempre,
/// and one line that says who does it and with whose Spotify.
function renderFollow(p, online, logged) {
  const s = (health && health.spotify) || {};
  const card = $('follow-card');
  card.hidden = !spotifyClientId || !checked || !(logged || s.linked);
  if (card.hidden) return;
  const mode = followMode();
  for (const b of card.querySelectorAll('[data-follow]')) {
    const on = b.dataset.follow === mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
    b.disabled = spotifyBusy || (b.dataset.follow === 'always' && !online && !on);
  }
  const whose = (name) => (name ? `el Spotify de ${name}` : 'la cuenta de Spotify que le vinculaste');
  let text;
  if (mode === 'always') {
    text = `${p.name} sigue ${whose(s.account)}, aunque guardes el teléfono.`;
  } else if (mode === 'page') {
    text = `Solo mientras esta página esté abierta en tu teléfono. Sigue ${spotifyName ? `el Spotify de ${spotifyName}` : 'tu Spotify'}.`;
    if (online && !s.linked) text += ' Elige Siempre para que funcione con el teléfono guardado.';
  } else {
    text = `${p.name} no cambia el video cuando cambia la canción en Spotify.`;
  }
  if (!online && mode !== 'always') text += ` Prende ${p.name} para activar Siempre.`;
  else if (s.linked && mode !== 'always' && s.account) text += ` Siempre usa la cuenta de ${s.account}.`;
  $('follow-text').textContent = text;
}

/// The heart: only with a Spotify session; filled when what plays is already
/// in proyector_13.
function renderLike(btn, possible) {
  btn.hidden = !(possible && spotifyLoggedIn());
  const saved = isSavedNow();
  btn.classList.toggle('on', saved);
  btn.querySelector('use').setAttribute('href', saved ? '#i-favorite' : '#i-heart-outline');
  btn.setAttribute('aria-label', saved ? 'Guardada en proyector_13' : 'Guardar en proyector_13');
}

function paintHero(thumb, albumArt, queue) {
  const art = $('hero-art');
  const want = thumb ? `t:${thumb}` : albumArt ? `a:${albumArt}` : `p:${queue}`;
  if (art.dataset.want === want) return;
  art.dataset.want = want;
  art.replaceChildren();
  if (thumb) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = thumb;
    img.onerror = () => {
      art.dataset.want = '';
      art.replaceChildren(placeholder(queue));
    };
    art.append(img);
  } else if (albumArt) {
    // The album art blurred behind, and square in the middle.
    const blur = document.createElement('img');
    blur.className = 'blur';
    blur.alt = '';
    blur.src = albumArt;
    const shade = document.createElement('div');
    shade.className = 'shade';
    const square = document.createElement('img');
    square.className = 'square';
    square.alt = '';
    square.src = albumArt;
    // If the art does not load, the plain placeholder instead of a broken image.
    square.onerror = () => art.replaceChildren(placeholder(queue));
    art.append(blur, shade, square);
  } else {
    art.append(placeholder(queue));
  }
}

function placeholder(queue) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ph');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', queue ? '#i-queue-music' : '#i-display');
  svg.append(use);
  return svg;
}

function sameTitle(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

function paintVolume(level) {
  const max = (volume && volume.max) || 15;
  $('vol-range').style.setProperty('--fill', `${(level / max) * 100}%`);
  $('vol-level').textContent = volume && volume.muted ? '—' : String(level);
}

function renderVolume() {
  const v = volume;
  if (!v) return;
  const range = $('vol-range');
  range.max = String(v.max || 15);
  if (!volDragging) range.value = String(v.level);
  paintVolume(volDragging ? Number(range.value) : v.level);
  $('vol-down').disabled = v.level <= 0;
  $('vol-up').disabled = v.level >= (v.max || 15);
  $('icon-vol').querySelector('use').setAttribute('href', v.muted ? '#i-vol-off' : '#i-vol-mute');
  $('btn-mute').setAttribute('aria-label', v.muted ? 'Quitar silencio' : 'Silenciar');
}

let resultsKey = '';
let chipsKey = '';

function renderVoice() {
  const p = current();
  if (!p) return;
  const st = stateOf(p);
  const listening = voice === 'listening';
  const thinking = voice === 'thinking';
  const answered = voice === 'result' || voice === 'error';
  const searchOnly = assistantKnown && !assistantOn;
  const online = st === 'online';
  // Not answering: say why (and offer a screen that does), lock the rest.
  const waiting = !checked && st === 'unknown';
  $('view-voice').dataset.state = searchOnly ? 'search' : voice;
  $('view-voice').classList.toggle('locked', !online);
  $('voice-offline').hidden = online || waiting;
  $('voice-offline-text').textContent = st === 'unauthorized'
    ? `El código de ${p.name} cambió. En el proyector abre "Vincular teléfono" y escanea el QR otra vez.`
    : `${p.name} no está conectado. Revisa que esté prendido y con internet; esto se actualiza solo.`;
  $('voice-offline-rescan').hidden = st !== 'unauthorized';
  const other = store.projectors.find((x) => x.id !== p.id && stateOf(x) === 'online');
  $('voice-offline-switch').hidden = !other;
  if (other) {
    $('voice-offline-switch').dataset.id = other.id;
    $('voice-offline-switch').textContent = `Usar ${other.name}, que sí está conectada`;
  }

  $('voice-standalone').hidden = !voiceBroken || !assistantOn;
  const mic = $('assist-mic');
  mic.hidden = searchOnly;
  mic.disabled = !assistantOn || thinking || voiceBroken || !online;
  mic.classList.toggle('listening', listening);
  mic.setAttribute('aria-label', listening ? 'Terminar' : 'Hablar');
  $('icon-mic').toggleAttribute('hidden', listening);
  $('icon-eq').toggleAttribute('hidden', !listening);
  $('voice-bars').hidden = !listening;

  let title;
  let sub = '';
  if (searchOnly) {
    title = 'Busca un video';
    sub = `Escribe qué quieres ver y toca un resultado para mandarlo a ${p.name}.`;
  } else if (!online && !listening && !thinking) {
    title = waiting ? `Conectando con ${p.name}…` : 'Sin conexión con la pantalla';
  } else if (listening) {
    title = 'Te escucho…';
    sub = saidText ? `"${saidText}"` : 'Toca el botón cuando termines';
  } else if (thinking) {
    title = 'Pensando…';
  } else if (answered) {
    title = 'Pide otra cosa';
  } else {
    title = 'Toca y dime qué hacer';
    sub = st === 'offline' ? `${p.name} no responde: revisa que esté prendido y con internet.`
      : st === 'unauthorized' ? `El código de ${p.name} cambió: escanea su QR otra vez.`
        : `Pon música o videos, controla el volumen o cambia de pantalla. Va a ${p.name}.`;
  }
  $('voice-title').textContent = title;
  $('voice-sub').textContent = sub;
  $('voice-sub').hidden = !sub;
  $('voice-sub').classList.toggle('live', listening && !!saidText);

  $('voice-said').hidden = !(thinking || answered) || !saidText;
  $('voice-said-text').textContent = `"${saidText}"`;
  if (!answered) $('assist-card').hidden = true;

  // One line per action, only when there was more than one or one failed:
  // a single action is already the headline.
  const list = $('assist-steps');
  list.replaceChildren();
  const showSteps = voice === 'result' && (steps.length > 1 || steps.some((x) => !x.ok));
  list.hidden = !showSteps;
  if (showSteps) {
    for (const step of steps) {
      const li = document.createElement('li');
      li.className = step.ok ? 'ok' : 'bad';
      li.insertAdjacentHTML('beforeend', `<svg><use href="#${step.ok ? 'i-check' : 'i-close'}"/></svg>`);
      li.append(document.createTextNode(step.text));
      list.append(li);
    }
  }

  $('voice-examples').hidden = !assistantOn || voice !== 'idle' || voiceBroken || !online;
  const examples = sayExamples(p);
  const ck = examples.join('|');
  if (ck !== chipsKey) {
    chipsKey = ck;
    const box = $('say-chips');
    box.replaceChildren();
    for (const say of examples) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.say = say;
      b.textContent = say;
      box.append(b);
    }
  }

  $('search-input').placeholder = searchOnly ? 'Canción o video' : listening ? 'Te escucho…' : 'O escríbelo aquí';
  $('search-input').disabled = asking || !online;
  $('search-send').disabled = asking || !online;

  // Plain search results (no assistant). The assistant's other videos are
  // behind "No es el video" instead.
  const showList = !resultsFromAssistant;
  const key = JSON.stringify([showList && results.map((v) => v.id), asking, searching,
    st, p.name, store.lastSent[p.id] && store.lastSent[p.id].id]);
  if (key === resultsKey) return;
  resultsKey = key;
  $('search-empty').hidden = true;
  const sent = store.lastSent[p.id];
  const enabled = st !== 'offline' && st !== 'unauthorized' && !asking;
  const ul = $('results');
  ul.replaceChildren();
  if (!showList) return;
  for (const v of results) {
    const li = document.createElement('li');
    const btn = resultRow(v, p, !!sent && sent.id === v.id, () => play(v));
    btn.disabled = !enabled;
    li.append(btn);
    ul.append(li);
  }
}

function resultRow(v, p, isSent, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `result${isSent ? ' sent' : ''}`;

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = '';
  img.src = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`;
  thumb.append(img);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const t = document.createElement('div');
  t.className = 'title';
  t.textContent = v.title;
  meta.append(t);
  if (isSent && p) {
    const chip = document.createElement('span');
    chip.className = 'live-chip on';
    chip.textContent = `En ${p.name}`;
    meta.append(chip);
  } else {
    const d = document.createElement('div');
    d.className = 'details';
    d.textContent = [v.channel, v.duration].filter(Boolean).join(' · ');
    meta.append(d);
  }
  btn.append(thumb, meta);
  btn.addEventListener('click', onClick);
  return btn;
}

function renderScreens() {
  const list = $('screens-list');
  list.replaceChildren();
  if (!store.projectors.length) {
    const li = document.createElement('li');
    li.className = 'empty-devices';
    li.textContent = 'Todavía no hay pantallas. Agrega una con el + junto al nombre.';
    list.append(li);
  }
  const sel = current();
  for (const p of store.projectors) {
    const st = stateOf(p);
    const li = document.createElement('li');
    li.className = `device${sel && sel.id === p.id ? ' selected' : ''}${st === 'online' ? ' online' : ''}`;

    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'pick';
    pick.insertAdjacentHTML('beforeend', '<svg><use href="#i-videocam"/></svg>');
    const names = document.createElement('span');
    names.className = 'names';
    const b = document.createElement('b');
    b.textContent = p.name;
    const small = document.createElement('small');
    small.textContent = 'Proyector';
    names.append(b, small);
    pick.append(names);
    pick.addEventListener('click', () => select(p.id));

    const chip = document.createElement('span');
    chip.className = `live-chip${st === 'online' ? ' on' : ''}`;
    chip.textContent = st === 'online' ? 'En línea'
      : st === 'unauthorized' ? 'Código cambiado'
        : st === 'unknown' ? 'Revisando…' : 'Sin respuesta';

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'icon-btn';
    more.setAttribute('aria-label', `Opciones de ${p.name}`);
    more.insertAdjacentHTML('beforeend', '<svg><use href="#i-more"/></svg>');
    more.addEventListener('click', () => openMenu(p));

    li.append(pick, chip, more);
    list.append(li);
  }
}

function renderAddSheet() {
  $('phone-name-label').textContent = store.phoneName || 'Sin nombre';
  $('spotify-row').hidden = !spotifyClientId;
  $('spotify-row-label').textContent = spotifyLoggedIn() ? 'Spotify conectado' : 'Spotify sin conectar';
  $('spotify-row-btn').textContent = spotifyLoggedIn() ? 'Cerrar sesión' : 'Conectar';
}

// ---------------------------------------------------------------------------
// Version. The relay writes it into the page and loads app.js with ?v=, so
// this is the code that is running. If the server has a newer one (a home
// screen app on iOS can keep an old page for a long time), say so.

const metaVersion = document.querySelector('meta[name="app-version"]');
const APP_VERSION = metaVersion && !metaVersion.content.includes('__') ? metaVersion.content : 'dev';
let serverVersion = null;

function renderVersion() {
  // Only in the Pantallas sheet (tap the screen's name).
  const el = $('app-ver');
  const stale = serverVersion && APP_VERSION !== 'dev' && serverVersion !== APP_VERSION;
  el.classList.toggle('stale', !!stale);
  el.textContent = stale ? 'Nueva versión · tocar para actualizar' : `versión ${APP_VERSION}`;
}

async function checkVersion() {
  try {
    const v = await (await fetch('version.json', { cache: 'no-store' })).json();
    if (typeof v.version === 'string') serverVersion = v.version;
    if (typeof v.assistant === 'boolean' && (v.assistant !== assistantOn || !assistantKnown)) {
      assistantOn = v.assistant;
      assistantKnown = true;
      render();
    }
  } catch {
    // Offline: keep what we knew.
  }
  renderVersion();
}

$('app-ver').addEventListener('click', () => {
  if ($('app-ver').classList.contains('stale')) location.reload();
  else toast(`Versión ${APP_VERSION}`);
});

// ---------------------------------------------------------------------------
// Polling every 3 s while the page is visible, like the app; the other
// projectors' dots every 4th time.

setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (spotifyLoggedIn()) pollSpotify();
  if (!current()) return;
  refresh();
  if (++ticks % 4 === 0) refreshOthers();
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refresh();
    checkVersion();
    if (spotifyLoggedIn()) pollSpotify();
  }
});

// A pairing link in the address (#pair?v=1&id=…): the projector's QR opened
// with the phone's camera.
if (location.hash.startsWith('#pair?')) {
  const text = location.hash;
  history.replaceState(null, '', location.pathname);
  addFromText(text);
} else if (['#search', '#tracks', '#mask', '#camera'].includes(location.hash)) {
  history.replaceState(null, '', location.pathname);
}

render();
refresh();
refreshOthers();
renderVersion();
checkVersion();
spotifyCallback().then((wasCallback) => {
  if (!wasCallback && spotifyLoggedIn()) {
    // A token from before a new permission was added: connect again.
    const have = String(spToken.scope || '').split(' ');
    if (!SPOTIFY_SCOPES.every((sc) => have.includes(sc))) {
      dropSpotify();
      toast('Spotify pide un permiso nuevo (guardar en proyector_13): toca Conectar Spotify');
    } else {
      pollSpotify();
    }
  }
  render();
});
