'use strict';

// Cámara IP (RTSP en la red local).
//
// El video viaja directo de la cámara al proyector en la LAN. Esta vista
// configura URL/credenciales (guardadas en cameras.json en el proyector;
// nunca regresan en texto plano por GET) y abre/cierra la vista o alterna
// el audio desde la PWA. Loaded after app.js.

// {pid, loading, busy, camera, open, muted, status, error}
let camCfg = null;
let camQuickBusy = false;

function camProjector() {
  return camCfg && store.projectors.find((x) => x.id === camCfg.pid);
}

function camOnline(p = camProjector()) {
  return stateOf(p) === 'online';
}

/// Si el usuario pega "rtsp://user:pass@192.168.1.50:554/stream1", separa
/// usuario y contraseña y deja la URL limpia.
function splitRtspCredentials(raw) {
  const text = String(raw || '').trim();
  const match = text.match(/^(rtsps?:\/\/)([^/@\s]+)@(.+)$/i);
  if (!match) return { url: text, user: '', password: '', extracted: false };
  const [, scheme, userInfo, rest] = match;
  const colon = userInfo.indexOf(':');
  const decode = (s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  };
  const user = colon < 0 ? decode(userInfo) : decode(userInfo.slice(0, colon));
  const password = colon < 0 ? '' : decode(userInfo.slice(colon + 1));
  return { url: `${scheme}${rest}`, user, password, extracted: true };
}

function applyCameraSnapshot(data) {
  if (!camCfg || !data) return;
  const list = Array.isArray(data.cameras) ? data.cameras : [];
  camCfg.camera = list[0] || null;
  camCfg.open = !!data.open;
  camCfg.muted = data.muted !== false;
  camCfg.status = data.status || 'idle';
  camCfg.error = data.error || null;
  if (health) {
    health.camera = {
      configured: !!camCfg.camera,
      open: camCfg.open,
      id: camCfg.camera ? camCfg.camera.id : null,
      name: camCfg.camera ? camCfg.camera.name : null,
      muted: camCfg.muted,
      status: camCfg.status,
    };
  }
}

function fillCameraForm() {
  const c = camCfg && camCfg.camera;
  $('cam-name').value = c ? (c.name || '') : '';
  $('cam-url').value = c ? (c.url || '') : '';
  $('cam-user').value = c ? (c.user || '') : '';
  $('cam-pass').value = '';
  $('cam-pass').placeholder = c && c.hasPassword ? 'Guardada (vacío para conservar)' : 'Opcional';
  $('cam-clear-pass').checked = false;
  $('cam-clear-pass-row').hidden = !(c && c.hasPassword);
  $('cam-error').hidden = true;
}

async function openCameraConfig(p) {
  closeSheets();
  select(p.id);
  camCfg = {
    pid: p.id,
    loading: true,
    busy: false,
    camera: null,
    open: false,
    muted: true,
    status: 'idle',
    error: null,
  };
  fillCameraForm();
  pushView('camera');
  await loadCameraConfig(p);
}

async function loadCameraConfig(p) {
  if (!camCfg || camCfg.pid !== p.id) return;
  camCfg.loading = true;
  renderCamera();
  const r = await api(p, 'cameras');
  if (!camCfg || camCfg.pid !== p.id) return;
  camCfg.loading = false;
  if (r.status === 200 && r.data.ok) {
    applyCameraSnapshot(r.data);
    fillCameraForm();
  } else {
    $('cam-error').textContent = errorText(r, p);
    $('cam-error').hidden = false;
  }
  renderCamera();
  renderCameraQuick(current());
}

function camShowError(msg) {
  $('cam-error').textContent = msg;
  $('cam-error').hidden = !msg;
}

async function saveCameraConfig(e) {
  e.preventDefault();
  const p = camProjector();
  if (!camCfg || !p || camCfg.busy) return;
  if (!camOnline(p)) {
    camShowError(`${p.name} no responde. Revisa que esté prendido.`);
    return;
  }

  const split = splitRtspCredentials($('cam-url').value);
  const url = split.url;
  const user = ($('cam-user').value.trim() || split.user);
  const password = $('cam-pass').value || split.password;
  const clearPassword = $('cam-clear-pass').checked && !password;
  const name = $('cam-name').value.trim() || 'Cámara';

  if (!/^rtsps?:\/\/[^\s/]+/i.test(url)) {
    camShowError('La URL debe empezar con rtsp:// e incluir la IP de la cámara');
    $('cam-url').focus();
    return;
  }
  if (split.extracted) {
    $('cam-url').value = url;
    if (!$('cam-user').value.trim() && split.user) $('cam-user').value = split.user;
  }

  camCfg.busy = true;
  camShowError('');
  renderCamera();
  try {
    const body = {
      id: camCfg.camera ? camCfg.camera.id : 'cam-1',
      name,
      url,
      user,
      clearPassword,
    };
    if (password) body.password = password;
    const r = await api(p, 'cameras', { method: 'POST', body });
    if (r.status !== 200 || !r.data.ok) {
      camShowError(errorText(r, p));
      return;
    }
    applyCameraSnapshot(r.data);
    fillCameraForm();
    toast(`Cámara guardada en ${p.name}`);
    setTimeout(refresh, 500);
  } finally {
    if (camCfg) camCfg.busy = false;
    renderCamera();
    renderCameraQuick(current());
  }
}

