// ── Avatar ─────────────────────────────────────────────────────────────────────
const _AVATAR_MAX_BYTES = 400 * 1024;   // 400 KB hard cap
const _AVATAR_MAX_DIM   = 512;          // longest side in pixels
let _avatarDataUrl = localStorage.getItem('reDriveRiderAvatarB64') || null;

function pickAvatar() {
  document.getElementById('avatar-input')?.click();
}

function _onAvatarFileSelected(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => _avatarProcessImage(e.target.result);
  reader.readAsDataURL(file);
}

function _avatarProcessImage(srcDataUrl) {
  const img = new Image();
  img.onload = () => {
    // Scale down so the longest side ≤ _AVATAR_MAX_DIM; never upscale
    let w = img.width, h = img.height;
    const scale = Math.min(_AVATAR_MAX_DIM / Math.max(w, h), 1);
    w = Math.round(w * scale);
    h = Math.round(h * scale);

    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);

    // JPEG compress down until under byte budget
    let quality = 0.85;
    let dataUrl;
    do {
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      quality = Math.max(quality - 0.1, 0.1);
    } while (dataUrl.length * 0.75 > _AVATAR_MAX_BYTES && quality > 0.1);

    _setAvatar(dataUrl);
  };
  img.src = srcDataUrl;
}

function _setAvatar(dataUrl) {
  _avatarDataUrl = dataUrl;
  localStorage.setItem('reDriveRiderAvatarB64', dataUrl);
  _refreshAvatarThumb();
  const sub = document.getElementById('avatar-sub');
  if (sub) sub.textContent = 'Sent to driver ✓';
  _sendAvatar(dataUrl);
}

function _refreshAvatarThumb() {
  const thumb = document.getElementById('avatar-thumb');
  if (!thumb) return;
  if (_avatarDataUrl) {
    thumb.style.backgroundImage = 'url(' + _avatarDataUrl + ')';
    thumb.classList.add('has-avatar');
  } else {
    thumb.style.backgroundImage = '';
    thumb.classList.remove('has-avatar');
  }
}

function _sendAvatar(dataUrl) {
  if (!_serverWs || _serverWs.readyState !== WebSocket.OPEN) return;
  try { _serverWs.send(JSON.stringify({ type: 'set_avatar', data: dataUrl })); } catch(_) {}
}

// ── State ──────────────────────────────────────────────────────────────────────
let _serverWs        = null;
let _restimWs        = null;
let _srvRetry        = 1000;   // ms, exponential backoff
let _rsRetry         = 2000;
let _srvTimer        = null;
let _rsTimer         = null;
let _bridgeOn        = true;
let _restimUrl       = 'ws://localhost:12346/tcode';
let _driverConnected = false;

// ── Rider safety: local STOP + volume ceiling ────────────────────────────────
// Independent of the driver — cuts or caps whatever the room sends before it
// reaches local ReStim. STOP is axis-agnostic (zeroes the common volume axes);
// the ceiling scales only the rider's declared volume axis so position axes
// are never distorted.
let _riderStopped = false;
let _riderCap = (() => {
  const v = parseInt(localStorage.getItem('reDriveRiderCap') || '100', 10);
  return isNaN(v) ? 1 : Math.max(0, Math.min(100, v)) / 100;
})();
let _riderVolAxis = localStorage.getItem('reDriveRiderVolAxis') || 'V0';

// ── Server WebSocket ────────────────────────────────────────────────────────
function connectServer() {
  if (_serverWs) { try { _serverWs.close(); } catch(_) {} }
  setSrvStatus('warn', 'connecting…');
  _serverWs = new WebSocket(RIDER_WS);

  _serverWs.onopen = () => {
    _srvRetry = 1000;
    setSrvStatus('ok', 'connected');
    // Re-send saved avatar so driver sees it after any reconnect
    if (_avatarDataUrl) _sendAvatar(_avatarDataUrl);
  };

  _serverWs.onmessage = (e) => {
    const data = e.data;
    // T-code strings start with an axis letter, not '{'
    if (data[0] !== '{') {
      forwardTcode(data);
      return;
    }
    try { handleServerMsg(JSON.parse(data)); } catch(_) {}
  };

  _serverWs.onclose = () => {
    setSrvStatus('err', 'reconnecting…');
    clearTimeout(_srvTimer);
    _srvTimer = setTimeout(() => { if (_bridgeOn) connectServer(); }, _srvRetry);
    _srvRetry = Math.min(_srvRetry * 1.5, 15000);
  };

  _serverWs.onerror = () => setSrvStatus('err', 'error');
}

