(function pocketPad() {
  'use strict';

  const calibration = globalThis.PocketPadCalibration;
  const INPUT_MAGIC = 0x42;
  const INPUT_VERSION = 1;
  const KEEPALIVE_MS = 40;
  const MAX_BUFFERED_BYTES = 20;
  const MIN_DIGITAL_PRESS_MS = 50;
  const STORAGE_KEY = 'blackglass-pocketpad-gamepad-v7';
  const PREVIOUS_STORAGE_KEY = 'blackglass-pocketpad-gamepad-v6';
  const LEGACY_STORAGE_KEY = 'blackglass-pocketpad-precision-v2';
  const DRIVE_BUTTONS = new Map([
    [0x1000, '×'], [0x2000, '○'], [0x4000, '□'], [0x8000, '△'], [0x0100, 'L1'], [0x0200, 'R1']
  ]);
  const elements = Object.fromEntries([
    'connection-label', 'player-label', 'latency-label', 'input-latency-label', 'packet-label', 'profile-label', 'game-title',
    'layout-button', 'swap-button', 'motion-button', 'recenter-button', 'tune-button', 'fullscreen-button', 'controller-hint', 'notice', 'tuning-panel',
    'close-tuning', 'gyro-target-select', 'gyro-sensitivity-slider', 'gyro-sensitivity-output', 'deadzone-slider',
    'deadzone-output', 'curve-slider', 'curve-output', 'smoothing-slider', 'smoothing-output', 'invert-gyro-x',
    'invert-gyro-y', 'steering-value', 'steering-mode', 'input-monitor', 'ack-monitor', 'motion-security-note',
    'drive-side-select', 'drive-boost-select', 'drive-handbrake-select', 'drive-memory-note', 'smart-throttle',
    'smart-boost-label', 'smart-handbrake-label', 'output-mode-select', 'motion-mode-select', 'gamepad-swap-select', 'reset-pads',
    'pairing-overlay', 'pairing-button', 'pairing-copy', 'pairing-detail'
  ].map((id) => [id.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase()), document.getElementById(id)]));
  elements.connection = document.querySelector('.connection');

  const state = { buttons: 0, leftTrigger: 0, rightTrigger: 0, leftX: 0, leftY: 0, rightX: 0, rightY: 0 };
  const buttonPointers = new Map();
  const stickPointers = new Map();
  const sentPackets = new Map();
  let socket;
  let peerConnection;
  let rtcChannel;
  let connectionGeneration = 0;
  let reconnectTimer;
  let reconnectDelay = 250;
  let sequence = 0;
  let sendTimer = 0;
  let packetsThisSecond = 0;
  let droppedThisSecond = 0;
  let pingId = 0;
  let pingTimer;
  let rateTimer;
  let currentGameTitle = '';
  let currentGameKey = '';
  let currentLayout = 'gamepad';
  let motionEnabled = false;
  let motionPermission = 'unknown';
  let orientationQuaternion = null;
  let motionCenterQuaternion = null;
  let orientationSamples = 0;
  let lastMotionAt = 0;
  let smoothedGyroX = 0;
  let smoothedGyroY = 0;
  let smoothedGyroStrafe = 0;
  let gamepadSwapped = false;
  let motionMode = 'gamepad';
  let outputMode = 'auto';
  let virtualReady = false;
  let noticeTimer;
  let inputAckEma = null;
  let saved = loadSaved();
  let settings = calibration.sanitizeSettings(saved.settings);
  let gamePreferences = sanitizeGamePreferences(saved.gamePreferences);
  let padLayouts = sanitizePadLayouts(saved.padLayouts);
  let driveConfig = defaultDriveConfig();
  let padDrag = null;
  const pads = new Map();
  const pairingConfig = readHostedPairingConfig();

  function loadSaved() {
    try {
      const current = localStorage.getItem(STORAGE_KEY);
      const previous = localStorage.getItem(PREVIOUS_STORAGE_KEY) || localStorage.getItem('blackglass-pocketpad-gamepad-v5') || localStorage.getItem('blackglass-pocketpad-gamepad-v4') || localStorage.getItem('blackglass-pocketpad-gamepad-v3');
      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      const value = JSON.parse(current || previous || legacy || '{}');
      if (!value || typeof value !== 'object') return {};
      if (current) return value;
      if (previous) {
        if (value.settings?.smoothingMs === 4) value.settings.smoothingMs = 10;
        return value;
      }
      const legacySettings = value.settings && typeof value.settings === 'object' ? value.settings : {};
      return { settings: { deadzone: legacySettings.deadzone, responseCurve: legacySettings.responseCurve, smoothingMs: 10 } };
    } catch { return {}; }
  }

  function saveSettings() {
    saved = { settings: calibration.sanitizeSettings(settings), gamePreferences: sanitizeGamePreferences(gamePreferences), padLayouts: sanitizePadLayouts(padLayouts) };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch {}
  }

  function sanitizePadLayouts(input) {
    const result = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
    for (const [key, layouts] of Object.entries(input).slice(0, 81)) {
      if (!/^[a-z0-9]{2,64}$/.test(key) || !layouts || typeof layouts !== 'object') continue;
      result[key] = {};
      for (const mode of ['gamepad', 'drive', 'drivegyro']) {
        const entries = layouts[mode];
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
        const clean = {};
        for (const [id, rect] of Object.entries(entries).slice(0, 10)) {
          if (!/^[a-z-]{2,30}$/.test(id) || !rect || !['x', 'y', 'w', 'h'].every((name) => Number.isFinite(rect[name]))) continue;
          if (rect.x < 0 || rect.y < 0 || rect.w <= 0 || rect.h <= 0 || rect.x + rect.w > 1.001 || rect.y + rect.h > 1.001) continue;
          clean[id] = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
        }
        result[key][mode] = clean;
      }
    }
    return result;
  }

  function sanitizeDriveButton(value, fallback) {
    const numeric = Number(value);
    return DRIVE_BUTTONS.has(numeric) ? numeric : fallback;
  }

  function sanitizeGamePreferences(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const clean = {};
    for (const [key, value] of Object.entries(input).slice(0, 80)) {
      if (!/^[a-z0-9]{2,64}$/.test(key) || !value || typeof value !== 'object') continue;
      clean[key] = {
        layout: value.layout === 'drive' ? 'drive' : 'gamepad',
        gamepadSwapped: Boolean(value.gamepadSwapped),
        motionMode: ['gamepad', 'wheel', 'antigrav'].includes(value.motionMode) ? value.motionMode : 'gamepad',
        outputMode: ['auto', 'xbox', 'playstation'].includes(value.outputMode) ? value.outputMode : 'auto',
        steeringSide: value.steeringSide === 'left' ? 'left' : 'right',
        boostButton: sanitizeDriveButton(value.boostButton, 0x1000),
        handbrakeButton: sanitizeDriveButton(value.handbrakeButton, 0x4000)
      };
    }
    return clean;
  }

  function defaultDriveConfig() {
    return {
      steeringSide: settings.driveSteeringSide,
      boostButton: settings.driveBoostButton,
      handbrakeButton: settings.driveHandbrakeButton
    };
  }

  function gameKey(title) {
    const key = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 64);
    return key === 'blackglass' ? '' : key;
  }

  function looksLikeDrivingGame(title) {
    return /(forza|need for speed|grand theft auto|gta|burnout|assetto|racing|race|rally|dirt|grid|f1\b|crew|carx|project cars|beamng|wreckfest)/i.test(String(title || ''));
  }

  function looksLikeAntigravGame(title) {
    return /(redout|wipeout|antigrav|anti-grav|pacer)/i.test(String(title || ''));
  }

  function automaticOutputMode(title) {
    return /(god of war|horizon zero dawn|horizon forbidden west|spider-man|uncharted|last of us|ghost of tsushima|ratchet|returnal|sackboy)/i.test(String(title || ''))
      ? 'playstation'
      : 'xbox';
  }

  function readHostedPairingConfig() {
    try {
      const encoded = new URLSearchParams(location.hash.slice(1)).get('pair');
      if (!encoded) return null;
      const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - encoded.length % 4) % 4);
      const value = JSON.parse(atob(padded));
      const origin = new URL(value.origin);
      const privateHost = /^10(?:\.\d+){3}$/.test(origin.hostname)
        || /^192\.168(?:\.\d+){2}$/.test(origin.hostname)
        || /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}$/.test(origin.hostname)
        || origin.hostname === '127.0.0.1' || origin.hostname === 'localhost';
      if (value.v !== 1 || origin.protocol !== 'http:' || !privateHost || !/^[a-zA-Z0-9_-]{20,80}$/.test(value.token || '')) return null;
      return { origin: origin.origin, token: value.token };
    } catch { return null; }
  }

  function controllerToken() {
    if (pairingConfig) return pairingConfig.token;
    return location.pathname.match(/^\/c\/([^/]+)\//)?.[1] || '';
  }

  function clientId() {
    try {
      const stored = localStorage.getItem('blackglass-pocketpad-client');
      if (/^[a-zA-Z0-9_-]{8,80}$/.test(stored || '')) return stored;
      const created = crypto.randomUUID().replace(/-/g, '');
      localStorage.setItem('blackglass-pocketpad-client', created);
      return created;
    } catch { return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`; }
  }

  function deviceName() {
    const platform = navigator.userAgentData?.platform || navigator.platform || 'Phone';
    return String(platform).replace(/[^a-z0-9 ._-]/gi, '').slice(0, 24) || 'Phone';
  }

  function showNotice(message, duration = 2600) {
    elements.notice.textContent = message;
    elements.notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { elements.notice.hidden = true; }, duration);
  }

  function setConnection(status, message) {
    elements.connection.classList.toggle('connected', status === 'connected');
    elements.connection.classList.toggle('error', status === 'error');
    elements.connectionLabel.textContent = message;
  }

  function webSocketUrl() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ client: clientId(), name: deviceName() });
    return `${protocol}//${location.host}/ws/${controllerToken()}?${params}`;
  }

  function activeTransport() {
    if (rtcChannel?.readyState === 'open') return rtcChannel;
    if (socket?.readyState === WebSocket.OPEN) return socket;
    return null;
  }

  function transportBufferedAmount() { return Number(activeTransport()?.bufferedAmount) || 0; }
  function sendTransport(data) {
    const transport = activeTransport();
    if (!transport) return false;
    transport.send(data);
    return true;
  }

  function waitForIceGathering(connection, timeoutMs = 4000) {
    if (connection.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const timeout = setTimeout(done, timeoutMs);
      function done() {
        clearTimeout(timeout);
        connection.removeEventListener('icegatheringstatechange', changed);
        resolve();
      }
      function changed() { if (connection.iceGatheringState === 'complete') done(); }
      connection.addEventListener('icegatheringstatechange', changed);
    });
  }

  function transportOpened(label) {
    reconnectDelay = 250;
    setConnection('connected', label);
    sendState();
    startPing();
    vibrate(20);
    elements.pairingOverlay.hidden = true;
    elements.pairingButton.disabled = false;
    sendOutputPreference();
  }

  function transportClosed(message = 'Reconnecting…') {
    stopPing();
    elements.playerLabel.textContent = 'P—';
    setConnection('connecting', message);
    scheduleReconnect();
  }

  function attachRtcChannel(channel, generation) {
    if (generation !== connectionGeneration) return channel.close();
    rtcChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES;
    channel.addEventListener('message', (event) => handleServerMessage(event.data));
    channel.addEventListener('open', () => transportOpened('Direct · secure'));
    channel.addEventListener('close', () => {
      if (generation !== connectionGeneration) return;
      rtcChannel = null;
      transportClosed();
    });
    channel.addEventListener('error', () => setConnection('error', 'Direct link interrupted'));
    if (channel.readyState === 'open') transportOpened('Direct · secure');
  }

  async function connectRtc(generation) {
    setConnection('connecting', 'Securing direct link…');
    const offerResponse = await fetch(`/rtc/${controllerToken()}/offer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: clientId(), name: deviceName() }), cache: 'no-store'
    });
    const offer = await offerResponse.json();
    if (!offerResponse.ok) throw new Error(offer.error || 'Secure pairing was rejected');
    if (generation !== connectionGeneration) return;
    const connection = new RTCPeerConnection({ iceServers: [] });
    peerConnection = connection;
    connection.addEventListener('datachannel', (event) => attachRtcChannel(event.channel, generation));
    connection.addEventListener('connectionstatechange', () => {
      if (generation !== connectionGeneration) return;
      if (connection.connectionState === 'failed') {
        try { connection.close(); } catch {}
        peerConnection = null; rtcChannel = null;
        connectWebSocket(generation, 'Direct link unavailable · local fallback');
      }
    });
    await connection.setRemoteDescription(offer.offer);
    await connection.setLocalDescription(await connection.createAnswer());
    await waitForIceGathering(connection);
    if (generation !== connectionGeneration) return connection.close();
    const answerResponse = await fetch(`/rtc/${controllerToken()}/answer/${offer.sessionId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: connection.localDescription }), cache: 'no-store'
    });
    if (!answerResponse.ok) {
      const result = await answerResponse.json().catch(() => ({}));
      throw new Error(result.error || 'Secure link negotiation failed');
    }
    setTimeout(() => {
      if (generation !== connectionGeneration || rtcChannel?.readyState === 'open') return;
      try { connection.close(); } catch {}
      if (peerConnection === connection) peerConnection = null;
      rtcChannel = null;
      connectWebSocket(generation, 'Direct link timed out · local fallback');
    }, 7000);
  }

  function hostedBridgeUrl() {
    const query = new URLSearchParams({ origin: location.origin, client: clientId(), name: deviceName() });
    return `${pairingConfig.origin}/c/${pairingConfig.token}/bridge.html?${query}`;
  }

  function hostedFailure(message) {
    try { peerConnection?.close(); } catch {}
    peerConnection = null; rtcChannel = null;
    elements.pairingOverlay.hidden = false;
    elements.pairingButton.disabled = false;
    elements.pairingButton.textContent = 'Try again';
    elements.pairingCopy.textContent = message;
    setConnection('error', 'Pairing needs attention');
  }

  function connectHosted() {
    if (!pairingConfig) return;
    const generation = ++connectionGeneration;
    elements.pairingButton.disabled = true;
    elements.pairingButton.textContent = 'Connecting…';
    elements.pairingCopy.textContent = 'Creating a private direct link to this PC…';
    setConnection('connecting', 'Pairing direct link…');
    const popup = window.open(hostedBridgeUrl(), 'blackglass-pocketpad-bridge', 'popup,width=420,height=520');
    if (!popup) return hostedFailure('The browser blocked the pairing window. Allow pop-ups for this page, then try again.');
    const expectedOrigin = pairingConfig.origin;
    const timeout = setTimeout(() => {
      window.removeEventListener('message', onBridgeMessage);
      hostedFailure('The PC did not answer in time. Check that Blackglass is open and both devices use the same Wi-Fi.');
    }, 18000);
    async function onBridgeMessage(event) {
      if (event.origin !== expectedOrigin || event.source !== popup || event.data?.type !== 'blackglass-rtc-offer') return;
      window.removeEventListener('message', onBridgeMessage);
      clearTimeout(timeout);
      try {
        const connection = new RTCPeerConnection({ iceServers: [] });
        peerConnection = connection;
        connection.addEventListener('datachannel', (channelEvent) => attachRtcChannel(channelEvent.channel, generation));
        connection.addEventListener('connectionstatechange', () => {
          if (generation === connectionGeneration && connection.connectionState === 'failed') hostedFailure('The direct link failed. Keep both devices on the same Wi-Fi and try again.');
        });
        await connection.setRemoteDescription(event.data.offer);
        await connection.setLocalDescription(await connection.createAnswer());
        await waitForIceGathering(connection);
        if (generation !== connectionGeneration) return connection.close();
        popup.postMessage({
          type: 'blackglass-rtc-answer', sessionId: event.data.sessionId,
          answer: { type: connection.localDescription.type, sdp: connection.localDescription.sdp }
        }, expectedOrigin);
      } catch (error) { hostedFailure(error.message || 'Secure pairing failed.'); }
    }
    window.addEventListener('message', onBridgeMessage);
  }

  function connectWebSocket(generation, status = 'Connecting…') {
    if (generation !== connectionGeneration) return;
    if (socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(socket.readyState)) return;
    setConnection('connecting', status);
    try { socket = new WebSocket(webSocketUrl()); } catch { return scheduleReconnect(); }
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', () => {
      if (generation !== connectionGeneration) return socket.close();
      transportOpened(location.protocol === 'https:' ? 'Connected · secure' : 'Connected · local');
    });
    socket.addEventListener('message', (event) => handleServerMessage(event.data));
    socket.addEventListener('close', (event) => {
      if (generation !== connectionGeneration) return;
      socket = null;
      elements.playerLabel.textContent = 'P—';
      setConnection(event.code === 4004 ? 'error' : 'connecting', event.code === 4004 ? 'Four players connected' : 'Reconnecting…');
      scheduleReconnect();
    });
    socket.addEventListener('error', () => setConnection('error', 'Connection interrupted'));
  }

  function connect() {
    clearTimeout(reconnectTimer);
    if (!controllerToken()) return setConnection('error', 'Invalid pairing link');
    if (pairingConfig) {
      elements.pairingOverlay.hidden = false;
      elements.pairingButton.disabled = false;
      elements.pairingButton.textContent = 'Connect controller';
      setConnection('connecting', 'Tap to connect');
      return;
    }
    if (activeTransport() || socket?.readyState === WebSocket.CONNECTING) return;
    const generation = ++connectionGeneration;
    try { peerConnection?.close(); } catch {}
    peerConnection = null; rtcChannel = null;
    if (location.protocol === 'https:' && globalThis.RTCPeerConnection) {
      connectRtc(generation).catch((error) => {
        if (generation !== connectionGeneration) return;
        try { peerConnection?.close(); } catch {}
        peerConnection = null; rtcChannel = null;
        connectWebSocket(generation, `${error.message || 'Direct link unavailable'} · local fallback`);
      });
    } else connectWebSocket(generation);
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(3000, reconnectDelay * 1.6);
  }

  function handleServerMessage(data) {
    if (typeof data !== 'string') return;
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message.type === 'ready') {
      elements.playerLabel.textContent = `P${message.player}`;
      setGameContext(message.gameTitle);
      virtualReady = Boolean(message.virtualReady);
      elements.controllerHint.textContent = message.virtualGamepad
        ? (virtualReady ? 'Windows controller ready' : 'Registering controller…')
        : 'Menu input only';
      return;
    }
    if (message.type === 'virtual-ready') {
      virtualReady = Boolean(message.ready);
      elements.controllerHint.textContent = virtualReady ? 'Windows controller ready' : 'Registering controller…';
      elements.ackMonitor.textContent = virtualReady
        ? `${message.output === 'playstation' ? 'PlayStation' : 'Xbox'} controller registered in Windows`
        : 'Windows controller registration is pending';
      return;
    }
    if (message.type === 'profile') return setGameContext(message.gameTitle);
    if (message.type === 'pong') {
      const rtt = Math.max(0, performance.now() - Number(message.sentAt));
      elements.latencyLabel.textContent = `NET ${rtt.toFixed(rtt < 10 ? 1 : 0)} ms`;
      elements.latencyLabel.style.color = rtt <= 8 ? 'var(--accent)' : (rtt <= 16.7 ? 'white' : 'var(--red)');
      sendJson({ type: 'metrics', rttMs: rtt });
      return;
    }
    if (message.type === 'input-ack') {
      const sentAt = sentPackets.get(Number(message.sequence));
      if (Number.isFinite(sentAt)) {
        const sample = Math.max(0, performance.now() - sentAt);
        inputAckEma = inputAckEma === null ? sample : inputAckEma * .72 + sample * .28;
        elements.inputLatencyLabel.textContent = `INPUT ${inputAckEma.toFixed(inputAckEma < 10 ? 1 : 0)} ms`;
        elements.inputLatencyLabel.style.color = inputAckEma <= 10 ? 'var(--accent)' : (inputAckEma <= 20 ? 'white' : 'var(--red)');
        elements.ackMonitor.textContent = `PC #${message.sequence} · ${sample.toFixed(1)} ms round trip · ${Number(message.serverProcessingMs || 0).toFixed(2)} ms processing`;
      }
      for (const key of sentPackets.keys()) if (key === Number(message.sequence) || !isNewerSequence(key, Number(message.sequence))) sentPackets.delete(key);
      return;
    }
    if (message.type === 'rumble') {
      const strength = Math.max(Number(message.largeMotor) || 0, Number(message.smallMotor) || 0);
      if (strength > 0) vibrate(Math.min(100, 10 + Math.round(strength / 3)));
    }
  }

  function isNewerSequence(next, previous) {
    const delta = (Number(next) - Number(previous) + 0x10000) & 0xffff;
    return delta > 0 && delta < 0x8000;
  }

  function updateDriveUi() {
    document.body.dataset.driveSteering = driveConfig.steeringSide;
    elements.driveSideSelect.value = driveConfig.steeringSide;
    elements.driveBoostSelect.value = String(driveConfig.boostButton);
    elements.driveHandbrakeSelect.value = String(driveConfig.handbrakeButton);
    elements.smartBoostLabel.textContent = `${DRIVE_BUTTONS.get(driveConfig.boostButton)} BOOST`;
    elements.smartHandbrakeLabel.textContent = `${DRIVE_BUTTONS.get(driveConfig.handbrakeButton)} HANDBRAKE`;
    elements.driveMemoryNote.textContent = currentGameKey
      ? `Layout, motion and output are remembered for ${currentGameTitle}.`
      : 'Start a game to save controller choices for that title.';
  }

  function resolvedOutputMode() {
    return outputMode === 'auto' ? automaticOutputMode(currentGameTitle) : outputMode;
  }

  function sendOutputPreference() {
    const resolved = resolvedOutputMode();
    document.body.dataset.outputStyle = resolved === 'playstation' ? 'playstation' : 'xbox';
    if (activeTransport()) sendJson({ type: 'output-mode', mode: resolved });
  }

  function updateSwapUi() {
    document.body.dataset.gamepadSwapped = String(gamepadSwapped);
    elements.gamepadSwapSelect.value = gamepadSwapped ? 'swapped' : 'standard';
    const swapped = currentLayout === 'drive' ? driveConfig.steeringSide === 'left' : gamepadSwapped;
    elements.swapButton.setAttribute('aria-pressed', String(swapped));
    elements.swapButton.title = currentLayout === 'drive' ? 'Swap steering and action sides' : 'Swap the complete left and right hand blocks';
  }

  const PAD_SELECTORS = {
    gamepad: {
      'shoulder-left': '[data-pad="shoulder-left"]',
      'trigger-left': '[data-pad="trigger-left"]',
      'trigger-right': '[data-pad="trigger-right"]',
      'shoulder-right': '[data-pad="shoulder-right"]',
      'game-dpad': '.control-deck .dpad',
      'game-left-stick': '.control-deck [data-stick="left"]',
      'game-system': '.control-deck .center-buttons',
      'game-right-stick': '.control-deck [data-stick="right"]',
      'game-face': '.control-deck .face-buttons'
    },
    drive: {
      'shoulder-left': '[data-pad="shoulder-left"]',
      'shoulder-right': '[data-pad="shoulder-right"]',
      'drive-face': '.drive-deck .face-buttons',
      'drive-steer': '.drive-deck .drive-steering',
      'drive-brake': '[data-pad="drive-brake"]',
      'drive-throttle': '[data-pad="drive-throttle"]'
    }
  };

  function activePads() {
    return [...pads.values()].filter((pad) => pad.modes.includes(currentLayout) && !(currentLayout === 'drive' && motionEnabled && pad.id === 'drive-steer'));
  }

  function padLayoutMode() { return currentLayout === 'drive' && motionEnabled ? 'drivegyro' : currentLayout; }

  function padDeck() { return document.querySelector(currentLayout === 'drive' ? '.drive-deck' : '.control-deck'); }
  function padArea() {
    const deck = padDeck().getBoundingClientRect();
    const shoulders = document.querySelector('.shoulder-row').getBoundingClientRect();
    return { left: deck.left, top: shoulders.top, width: deck.width, height: deck.bottom - shoulders.top };
  }
  function padKey() { return currentGameKey || 'menu'; }
  function padRect(rect, deck) {
    return { x: (rect.left - deck.left) / deck.width, y: (rect.top - deck.top) / deck.height, w: rect.width / deck.width, h: rect.height / deck.height };
  }
  function currentPadPositions() {
    const deck = padArea();
    if (!deck.width || !deck.height) return {};
    return Object.fromEntries(activePads().map((pad) => [pad.id, padRect(pad.element.getBoundingClientRect(), deck)]));
  }
  let invalidPadLayoutNotice = '';
  function applyPadPositions() {
    if (padDrag) return;
    const active = activePads();
    for (const pad of active) { pad.element.style.transform = ''; pad.handle.style.transform = ''; }
    const deck = padArea();
    if (!deck.width || !deck.height) return;
    const savedPositions = padLayouts[padKey()]?.[padLayoutMode()] || {};
    const candidates = {};
    for (const pad of active) {
      const desired = savedPositions[pad.id];
      const base = pad.element.getBoundingClientRect();
      if (!base.width || !base.height) continue;
      const original = padRect(base, deck);
      const x = desired ? calibration.clamp(desired.x + desired.w / 2 - original.w / 2, 0, Math.max(0, 1 - original.w)) : original.x;
      const y = desired ? calibration.clamp(desired.y + desired.h / 2 - original.h / 2, 0, Math.max(0, 1 - original.h)) : original.y;
      candidates[pad.id] = { x, y, w: original.w, h: original.h, original };
    }
    const entries = Object.entries(candidates);
    const context = padRect(document.querySelector('.game-context').getBoundingClientRect(), deck);
    const invalid = entries.some(([id, rect], index) => padOverlap(rect, context) || entries.slice(index + 1).some(([, other]) => padOverlap(rect, other)));
    if (invalid && Object.keys(savedPositions).length) {
      const key = `${padKey()}:${padLayoutMode()}`;
      if (invalidPadLayoutNotice !== key) {
        invalidPadLayoutNotice = key;
        showNotice('Saved pad positions do not fit this screen. Using the standard layout; reset or rearrange it in Settings.', 4500);
      }
      return;
    }
    invalidPadLayoutNotice = '';
    for (const pad of active) {
      const rect = candidates[pad.id];
      if (!rect || !savedPositions[pad.id]) continue;
      const x = (rect.x - rect.original.x) * deck.width;
      const y = (rect.y - rect.original.y) * deck.height;
      pad.element.style.transform = `translate(${x}px,${y}px)`;
    }
  }
  function schedulePadPositions() { setTimeout(applyPadPositions, 0); }
  function storePadPositions(positions) {
    const key = padKey();
    padLayouts[key] ||= {};
    padLayouts[key][padLayoutMode()] = positions;
    saveSettings();
  }
  function padOverlap(a, b) {
    return a.x < b.x + b.w - .002 && a.x + a.w > b.x + .002 && a.y < b.y + b.h - .002 && a.y + a.h > b.y + .002;
  }
  function cancelPadDrag() {
    if (!padDrag) return;
    clearTimeout(padDrag.timer);
    padDrag.pad.element.classList.remove('pad-dragging');
    for (const pad of activePads()) pad.element.classList.remove('pad-drop-target');
    padDrag = null;
  }
  function beginPadDrag(pad, event) {
    event.preventDefault(); event.stopPropagation();
    if (padDrag || buttonPointers.size || stickPointers.size) return;
    const deck = padArea();
    const positions = currentPadPositions();
    const source = positions[pad.id];
    if (!source || !deck.width || !deck.height) return;
    try { pad.handle.setPointerCapture(event.pointerId); } catch {}
    padDrag = { pad, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, deck, positions, source, baseTransform: pad.element.style.transform || '', active: false };
    padDrag.timer = setTimeout(() => {
      if (!padDrag || padDrag.pad !== pad) return;
      padDrag.active = true;
      resetAllInput();
      pad.element.classList.add('pad-dragging');
      vibrate(20);
      showNotice('Drag onto another pad to swap', 1600);
    }, 400);
  }
  function movePadDrag(event) {
    if (!padDrag || event.pointerId !== padDrag.pointerId) return;
    event.preventDefault(); event.stopPropagation();
    padDrag.x = event.clientX; padDrag.y = event.clientY;
    if (!padDrag.active) {
      if (Math.hypot(event.clientX - padDrag.startX, event.clientY - padDrag.startY) > 12) clearTimeout(padDrag.timer);
      return;
    }
    const dx = event.clientX - padDrag.startX; const dy = event.clientY - padDrag.startY;
    padDrag.pad.element.style.transform = `translate(${dx}px,${dy}px) ${padDrag.baseTransform}`;
    for (const candidate of activePads()) {
      const rect = candidate.element.getBoundingClientRect();
      candidate.element.classList.toggle('pad-drop-target', candidate !== padDrag.pad && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
    }
  }
  function endPadDrag(event) {
    if (!padDrag || event.pointerId !== padDrag.pointerId) return;
    event.preventDefault(); event.stopPropagation();
    const drag = padDrag;
    if (event.type === 'pointerup' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      drag.x = event.clientX; drag.y = event.clientY;
    }
    clearTimeout(drag.timer);
    drag.pad.element.classList.remove('pad-dragging');
    const target = activePads().find((pad) => {
      if (pad === drag.pad) return false;
      const rect = pad.element.getBoundingClientRect();
      return drag.x >= rect.left && drag.x <= rect.right && drag.y >= rect.top && drag.y <= rect.bottom;
    });
    for (const pad of activePads()) pad.element.classList.remove('pad-drop-target');
    padDrag = null;
    if (!drag.active || event.type !== 'pointerup') return applyPadPositions();
    const positions = drag.positions;
    if (target) {
      const targetSlot = positions[target.id];
      const centered = (rect, slot) => ({ ...rect,
        x: slot.x + (slot.w - rect.w) / 2,
        y: slot.y + (slot.h - rect.h) / 2 });
      const first = centered(drag.source, targetSlot);
      const second = centered(targetSlot, drag.source);
      const context = padRect(document.querySelector('.game-context').getBoundingClientRect(), drag.deck);
      const others = Object.entries(positions).filter(([id]) => id !== drag.pad.id && id !== target.id).map(([, rect]) => rect);
      const outOfBounds = (rect) => rect.x < 0 || rect.y < 0 || rect.x + rect.w > 1 || rect.y + rect.h > 1;
      if ([first, second].some((rect) => outOfBounds(rect) || padOverlap(rect, context) || others.some((other) => padOverlap(rect, other))) || padOverlap(first, second)) {
        showNotice('Those pads need more space to swap at full size. Move them to a clear area instead.', 3200);
        return applyPadPositions();
      }
      positions[drag.pad.id] = first;
      positions[target.id] = second;
    } else {
      const moved = { ...drag.source,
        x: calibration.clamp(drag.source.x + (drag.x - drag.startX) / drag.deck.width, 0, 1 - drag.source.w),
        y: calibration.clamp(drag.source.y + (drag.y - drag.startY) / drag.deck.height, 0, 1 - drag.source.h) };
      const context = padRect(document.querySelector('.game-context').getBoundingClientRect(), drag.deck);
      if (padOverlap(moved, context) || Object.entries(positions).some(([id, rect]) => id !== drag.pad.id && padOverlap(moved, rect))) {
        showNotice('Drop on a pad to swap, or use a clear space', 2300);
        return applyPadPositions();
      }
      positions[drag.pad.id] = moved;
    }
    storePadPositions(positions);
    applyPadPositions();
    vibrate(12);
  }
  function initializePads() {
    for (const [mode, selectors] of Object.entries(PAD_SELECTORS)) {
      for (const [id, selector] of Object.entries(selectors)) {
        if (pads.has(id)) { pads.get(id).modes.push(mode); continue; }
        const element = document.querySelector(selector);
        const handle = document.createElement('button');
        handle.type = 'button'; handle.className = 'pad-handle';
        handle.setAttribute('aria-label', `Hold and drag ${id.replace(/-/g, ' ')} pad`);
        handle.title = 'Hold and drag to move or swap this pad';
        element.append(handle);
        const pad = { id, modes: [mode], element, handle };
        pads.set(id, pad);
        handle.addEventListener('pointerdown', (event) => beginPadDrag(pad, event));
        handle.addEventListener('pointermove', movePadDrag);
        handle.addEventListener('pointerup', endPadDrag);
        handle.addEventListener('pointercancel', endPadDrag);
        handle.addEventListener('lostpointercapture', endPadDrag);
        handle.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
      }
    }
  }

  function persistCurrentGamePreference() {
    if (!currentGameKey) return saveSettings();
    gamePreferences[currentGameKey] = {
      layout: currentLayout,
      gamepadSwapped,
      motionMode,
      outputMode,
      steeringSide: driveConfig.steeringSide,
      boostButton: driveConfig.boostButton,
      handbrakeButton: driveConfig.handbrakeButton
    };
    saveSettings();
  }

  function setLayout(layout, persist = false) {
    const next = layout === 'drive' ? 'drive' : 'gamepad';
    const changed = currentLayout !== next;
    if (changed) cancelPadDrag();
    currentLayout = next;
    document.body.dataset.layout = next;
    document.body.dataset.profile = 'gamepad';
    elements.layoutButton.setAttribute('aria-pressed', String(next === 'drive'));
    elements.layoutButton.textContent = 'Drive';
    elements.layoutButton.classList.remove('suggested');
    const style = resolvedOutputMode() === 'playstation' ? 'PlayStation' : 'Xbox';
    elements.profileLabel.textContent = next === 'drive' ? `Drive · ${style}` : `${style} gamepad`;
    elements.controllerHint.textContent = next === 'drive' ? 'Drive controls ready' : 'Gamepad ready';
    elements.gyroTargetSelect.disabled = next === 'drive';
    elements.gyroTargetSelect.value = next === 'drive' ? 'left' : settings.gyroTarget;
    updateDriveUi();
    updateSwapUi();
    schedulePadPositions();
    if (changed) {
      resetAllInput();
      if (motionEnabled) recenterMotion(true);
    }
    if (persist) {
      clearTimeout(noticeTimer);
      elements.notice.hidden = true;
      persistCurrentGamePreference();
    }
  }

  function updateDriveConfig(changes) {
    driveConfig = {
      steeringSide: changes.steeringSide === 'left' ? 'left' : (changes.steeringSide === 'right' ? 'right' : driveConfig.steeringSide),
      boostButton: sanitizeDriveButton(changes.boostButton ?? driveConfig.boostButton, driveConfig.boostButton),
      handbrakeButton: sanitizeDriveButton(changes.handbrakeButton ?? driveConfig.handbrakeButton, driveConfig.handbrakeButton)
    };
    if (!currentGameKey) {
      settings.driveSteeringSide = driveConfig.steeringSide;
      settings.driveBoostButton = driveConfig.boostButton;
      settings.driveHandbrakeButton = driveConfig.handbrakeButton;
    }
    updateDriveUi();
    updateSwapUi();
    schedulePadPositions();
    persistCurrentGamePreference();
  }

  function setGamepadSwapped(swapped, persist = true) {
    gamepadSwapped = Boolean(swapped);
    updateSwapUi();
    schedulePadPositions();
    if (persist) persistCurrentGamePreference();
  }

  function toggleSwap() {
    if (currentLayout === 'drive') updateDriveConfig({ steeringSide: driveConfig.steeringSide === 'right' ? 'left' : 'right' });
    else setGamepadSwapped(!gamepadSwapped);
    vibrate(12);
  }

  function setGameContext(gameTitle) {
    const nextTitle = String(gameTitle || 'Blackglass').slice(0, 80);
    const changed = Boolean(currentGameTitle && currentGameTitle !== nextTitle);
    if (changed) { cancelPadDrag(); resetAllInput(); }
    currentGameTitle = nextTitle;
    currentGameKey = gameKey(nextTitle);
    elements.gameTitle.textContent = nextTitle;
    const preference = currentGameKey ? gamePreferences[currentGameKey] : null;
    gamepadSwapped = preference?.gamepadSwapped ?? settings.gamepadSwapped;
    motionMode = preference?.motionMode || (looksLikeAntigravGame(nextTitle) ? 'antigrav' : settings.motionMode);
    outputMode = preference?.outputMode || settings.outputMode;
    driveConfig = preference ? {
      steeringSide: preference.steeringSide,
      boostButton: preference.boostButton,
      handbrakeButton: preference.handbrakeButton
    } : defaultDriveConfig();
    setLayout(preference?.layout || 'gamepad', false);
    const suggestDrive = !preference && looksLikeDrivingGame(nextTitle);
    elements.layoutButton.classList.toggle('suggested', suggestDrive);
    elements.layoutButton.title = suggestDrive ? 'Driving game detected · tap to use Drive controls' : 'Switch between Gamepad and Drive controls';
    if (changed && suggestDrive) showNotice('Driving game detected. Tap Drive if you want the two-thumb driving layout.', 4200);
    if (changed && !preference && looksLikeAntigravGame(nextTitle)) showNotice('Anti-grav motion ready: steer, strafe and pitch are kept separate.', 4200);
    applySettingsToUi();
    sendOutputPreference();
  }

  function activeMotionMode() { return currentLayout === 'drive' ? 'wheel' : motionMode; }
  function activeGyroTarget() { return activeMotionMode() === 'wheel' ? 'left' : settings.gyroTarget; }

  function sendJson(value) { sendTransport(JSON.stringify(value)); }

  function buildInputPacket() {
    const buffer = new ArrayBuffer(20);
    const view = new DataView(buffer);
    view.setUint8(0, INPUT_MAGIC); view.setUint8(1, INPUT_VERSION);
    sequence = (sequence + 1) & 0xffff;
    view.setUint16(2, sequence, true);
    view.setUint32(4, Math.floor(performance.now()) >>> 0, true);
    view.setUint16(8, state.buttons & 0xffff, true);
    view.setUint8(10, state.leftTrigger); view.setUint8(11, state.rightTrigger);
    view.setInt16(12, state.leftX, true); view.setInt16(14, state.leftY, true);
    view.setInt16(16, state.rightX, true); view.setInt16(18, state.rightY, true);
    return { buffer, sequence };
  }

  function sendState() {
    clearTimeout(sendTimer);
    sendTimer = 0;
    if (!activeTransport()) return;
    if (transportBufferedAmount() >= MAX_BUFFERED_BYTES) {
      droppedThisSecond += 1;
      sendTimer = setTimeout(sendState, 1);
      return;
    }
    const now = performance.now();
    const packet = buildInputPacket();
    if (!sendTransport(packet.buffer)) return;
    sentPackets.set(packet.sequence, now);
    while (sentPackets.size > 96) sentPackets.delete(sentPackets.keys().next().value);
    packetsThisSecond += 1;
  }

  // Input edges never wait behind a fixed-rate timer. The network transport is
  // allowed to coalesce only while one 20-byte packet is already buffered.
  function queueState() { updateInputMonitor(); sendState(); }

  function startPing() {
    stopPing();
    const ping = () => sendJson({ type: 'ping', id: ++pingId, sentAt: performance.now() });
    ping(); pingTimer = setInterval(ping, 1000);
  }
  function stopPing() { clearInterval(pingTimer); pingTimer = 0; }
  function vibrate(milliseconds) { try { navigator.vibrate?.(milliseconds); } catch {} }

  function recomputeButtons() {
    let buttons = 0; let leftTrigger = 0; let rightTrigger = 0;
    for (const control of buttonPointers.values()) {
      if (control.button) buttons |= control.button;
      if (control.trigger === 'left') leftTrigger = 255;
      if (control.trigger === 'right') rightTrigger = 255;
    }
    state.buttons = buttons; state.leftTrigger = leftTrigger; state.rightTrigger = rightTrigger;
    queueState();
  }

  function pressControl(element, event) {
    event.preventDefault();
    if (buttonPointers.has(event.pointerId)) finishControlRelease(event.pointerId);
    try { element.setPointerCapture?.(event.pointerId); } catch {}
    buttonPointers.set(event.pointerId, { element, button: Number(element.dataset.button) || 0, trigger: element.dataset.trigger || '', pressedAt: performance.now() });
    element.classList.add('active');
    recomputeButtons();
    vibrate(7);
  }

  function finishControlRelease(pointerId) {
    const control = buttonPointers.get(pointerId);
    if (!control) return;
    clearTimeout(control.releaseTimer);
    buttonPointers.delete(pointerId);
    if (![...buttonPointers.values()].some((entry) => entry.element === control.element)) control.element.classList.remove('active');
    if (control.smartThrottle) control.element.classList.remove('throttle-active', 'boost-active', 'handbrake-active');
    recomputeButtons();
  }

  function releaseControl(event) {
    const control = buttonPointers.get(event.pointerId);
    if (!control || control.releaseTimer) return;
    const remaining = MIN_DIGITAL_PRESS_MS - (performance.now() - control.pressedAt);
    if (event.type === 'pointerup' && remaining > 0) {
      control.releaseTimer = setTimeout(() => finishControlRelease(event.pointerId), remaining);
      return;
    }
    finishControlRelease(event.pointerId);
  }

  function updateSmartThrottle(event) {
    const control = buttonPointers.get(event.pointerId);
    if (!control?.smartThrottle) return;
    event.preventDefault();
    const newest = newestPointerEvent(event);
    const rect = control.element.getBoundingClientRect();
    const ratio = calibration.clamp((newest.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const zone = ratio < .30 ? 'handbrake' : (ratio > .70 ? 'boost' : 'gas');
    if (control.zone === zone) return;
    control.zone = zone;
    control.button = zone === 'boost' ? driveConfig.boostButton : (zone === 'handbrake' ? driveConfig.handbrakeButton : 0);
    control.element.classList.toggle('boost-active', zone === 'boost');
    control.element.classList.toggle('handbrake-active', zone === 'handbrake');
    recomputeButtons();
    vibrate(5);
  }

  function pressSmartThrottle(event) {
    event.preventDefault();
    if (buttonPointers.has(event.pointerId)) finishControlRelease(event.pointerId);
    try { elements.smartThrottle.setPointerCapture?.(event.pointerId); } catch {}
    buttonPointers.set(event.pointerId, {
      element: elements.smartThrottle, button: 0, trigger: 'right', smartThrottle: true, zone: '', pressedAt: performance.now()
    });
    elements.smartThrottle.classList.add('throttle-active');
    updateSmartThrottle(event);
  }

  function newestPointerEvent(event) {
    const coalesced = event.getCoalescedEvents?.();
    return coalesced?.length ? coalesced[coalesced.length - 1] : event;
  }

  function stickPosition(element, originalEvent) {
    const event = newestPointerEvent(originalEvent);
    const ring = element.querySelector('.stick-ring').getBoundingClientRect();
    const knob = element.querySelector('.stick-knob').getBoundingClientRect();
    const radius = element.classList.contains('drive-steering')
      ? Math.max(1, ring.width * .42)
      : Math.max(1, (Math.min(ring.width, ring.height) - Math.max(knob.width, knob.height)) * .46);
    let x = (event.clientX - (ring.left + ring.width / 2)) / radius;
    let y = (event.clientY - (ring.top + ring.height / 2)) / radius;
    const magnitude = Math.hypot(x, y);
    if (magnitude > 1) { x /= magnitude; y /= magnitude; }
    const shaped = calibration.shapeAxis(Math.min(1, Math.hypot(x, y)), settings.deadzone, settings.responseCurve);
    const scale = shaped / Math.max(.0001, Math.hypot(x, y));
    x *= scale; y *= scale;
    return { x, y, px: x * radius, py: y * radius };
  }

  function updateStick(element, event) {
    const position = stickPosition(element, event);
    const side = element.dataset.stick;
    if (side === 'left') { state.leftX = Math.round(position.x * 32767); state.leftY = Math.round(-position.y * 32767); }
    else { state.rightX = Math.round(position.x * 32767); state.rightY = Math.round(-position.y * 32767); }
    element.querySelector('.stick-knob').style.transform = `translate3d(${position.px}px,${position.py}px,0)`;
    queueState();
  }

  function beginStick(element, event) {
    if (event.target.closest('[data-button],[data-trigger]')) return;
    if (currentLayout === 'drive' && motionEnabled && element.classList.contains('drive-steering')) return;
    event.preventDefault();
    if ([...stickPointers.values()].some((entry) => entry.element === element)) return;
    try { element.setPointerCapture?.(event.pointerId); } catch {}
    stickPointers.set(event.pointerId, { element, side: element.dataset.stick });
    if (motionEnabled && activeGyroTarget() === element.dataset.stick) recenterMotion(true);
    element.classList.add('active');
    updateStick(element, event);
    vibrate(5);
  }

  function moveStick(event) {
    const pointer = stickPointers.get(event.pointerId);
    if (!pointer) return;
    event.preventDefault();
    updateStick(pointer.element, event);
  }

  function endStick(event) {
    const pointer = stickPointers.get(event.pointerId);
    if (!pointer) return;
    stickPointers.delete(event.pointerId);
    pointer.element.classList.remove('active');
    pointer.element.querySelector('.stick-knob').style.transform = '';
    if (pointer.side === 'left') { state.leftX = 0; state.leftY = 0; }
    else { state.rightX = 0; state.rightY = 0; }
    if (motionEnabled && activeGyroTarget() === pointer.side) recenterMotion(true);
    queueState();
  }

  function resetAnalog() {
    state.leftX = 0; state.leftY = 0; state.rightX = 0; state.rightY = 0;
    smoothedGyroX = 0; smoothedGyroY = 0; smoothedGyroStrafe = 0;
    for (const stick of document.querySelectorAll('.stick')) stick.querySelector('.stick-knob').style.transform = '';
    updateGyroReadout(0, 0);
    queueState();
  }

  function resetAllInput() {
    for (const control of buttonPointers.values()) clearTimeout(control.releaseTimer);
    buttonPointers.clear(); stickPointers.clear();
    state.buttons = 0; state.leftTrigger = 0; state.rightTrigger = 0;
    for (const element of document.querySelectorAll('.active')) element.classList.remove('active');
    elements.smartThrottle.classList.remove('throttle-active', 'boost-active', 'handbrake-active');
    resetAnalog();
  }

  function resetGyroAxes() {
    smoothedGyroX = 0; smoothedGyroY = 0; smoothedGyroStrafe = 0;
    if (activeMotionMode() === 'antigrav') {
      if (![...stickPointers.values()].some((entry) => entry.side === 'left')) { state.leftX = 0; state.leftY = 0; }
      if (![...stickPointers.values()].some((entry) => entry.side === 'right')) { state.rightX = 0; state.rightY = 0; }
      updateGyroReadout(0, 0);
      queueState();
      return;
    }
    const target = activeGyroTarget();
    if (target === 'left' && ![...stickPointers.values()].some((entry) => entry.side === 'left')) {
      state.leftX = 0; state.leftY = 0;
    }
    if (target === 'right' && ![...stickPointers.values()].some((entry) => entry.side === 'right')) {
      state.rightX = 0; state.rightY = 0;
    }
    updateGyroReadout(0, 0);
    queueState();
  }

  function recenterMotion(quiet = false) {
    if (!orientationQuaternion) {
      if (!quiet) showNotice('Move the phone once, then center again.', 3200);
      return false;
    }
    motionCenterQuaternion = [...orientationQuaternion];
    lastMotionAt = performance.now();
    resetGyroAxes();
    if (!quiet) { showNotice('Gyro centered', 1200); vibrate(12); }
    return true;
  }

  function updateGyroReadout(x, y) {
    const amount = Math.min(100, Math.round(Math.hypot(x, y) * 100));
    elements.steeringValue.textContent = `${amount}%`;
    const label = activeMotionMode() === 'antigrav' ? 'ANTI-GRAV' : (activeMotionMode() === 'wheel' ? 'WHEEL' : `${activeGyroTarget() === 'left' ? 'L' : 'R'} STICK`);
    elements.steeringMode.textContent = motionEnabled ? `GYRO · ${label}` : 'GYRO OFF';
  }

  function applyMotion() {
    if (!motionEnabled || !orientationQuaternion || !motionCenterQuaternion) return;
    const target = activeGyroTarget();
    const mode = activeMotionMode();
    const leftTouched = [...stickPointers.values()].some((entry) => entry.side === 'left');
    const rightTouched = [...stickPointers.values()].some((entry) => entry.side === 'right');
    if (mode !== 'antigrav' && (leftTouched && target === 'left' || rightTouched && target === 'right')) return;
    const rotation = calibration.relativeRotationDegrees(motionCenterQuaternion, orientationQuaternion);
    const steeringDegrees = mode === 'wheel' ? calibration.relativeTwistDegrees(motionCenterQuaternion, orientationQuaternion) : rotation.z;
    let targetX = calibration.shapeAxis(calibration.clamp(steeringDegrees / (mode === 'wheel' ? 42 : 30) * settings.gyroSensitivity, -1, 1), Math.min(.035, settings.deadzone), settings.responseCurve);
    let targetY = mode === 'wheel' ? 0 : calibration.shapeAxis(calibration.clamp(-rotation.x / 24 * settings.gyroSensitivity, -1, 1), Math.min(.035, settings.deadzone), settings.responseCurve);
    let targetStrafe = mode === 'antigrav' ? calibration.shapeAxis(calibration.clamp(rotation.y / 26 * settings.gyroSensitivity, -1, 1), Math.min(.035, settings.deadzone), settings.responseCurve) : 0;
    if (settings.invertGyroX) targetX *= -1;
    if (settings.invertGyroX) targetStrafe *= -1;
    if (settings.invertGyroY) targetY *= -1;
    const now = performance.now();
    const delta = now - (lastMotionAt || now);
    smoothedGyroX = calibration.smoothAxis(smoothedGyroX, targetX, delta, settings.smoothingMs);
    smoothedGyroY = calibration.smoothAxis(smoothedGyroY, targetY, delta, settings.smoothingMs);
    smoothedGyroStrafe = calibration.smoothAxis(smoothedGyroStrafe, targetStrafe, delta, settings.smoothingMs);
    lastMotionAt = now;
    if (mode === 'antigrav') {
      if (!leftTouched) { state.leftX = Math.round(smoothedGyroX * 32767); state.leftY = 0; }
      if (!rightTouched) { state.rightX = Math.round(smoothedGyroStrafe * 32767); state.rightY = Math.round(smoothedGyroY * 32767); }
    } else if (target === 'left') {
      state.leftX = Math.round(smoothedGyroX * 32767); state.leftY = Math.round(smoothedGyroY * 32767);
    } else {
      state.rightX = Math.round(smoothedGyroX * 32767); state.rightY = Math.round(smoothedGyroY * 32767);
    }
    updateGyroReadout(smoothedGyroX, mode === 'antigrav' ? Math.max(Math.abs(smoothedGyroStrafe), Math.abs(smoothedGyroY)) : smoothedGyroY);
    queueState();
  }

  function waitForOrientation(previousSamples, timeoutMs = 1800) {
    return new Promise((resolve) => {
      const deadline = performance.now() + timeoutMs;
      const check = () => {
        if (orientationSamples > previousSamples && orientationQuaternion) return resolve(true);
        if (performance.now() >= deadline) return resolve(false);
        setTimeout(check, 30);
      };
      check();
    });
  }

  async function enableMotion() {
    if (motionEnabled) {
      setMotionEnabled(false);
      resetGyroAxes();
      return false;
    }
    try {
      if (!globalThis.DeviceOrientationEvent) throw new Error('This browser does not expose motion sensors.');
      if (typeof globalThis.DeviceOrientationEvent.requestPermission === 'function') {
        if (motionPermission !== 'granted') motionPermission = await globalThis.DeviceOrientationEvent.requestPermission();
        if (motionPermission !== 'granted') throw new Error('Motion permission was not granted.');
      }
      const prior = orientationSamples;
      showNotice('Reading the phone sensor…', 1800);
      if (!await waitForOrientation(prior)) {
        throw new Error(globalThis.isSecureContext ? 'No orientation samples arrived.' : 'This browser blocks gyro on local HTTP. Open the secure QR page.');
      }
      setMotionEnabled(true);
      recenterMotion();
      return true;
    } catch (error) {
      setMotionEnabled(false);
      showNotice(`${error.message || 'Motion is unavailable.'} Both touch sticks remain active.`, 5200);
      return false;
    }
  }

  function setMotionEnabled(enabled) {
    const next = Boolean(enabled);
    if (motionEnabled !== next && currentLayout === 'drive') {
      cancelPadDrag();
      resetAllInput();
    }
    motionEnabled = next;
    document.body.dataset.motion = motionEnabled ? 'on' : 'off';
    schedulePadPositions();
    elements.motionButton.classList.toggle('enabled', motionEnabled);
    elements.motionButton.setAttribute('aria-pressed', String(motionEnabled));
    elements.motionButton.textContent = motionEnabled ? 'Gyro on' : 'Gyro off';
    elements.recenterButton.disabled = !motionEnabled;
    updateGyroReadout(smoothedGyroX, smoothedGyroY);
  }

  function updateInputMonitor() {
    const axis = (value) => (value / 32767).toFixed(2);
    elements.inputMonitor.textContent = `Input · B 0x${state.buttons.toString(16).padStart(4, '0')} · LT ${state.leftTrigger} · RT ${state.rightTrigger} · LS ${axis(state.leftX)},${axis(state.leftY)} · RS ${axis(state.rightX)},${axis(state.rightY)}`;
  }

  function applySettingsToUi() {
    settings = calibration.sanitizeSettings(settings);
    elements.outputModeSelect.value = outputMode;
    elements.motionModeSelect.value = motionMode;
    elements.gamepadSwapSelect.value = gamepadSwapped ? 'swapped' : 'standard';
    elements.gyroTargetSelect.value = currentLayout === 'drive' ? 'left' : settings.gyroTarget;
    elements.gyroTargetSelect.disabled = currentLayout === 'drive';
    elements.gyroSensitivitySlider.value = String(Math.round(settings.gyroSensitivity * 100));
    elements.gyroSensitivityOutput.value = `${Math.round(settings.gyroSensitivity * 100)}%`;
    elements.deadzoneSlider.value = String(settings.deadzone * 100);
    elements.deadzoneOutput.value = `${(settings.deadzone * 100).toFixed(1)}%`;
    elements.curveSlider.value = String(Math.round(settings.responseCurve * 100));
    elements.curveOutput.value = settings.responseCurve.toFixed(2);
    elements.smoothingSlider.value = String(Math.round(settings.smoothingMs));
    elements.smoothingOutput.value = `${Math.round(settings.smoothingMs)} ms`;
    elements.invertGyroX.checked = settings.invertGyroX;
    elements.invertGyroY.checked = settings.invertGyroY;
    updateDriveUi();
    updateSwapUi();
    sendOutputPreference();
    elements.motionSecurityNote.textContent = globalThis.isSecureContext
      ? (activeMotionMode() === 'wheel'
          ? 'Wheel motion sends only left-stick steering, so it cannot rotate the in-game camera.'
          : (activeMotionMode() === 'antigrav'
              ? 'Anti-grav separates steering (left stick) from strafe and pitch (right stick); D-pad roll stays manual.'
              : 'Gamepad motion applies to the selected analogue stick. Touching that stick temporarily takes priority.'))
      : 'Touch input is direct. Gyro requires the secure page opened by the Blackglass QR.';
    saveSettings();
    if (motionEnabled) recenterMotion(true);
    updateInputMonitor();
  }

  async function enterFullscreen() {
    try {
      await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
      await screen.orientation?.lock?.('landscape');
    } catch { showNotice('Use the browser fullscreen option and lock the phone to landscape.', 4200); }
  }

  for (const element of document.querySelectorAll('[data-button],[data-trigger]')) {
    element.addEventListener('pointerdown', (event) => pressControl(element, event));
    element.addEventListener('pointerup', releaseControl);
    element.addEventListener('pointercancel', releaseControl);
    element.addEventListener('lostpointercapture', releaseControl);
  }
  for (const element of document.querySelectorAll('[data-stick]')) {
    element.addEventListener('pointerdown', (event) => beginStick(element, event));
    element.addEventListener('pointermove', moveStick);
    element.addEventListener('pointerrawupdate', moveStick);
    element.addEventListener('pointerup', endStick);
    element.addEventListener('pointercancel', endStick);
    element.addEventListener('lostpointercapture', endStick);
  }

  elements.smartThrottle.addEventListener('pointerdown', pressSmartThrottle);
  elements.smartThrottle.addEventListener('pointermove', updateSmartThrottle);
  elements.smartThrottle.addEventListener('pointerrawupdate', updateSmartThrottle);
  elements.smartThrottle.addEventListener('pointerup', releaseControl);
  elements.smartThrottle.addEventListener('pointercancel', releaseControl);
  elements.smartThrottle.addEventListener('lostpointercapture', releaseControl);

  elements.layoutButton.addEventListener('click', () => setLayout(currentLayout === 'drive' ? 'gamepad' : 'drive', true));
  elements.swapButton.addEventListener('click', toggleSwap);
  elements.motionButton.addEventListener('click', enableMotion);
  elements.recenterButton.addEventListener('click', () => recenterMotion());
  elements.tuneButton.addEventListener('click', () => { elements.tuningPanel.hidden = false; });
  elements.closeTuning.addEventListener('click', () => { elements.tuningPanel.hidden = true; });
  elements.fullscreenButton.addEventListener('click', enterFullscreen);
  elements.pairingButton.addEventListener('click', connectHosted);
  elements.resetPads.addEventListener('click', () => {
    if (padLayouts[padKey()]) delete padLayouts[padKey()][padLayoutMode()];
    saveSettings();
    applyPadPositions();
    showNotice('Pad positions reset', 1400);
  });

  elements.driveSideSelect.addEventListener('change', () => updateDriveConfig({ steeringSide: elements.driveSideSelect.value }));
  elements.driveBoostSelect.addEventListener('change', () => updateDriveConfig({ boostButton: Number(elements.driveBoostSelect.value) }));
  elements.driveHandbrakeSelect.addEventListener('change', () => updateDriveConfig({ handbrakeButton: Number(elements.driveHandbrakeSelect.value) }));
  elements.outputModeSelect.addEventListener('change', () => {
    outputMode = elements.outputModeSelect.value;
    if (!currentGameKey) settings.outputMode = outputMode;
    sendOutputPreference();
    setLayout(currentLayout, false);
    persistCurrentGamePreference();
  });
  elements.motionModeSelect.addEventListener('change', () => {
    resetGyroAxes();
    motionMode = elements.motionModeSelect.value;
    if (!currentGameKey) settings.motionMode = motionMode;
    persistCurrentGamePreference();
    applySettingsToUi();
  });
  elements.gamepadSwapSelect.addEventListener('change', () => {
    setGamepadSwapped(elements.gamepadSwapSelect.value === 'swapped');
    if (!currentGameKey) settings.gamepadSwapped = gamepadSwapped;
  });

  const settingListeners = [
    [elements.gyroTargetSelect, 'change', () => { resetGyroAxes(); settings.gyroTarget = elements.gyroTargetSelect.value; }],
    [elements.gyroSensitivitySlider, 'input', () => { settings.gyroSensitivity = Number(elements.gyroSensitivitySlider.value) / 100; }],
    [elements.deadzoneSlider, 'input', () => { settings.deadzone = Number(elements.deadzoneSlider.value) / 100; }],
    [elements.curveSlider, 'input', () => { settings.responseCurve = Number(elements.curveSlider.value) / 100; }],
    [elements.smoothingSlider, 'input', () => { settings.smoothingMs = Number(elements.smoothingSlider.value); }],
    [elements.invertGyroX, 'change', () => { settings.invertGyroX = elements.invertGyroX.checked; }],
    [elements.invertGyroY, 'change', () => { settings.invertGyroY = elements.invertGyroY.checked; }]
  ];
  for (const [element, eventName, update] of settingListeners) {
    element.addEventListener(eventName, () => { update(); applySettingsToUi(); });
  }

  window.addEventListener('deviceorientation', (event) => {
    if (![event.alpha, event.beta, event.gamma].every(Number.isFinite)) return;
    orientationQuaternion = calibration.orientationQuaternion(event.alpha, event.beta, event.gamma);
    orientationSamples += 1;
    if (!motionCenterQuaternion) motionCenterQuaternion = [...orientationQuaternion];
    applyMotion();
  }, { passive: true });
  window.addEventListener('online', connect);
  function updateViewport() {
    cancelPadDrag();
    const viewport = globalThis.visualViewport;
    const width = viewport?.width || innerWidth;
    const height = viewport?.height || innerHeight;
    const ratio = width / Math.max(1, height);
    document.body.dataset.aspect = ratio < 1.55 ? 'square' : (ratio > 2.15 ? 'wide' : 'standard');
    document.documentElement.style.setProperty('--visual-top-inset', `${Math.max(0, Math.round(viewport?.offsetTop || 0))}px`);
    schedulePadPositions();
  }
  updateViewport();
  window.addEventListener('resize', updateViewport, { passive: true });
  globalThis.visualViewport?.addEventListener('resize', updateViewport, { passive: true });
  globalThis.visualViewport?.addEventListener('scroll', updateViewport, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    cancelPadDrag();
    schedulePadPositions();
    resetAllInput();
    sendState();
  });
  document.addEventListener('contextmenu', (event) => event.preventDefault());

  setInterval(sendState, KEEPALIVE_MS);
  rateTimer = setInterval(() => {
    elements.packetLabel.textContent = droppedThisSecond ? `${packetsThisSecond} Hz · ${droppedThisSecond} coalesced` : `${packetsThisSecond} Hz`;
    packetsThisSecond = 0; droppedThisSecond = 0;
  }, 1000);
  window.addEventListener('pagehide', () => { clearInterval(rateTimer); stopPing(); });
  initializePads();
  applySettingsToUi();
  setGameContext('Blackglass');
  connect();
}());