async function confirmDeleteCamera() {
  const p = camProjector();
  if (!camCfg || !p || !camCfg.camera || camCfg.busy) return;
  closeSheets();
  camCfg.busy = true;
  camShowError('');
  renderCamera();
  try {
    const r = await api(p, 'cameras', {
      method: 'POST',
      body: { delete: true, id: camCfg.camera.id },
    });
    if (r.status !== 200 || !r.data.ok) {
      camShowError(errorText(r, p));
      return;
    }
    applyCameraSnapshot(r.data);
    fillCameraForm();
    toast(`Cámara eliminada de ${p.name}`);
    setTimeout(refresh, 500);
  } finally {
    if (camCfg) camCfg.busy = false;
    renderCamera();
    renderCameraQuick(current());
  }
}

async function controlCamera(p, body) {
  if (!p) return null;
  const r = await api(p, 'camera', { method: 'POST', body });
  if (r.status !== 200 || !r.data.ok) {
    toast(errorText(r, p), { error: true });
    return null;
  }
  if (camCfg && camCfg.pid === p.id) applyCameraSnapshot(r.data);
  if (p === current() && health) {
    const list = Array.isArray(r.data.cameras) ? r.data.cameras : [];
    const cam = list[0] || null;
    health.camera = {
      configured: !!cam,
      open: !!r.data.open,
      id: cam ? cam.id : null,
      name: cam ? cam.name : null,
      muted: r.data.muted !== false,
      status: r.data.status || 'idle',
    };
  }
  renderCamera();
  renderCameraQuick(current());
  setTimeout(refresh, 900);
  return r.data;
}

// --- Wiring -----------------------------------------------------------------

$('cam-url').addEventListener('input', () => {
  const split = splitRtspCredentials($('cam-url').value);
  if (!split.extracted) return;
  $('cam-url').value = split.url;
  if (!$('cam-user').value.trim() && split.user) $('cam-user').value = split.user;
  if (!$('cam-pass').value && split.password) {
    $('cam-pass').value = split.password;
    $('cam-clear-pass').checked = false;
  }
  toast('Separamos el usuario y contraseña de la URL');
});

$('cam-pass').addEventListener('input', () => {
  if ($('cam-pass').value) $('cam-clear-pass').checked = false;
});

$('cam-form').addEventListener('submit', saveCameraConfig);

$('cam-delete').addEventListener('click', () => {
  const p = camProjector();
  if (!camCfg || !p || !camCfg.camera) return;
  $('cam-confirm-title').textContent = `¿Eliminar "${camCfg.camera.name}"?`;
  $('cam-confirm-text').textContent = `Se borrará de ${p.name} junto con sus credenciales.`;
  openSheet('sheet-camera-confirm');
});

$('cam-confirm-ok').addEventListener('click', confirmDeleteCamera);

$('cam-toggle').addEventListener('click', async () => {
  const p = camProjector();
  if (!camCfg || !p || camCfg.busy) return;
  camCfg.busy = true;
  renderCamera();
  try {
    const open = !camCfg.open;
    const data = await controlCamera(p, { open });
    if (data) toast(open ? `Mostrando cámara en ${p.name}` : 'Cámara cerrada');
  } finally {
    if (camCfg) camCfg.busy = false;
    renderCamera();
  }
});

$('cam-mute').addEventListener('click', async () => {
  const p = camProjector();
  if (!camCfg || !p || !camCfg.open || camCfg.busy) return;
  camCfg.busy = true;
  renderCamera();
  try {
    const muted = !camCfg.muted;
    const data = await controlCamera(p, { muted });
    if (data) toast(muted ? 'Cámara silenciada' : 'Audio de cámara activado');
  } finally {
    if (camCfg) camCfg.busy = false;
    renderCamera();
  }
});

$('cam-quick-open').addEventListener('click', async () => {
  const p = current();
  const c = health && health.camera;
  if (!p || !c || !c.configured || camQuickBusy) return;
  if (c.open) return;
  camQuickBusy = true;
  renderCameraQuick(p);
  try {
    const data = await controlCamera(p, { open: true });
    if (data) toast(`Mostrando ${c.name || 'cámara'} en ${p.name}`);
  } finally {
    camQuickBusy = false;
    renderCameraQuick(current());
  }
});