// ── ReStim WebSocket ────────────────────────────────────────────────────────
function connectRestim() {
  if (_restimWs) { try { _restimWs.close(); } catch(_) {} }
  setRsStatus('warn', 'connecting…');
  _restimUrl = document.getElementById('restim-url-input')?.value.trim()
               || 'ws://localhost:12346/tcode';
  _restimWs = new WebSocket(_restimUrl);

  _restimWs.onopen = () => {
    _rsRetry = 2000;
    setRsStatus('ok', 'connected');
  };

  _restimWs.onclose = () => {
    setRsStatus('err', 'waiting for ReStim…');
    clearTimeout(_rsTimer);
    _rsTimer = setTimeout(() => { if (_bridgeOn) connectRestim(); }, _rsRetry);
    _rsRetry = Math.min(_rsRetry * 1.5, 10000);
  };

  _restimWs.onerror = () => setRsStatus('err', 'cannot reach ReStim');
}

function forwardTcode(cmd) {
  if (_riderStopped) return;                       // local hard-stop — nothing passes
  if (!(_restimWs && _restimWs.readyState === WebSocket.OPEN)) return;
  _restimWs.send(_riderCap < 1 ? _applyCap(cmd) : cmd);
}

// Scale only the configured volume axis; leave position axes (beta/alpha) alone.
function _applyCap(cmd) {
  return cmd.split(' ').map(tok => {
    const m = tok.match(/^([A-Za-z]\d)(\d{1,4})(I\d{1,5})?$/);
    if (!m || m[1] !== _riderVolAxis) return tok;
    const v = Math.round(Math.min(9999, parseInt(m[2], 10)) * _riderCap);
    return m[1] + String(v).padStart(4, '0') + (m[3] || '');
  }).join(' ');
}

// ── Rider safety controls (called from inline handlers in rider_join.html) ────
function riderStop() {
  _riderStopped = true;
  // Axis-agnostic kill — zero both common volume axes immediately.
  if (_restimWs && _restimWs.readyState === WebSocket.OPEN) {
    try { _restimWs.send('V00000I0 L00000I0'); } catch(_) {}
  }
  _applyStopUI();
}

function riderResume() {
  _riderStopped = false;
  _applyStopUI();
}

function setRiderCap(pct) {
  const p = Math.max(0, Math.min(100, parseInt(pct, 10) || 0));
  _riderCap = p / 100;
  localStorage.setItem('reDriveRiderCap', String(p));
  const el = document.getElementById('rider-cap-val');
  if (el) el.textContent = p + '%';
}

function setRiderVolAxis(ax) {
  _riderVolAxis = ax;
  localStorage.setItem('reDriveRiderVolAxis', ax);
}

function _applyStopUI() {
  const btn = document.getElementById('rider-stop-btn');
  const card = document.getElementById('safety-card');
  if (btn) btn.textContent = _riderStopped ? '▶  Resume' : '■  STOP';
  if (card) card.classList.toggle('stopped', _riderStopped);
}

function _initRiderSafety() {
  const slider = document.getElementById('rider-cap-slider');
  const val    = document.getElementById('rider-cap-val');
  const axSel  = document.getElementById('rider-vol-axis');
  const pct    = Math.round(_riderCap * 100);
  if (slider) slider.value = pct;
  if (val)    val.textContent = pct + '%';
  if (axSel)  axSel.value = _riderVolAxis;
  _applyStopUI();
}

// ── Server message handler ──────────────────────────────────────────────────
function handleServerMsg(msg) {
  switch (msg.type) {
    case 'rider_state':
      updateStats(msg);
      break;
    case 'bottle_status':
      handleBottle(msg);
      break;
    case 'driver_joined':
      setSrvStatus('ok', 'driver connected');
      _driverConnected = true;
      break;
    case 'driver_left':
      setSrvStatus('ok', 'waiting for driver…');
      _driverConnected = false;
      updateStats({ driver_connected: false });
      break;
    case 'ping':
      if (_serverWs && _serverWs.readyState === WebSocket.OPEN)
        _serverWs.send(JSON.stringify({ type: 'pong' }));
      break;
  }
}

// ── Feel text ───────────────────────────────────────────────────────────────
// Maps pattern name → [headline, flavour descriptor]
// Must match PATTERNS list in engine.py: Hold, Sine, Ramp ↑, Ramp ↓, Pulse, Burst, Random, Edge
const _PATTERN_FEEL = {
  'Hold':    ['Steady hold',       'constant pressure'],
  'Sine':    ['Rhythmic waves',    'smooth sine pulse'],
  'Ramp ↑':  ['Building up',       'rising intensity'],
  'Ramp ↓':  ['Easing down',       'falling intensity'],
  'Pulse':   ['Sharp pulses',      'quick bursts'],
  'Burst':   ['Burst pattern',     'repeated surges'],
  'Random':  ['Varied sensation',  'unpredictable rhythm'],
  'Edge':    ['Edging pattern',    'teasing waves'],
};