$('cam-quick-close').addEventListener('click', async () => {
  const p = current();
  if (!p || camQuickBusy) return;
  camQuickBusy = true;
  renderCameraQuick(p);
  try {
    const data = await controlCamera(p, { open: false });
    if (data) toast('Cámara cerrada');
  } finally {
    camQuickBusy = false;
    renderCameraQuick(current());
  }
});

$('cam-quick-mute').addEventListener('click', async () => {
  const p = current();
  const c = health && health.camera;
  if (!p || !c || !c.open || camQuickBusy) return;
  camQuickBusy = true;
  renderCameraQuick(p);
  try {
    const muted = !(c.muted !== false);
    const data = await controlCamera(p, { muted });
    if (data) toast(muted ? 'Cámara silenciada' : 'Audio de cámara activado');
  } finally {
    camQuickBusy = false;
    renderCameraQuick(current());
  }
});

// --- Rendering --------------------------------------------------------------

function renderCameraQuick(p) {
  const bar = $('camera-quick');
  if (!bar) return;
  const online = !!p && stateOf(p) === 'online';
  const c = health && health.camera;
  const show = online && !!(c && c.configured);
  bar.hidden = !show;
  if (!show) return;

  const open = !!c.open;
  const muted = c.muted !== false;
  bar.classList.toggle('open', open);
  $('cam-quick-name').textContent = c.name || 'Cámara';
  $('cam-quick-sub').textContent = open
    ? (c.status === 'reconnecting'
      ? 'Reconectando…'
      : muted ? `En ${p.name} · silenciada` : `En ${p.name} · con audio`)
    : `Abrir en ${p.name}`;
  $('cam-quick-chip').hidden = !open;
  $('cam-quick-mute').hidden = !open;
  $('cam-quick-close').hidden = !open;
  $('cam-quick-open').disabled = camQuickBusy;
  $('cam-quick-mute').disabled = camQuickBusy;
  $('cam-quick-close').disabled = camQuickBusy;
  $('cam-quick-mute-icon').setAttribute('href', muted ? '#i-vol-off' : '#i-vol-mute');
  $('cam-quick-mute').setAttribute('aria-label', muted ? 'Activar audio de la cámara' : 'Silenciar cámara');
}

function renderCamera() {
  if (!camCfg || view !== 'camera') return;
  const p = camProjector();
  const online = camOnline(p);
  const c = camCfg.camera;

  // Keep live state in sync with periodic /health polling when viewing the config screen.
  if (p && p === current() && health && health.camera && !camCfg.busy) {
    camCfg.open = !!health.camera.open;
    camCfg.muted = health.camera.muted !== false;
    camCfg.status = health.camera.status || camCfg.status;
  }

  $('cam-help').textContent = !online
    ? 'La pantalla no responde: revisa que esté prendida.'
    : camCfg.loading
      ? 'Leyendo configuración del proyector…'
      : 'Configura tu cámara RTSP de la red local. Se guarda solo en el proyector y el video nunca sale de tu casa.';

  $('cam-delete').hidden = !c || !online || camCfg.loading;
  $('cam-delete').disabled = camCfg.busy;

  const showLive = !!c && online && !camCfg.loading;
  $('cam-live-card').hidden = !showLive;
  if (showLive) {
    $('cam-live-name').textContent = c.name;
    $('cam-live-state').textContent = camCfg.open
      ? (camCfg.status === 'reconnecting'
        ? 'Reconectando…'
        : camCfg.muted ? `Mostrándose en ${p.name} (silenciada)` : `Mostrándose en ${p.name} (con audio)`)
      : `Lista para proyectar en ${p.name}`;
    const chip = $('cam-live-chip');
    chip.className = `live-chip${camCfg.open ? ' on' : ''}`;
    chip.textContent = camCfg.open ? 'En vivo' : 'Cerrada';

    $('cam-toggle').className = `btn ${camCfg.open ? 'soft' : 'primary'}`;
    $('cam-toggle-label').textContent = camCfg.open ? 'Cerrar cámara' : 'Ver en el proyector';
    $('cam-toggle').disabled = camCfg.busy;

    $('cam-mute').hidden = !camCfg.open;
    $('cam-mute').disabled = camCfg.busy;
    $('cam-mute-icon').setAttribute('href', camCfg.muted ? '#i-vol-off' : '#i-vol-mute');
    $('cam-mute-label').textContent = camCfg.muted ? 'Activar audio' : 'Silenciar';
  }

  const disabled = !online || camCfg.loading || camCfg.busy;
  for (const id of ['cam-name', 'cam-url', 'cam-user', 'cam-pass', 'cam-clear-pass', 'cam-save']) {
    $(id).disabled = disabled;
  }
}