function buildFeelText(d) {
  const pat   = d.pattern || 'Hold';
  const vol   = d.vol     ?? 0;
  const hz    = Math.max(0.05, d.hz   ?? 0.5);
  const depth = d.depth   ?? 1.0;

  if (!d.driver_connected) {
    return { main: 'Waiting for driver…', sub: '' };
  }
  if (vol < 0.005) {
    return { main: 'Idle', sub: 'signal paused' };
  }

  const known = _PATTERN_FEEL[pat];
  const main  = known ? known[0] : pat;
  const desc  = known ? known[1] : 'active';
  const hzStr = hz.toFixed(1) + ' Hz';
  const sub   = `${hzStr}  ·  ${desc}  ·  ${Math.round(depth * 100)}% depth`;

  return { main, sub };
}

// ── Stats display ───────────────────────────────────────────────────────────
function updateStats(d) {
  _driverConnected = !!d.driver_connected;

  const vol       = d.vol       ?? 0;
  const hz        = Math.max(0.05, d.hz ?? 0.5);
  const beta      = d.beta      ?? 5000;
  const intensity = d.intensity ?? 0;

  // ── Driver name ──────────────────────────────────────────────────────────
  const nameEl = document.getElementById('driver-name-disp');
  if (nameEl && d.driver_name) nameEl.textContent = d.driver_name;

  // ── Orb ──────────────────────────────────────────────────────────────────
  const orb = document.getElementById('feel-orb');
  if (orb) {
    const quiet = !_driverConnected || intensity < 0.01;
    orb.classList.toggle('quiet', quiet);

    if (!quiet) {
      // Breathing speed tracks stimulation frequency
      const period = (1 / hz).toFixed(2);
      orb.style.animationDuration = period + 's';

      // Glow and size scale with output volume
      const sz   = Math.round(90 + vol * 36);          // 90 → 126 px
      const g1   = Math.round(18 + vol * 56);          // inner glow radius
      const g2   = Math.round(50 + vol * 80);          // outer glow radius
      const a1   = (0.12 + vol * 0.45).toFixed(2);
      const a2   = (0.03 + vol * 0.12).toFixed(2);
      orb.style.width     = sz + 'px';
      orb.style.height    = sz + 'px';
      orb.style.boxShadow =
        `0 0 ${g1}px rgba(95,163,255,${a1}), 0 0 ${g2}px rgba(95,163,255,${a2})`;
    } else {
      orb.style.animationDuration = '';
      orb.style.width     = '';
      orb.style.height    = '';
      orb.style.boxShadow = '';
    }
  }

  // ── Feel text ─────────────────────────────────────────────────────────────
  const ft       = buildFeelText(d);
  const feelText = document.getElementById('feel-text');
  const feelSub  = document.getElementById('feel-sub');
  if (feelText) feelText.textContent = ft.main;
  if (feelSub)  feelSub.textContent  = ft.sub;

  // ── Beta position dot ─────────────────────────────────────────────────────
  // beta 0 = fully A-side (left), beta 9999 = fully B-side (right)
  const betaDot = document.getElementById('beta-dot');
  if (betaDot) {
    betaDot.style.left = ((beta / 9999) * 100).toFixed(1) + '%';
  }

  // ── Output bar ────────────────────────────────────────────────────────────
  const volBar    = document.getElementById('vol-bar');
  const volPctEl  = document.getElementById('vol-pct');
  const volPctVal = Math.round(vol * 100);
  if (volBar)   volBar.style.width   = volPctVal + '%';
  if (volPctEl) volPctEl.textContent = _driverConnected ? (volPctVal + '%') : '—';

  // ── Ramp row ──────────────────────────────────────────────────────────────
  const rampRow = document.getElementById('ramp-row');
  if (rampRow) {
    if (d.ramp_active) {
      rampRow.style.display = 'flex';
      const pct  = Math.round((d.ramp_progress ?? 0) * 100);
      const rbar = document.getElementById('ramp-bar');
      const rval = document.getElementById('s-ramp');
      if (rbar) rbar.style.width = pct + '%';
      if (rval) rval.textContent =
        pct + '% → ' + Math.round((d.ramp_target ?? 0) * 100) + '%';
    } else {
      rampRow.style.display = 'none';
    }
  }

  // ── Bottle overlay (driven from rider_state so it works on page load + auto-hides) ──
  if (d.bottle_active !== undefined) {
    const overlay = document.getElementById('bottle-overlay');
    const cd      = document.getElementById('bottle-cd');
    if (overlay) {
      if (d.bottle_active) {
        overlay.style.display = 'flex';
        if (cd) cd.textContent = Math.ceil(d.bottle_remaining ?? 0) + 's';
      } else {
        overlay.style.display = 'none';
      }
    }
  }

  // ── Watch-along video sync ──────────────────────────────────────────────────
  if (d.media_active !== undefined) handleMediaSync(d);
}

// ── Watch-along ───────────────────────────────────────────────────────────────
// The driver broadcasts its funscript playhead; the rider loads a matching video
// (the driver's shared URL or their own local copy) and we keep it in step.
let _mediaLoaded   = false;   // rider has loaded a video source
let _mediaSrcSeen  = '';      // the driver's last shared URL (for one-click load)
let _lastMediaState = null;   // most recent media_* fields, for use inside clicks
const MEDIA_DRIFT_S = 0.4;    // re-seek only when off by more than this

function handleMediaSync(d) {
  _lastMediaState = d;
  const card = document.getElementById('watch-card');
  if (!card) return;
  const active = d.media_active && d.media_has_video;
  card.style.display = active ? '' : 'none';
  if (!active) return;

  const nameEl = document.getElementById('watch-name');
  if (nameEl) nameEl.textContent = d.media_name || '';

  // Offer one-click load of the driver's shared URL (until the rider loads one)
  const offer = document.getElementById('watch-offer');
  const canOffer = !!d.media_src && !_mediaLoaded;
  if (offer) offer.style.display = canOffer ? '' : 'none';
  if (canOffer) _mediaSrcSeen = d.media_src;

  if (!_mediaLoaded) return;
  const v = document.getElementById('watch-video');
  if (!v || !v.duration) return;

  const targetS = (d.media_pos_ms || 0) / 1000;
  if (d.media_playing && v.paused)  v.play().catch(() => {});
  if (!d.media_playing && !v.paused) v.pause();
  if (Math.abs(v.currentTime - targetS) > MEDIA_DRIFT_S) v.currentTime = targetS;
}

function _watchStart(v) {
  // Called inside the user's click so autoplay-with-audio is allowed.
  _mediaLoaded = true;
  v.style.display = 'block';
  const offer = document.getElementById('watch-offer');
  if (offer) offer.style.display = 'none';
  v.onloadedmetadata = () => {
    if (_lastMediaState && _lastMediaState.media_playing) {
      v.currentTime = (_lastMediaState.media_pos_ms || 0) / 1000;
      v.play().catch(() => {});
    }
  };
}

function watchLoadShared() {
  const v = document.getElementById('watch-video');
  if (!v || !_mediaSrcSeen) return;
  v.src = _mediaSrcSeen;
  _watchStart(v);
}

function watchLoadFile(file) {
  if (!file) return;
  const v = document.getElementById('watch-video');
  if (v.src && v.src.startsWith('blob:')) URL.revokeObjectURL(v.src);
  v.src = URL.createObjectURL(file);
  _watchStart(v);
}

// ── Bottle overlay ──────────────────────────────────────────────────────────
function handleBottle(msg) {
  const overlay = document.getElementById('bottle-overlay');
  const cd      = document.getElementById('bottle-cd');
  if (!overlay) return;
  if (msg.active ?? (msg.remaining > 0)) {
    overlay.style.display = 'flex';
    if (cd) cd.textContent = (msg.remaining ?? 0) + 's';
  } else {
    overlay.style.display = 'none';
  }
}

// ── Status helpers ──────────────────────────────────────────────────────────
function setSrvStatus(level, text) {
  const dot = document.getElementById('srv-dot');
  const txt = document.getElementById('srv-txt');
  if (dot) dot.className = 'bdot ' + level;
  if (txt) txt.textContent = text;
}

function setRsStatus(level, text) {
  const dot = document.getElementById('rs-dot');
  const txt = document.getElementById('rs-txt');
  if (dot) dot.className = 'bdot ' + level;
  if (txt) txt.textContent = text;
}

// ── Public controls ─────────────────────────────────────────────────────────
function reconnect() {
  _bridgeOn = true;
  _srvRetry = 1000;
  _rsRetry  = 2000;
  clearTimeout(_srvTimer);
  clearTimeout(_rsTimer);
  connectServer();
  connectRestim();
}

// ── Tab visibility keepalive ─────────────────────────────────────────────────
// When a backgrounded tab comes back to the foreground, immediately ping so
// the server knows we're alive (prevents the room from being culled).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (_serverWs && _serverWs.readyState === WebSocket.OPEN) {
    try { _serverWs.send(JSON.stringify({ type: 'ping' })); } catch(_) {}
  }
});

// ── Init ────────────────────────────────────────────────────────────────────
_refreshAvatarThumb();   // restore saved avatar thumbnail on page load
_initRiderSafety();      // restore saved volume ceiling / stop state
reconnect();
