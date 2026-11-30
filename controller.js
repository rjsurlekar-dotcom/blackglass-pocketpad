(function pocketPad() {
  'use strict';

  const calibration = globalThis.PocketPadCalibration;
  const INPUT_MAGIC = 0x42;
  const INPUT_VERSION = 1;
  const SEND_INTERVAL_MS = 4;
  const KEEPALIVE_MS = 50;
  const MAX_BUFFERED_BYTES = 40;
  const STORAGE_KEY = 'blackglass-pocketpad-precision-v2';
  const elements = Object.fromEntries([
    'connection-label', 'player-label', 'latency-label', 'input-latency-label', 'packet-label', 'profile-select', 'profile-label', 'game-title',
    'motion-button', 'recenter-button', 'tune-button', 'fullscreen-button', 'motion-clutch', 'motion-wheel', 'steering-value', 'steering-mode',
    'driving-motion-toggle', 'controller-hint', 'notice', 'tuning-panel', 'close-tuning', 'handedness-select', 'pedal-select', 'size-slider',
    'size-output', 'deadzone-slider', 'deadzone-output', 'curve-slider', 'curve-output', 'smoothing-slider', 'smoothing-output',
    'invert-steering', 'handbrake-select', 'driving-handbrake', 'calibrate-button', 'calibration-title', 'calibration-copy',
    'calibration-meter-fill', 'calibration-angle', 'input-monitor', 'ack-monitor', 'motion-security-note', 'calibration-overlay',
    'calibration-stage', 'calibration-instruction', 'calibration-countdown', 'cancel-calibration', 'pairing-overlay', 'pairing-button',
    'pairing-copy', 'pairing-detail'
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
  let lastSentAt = 0;
  let sendTimer = 0;
  let packetsThisSecond = 0;
  let droppedThisSecond = 0;
  let pingId = 0;
  let pingTimer;
  let rateTimer;
  let suggestedProfile = 'gamepad';
  let currentGameKey = 'blackglass';
  let motionEnabled = false;
  let motionClutchHeld = false;
  let orientationQuaternion = null;
  let motionCenterQuaternion = null;
  let orientationSamples = 0;
  let motionFrame = 0;
  let lastMotionAt = 0;
  let smoothedSteering = 0;
  let lastSteeringAngle = 0;
  let noticeTimer;
  let inputAckEma = null;
  let calibrationRun = null;
  let motionPermission = 'unknown';
  let saved = loadSaved();
  let settings = calibration.sanitizeSettings(saved.settings);
  const pairingConfig = readHostedPairingConfig();

  function loadSaved() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch { return {}; }
  }

  function saveSettings() {
    saved.settings = calibration.sanitizeSettings(settings);
    saved.gameLayouts = saved.gameLayouts && typeof saved.gameLayouts === 'object' ? saved.gameLayouts : {};
    saved.gameTuning = saved.gameTuning && typeof saved.gameTuning === 'object' ? saved.gameTuning : {};
    saved.gameTuning[currentGameKey] = {
      deadzone: settings.deadzone,
      responseCurve: settings.responseCurve,
      smoothingMs: settings.smoothingMs,
      invertSteering: settings.invertSteering,
      pedalArrangement: settings.pedalArrangement,
      controlScale: settings.controlScale,
      handbrakeButton: settings.handbrakeButton
    };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch {}
  }

  function normalizedGameKey(title) {
    return String(title || 'blackglass').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'blackglass';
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
    const match = location.pathname.match(/^\/c\/([^/]+)\//);
    return match ? match[1] : '';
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
    sendState(true);
    startPing();
    vibrate(20);
    elements.pairingOverlay.hidden = true;
    elements.pairingButton.disabled = false;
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
    const identity = { clientId: clientId(), name: deviceName() };
    const offerResponse = await fetch(`/rtc/${controllerToken()}/offer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(identity), cache: 'no-store'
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
        connectWebSocket(generation, 'Secure direct link unavailable · relay fallback');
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
      connectWebSocket(generation, 'Direct link timed out · relay fallback');
    }, 7000);
  }

  function requestMotionPermissionFromGesture() {
    if (!globalThis.DeviceOrientationEvent) return Promise.resolve('unavailable');
    if (typeof globalThis.DeviceOrientationEvent.requestPermission !== 'function') return Promise.resolve('granted');
    try { return Promise.resolve(globalThis.DeviceOrientationEvent.requestPermission()); }
    catch { return Promise.resolve('denied'); }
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
    const permissionPromise = requestMotionPermissionFromGesture();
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
        motionPermission = await permissionPromise;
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
          type: 'blackglass-rtc-answer',
          sessionId: event.data.sessionId,
          answer: { type: connection.localDescription.type, sdp: connection.localDescription.sdp }
        }, expectedOrigin);
      } catch (error) {
        hostedFailure(error.message || 'Secure pairing failed.');
      }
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
      transportOpened(location.protocol === 'https:' ? 'Connected · relay' : 'Connected · local');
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
        connectWebSocket(generation, `${error.message || 'Direct link unavailable'} · relay`);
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
      setSuggestedProfile(message.profile, message.gameTitle);
      elements.controllerHint.textContent = message.virtualGamepad ? 'Windows gamepad slot ready.' : 'Menu input only · game output unavailable.';
      return;
    }
    if (message.type === 'profile') return setSuggestedProfile(message.profile, message.gameTitle);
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
        inputAckEma = inputAckEma === null ? sample : inputAckEma * 0.72 + sample * 0.28;
        elements.inputLatencyLabel.textContent = `INPUT ${inputAckEma.toFixed(inputAckEma < 10 ? 1 : 0)} ms`;
        elements.inputLatencyLabel.style.color = inputAckEma <= 10 ? 'var(--accent)' : (inputAckEma <= 20 ? 'white' : 'var(--red)');
        elements.ackMonitor.textContent = `PC acknowledged #${message.sequence} · ${sample.toFixed(1)} ms round trip · ${Number(message.serverProcessingMs || 0).toFixed(2)} ms PC path`;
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

  function setSuggestedProfile(profile, gameTitle) {
    suggestedProfile = ['menu', 'gamepad', 'racing', 'shooter'].includes(profile) ? profile : 'gamepad';
    elements.gameTitle.textContent = gameTitle || 'Blackglass';
    const nextGameKey = normalizedGameKey(gameTitle);
    if (nextGameKey !== currentGameKey) {
      currentGameKey = nextGameKey;
      const storedLayout = saved.gameLayouts?.[currentGameKey];
      elements.profileSelect.value = ['auto', 'menu', 'gamepad', 'racing', 'shooter'].includes(storedLayout) ? storedLayout : 'auto';
      const storedTuning = saved.gameTuning?.[currentGameKey];
      if (storedTuning && typeof storedTuning === 'object') settings = calibration.sanitizeSettings({ ...settings, ...storedTuning });
      applySettingsToUi();
    }
    applyProfile();
  }

  function applyProfile() {
    const selected = elements.profileSelect.value;
    const profile = selected === 'auto' ? suggestedProfile : selected;
    document.body.dataset.profile = profile;
    elements.profileLabel.textContent = ({ menu: 'Blackglass navigation', gamepad: 'Traditional gamepad', racing: 'Precision driving', shooter: 'Gyro-assisted aim' })[profile];
    elements.motionClutch.hidden = profile !== 'shooter';
    resetAnalog();
    updateMotionUi();
  }

  function sendJson(value) {
    sendTransport(JSON.stringify(value));
  }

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

  function sendState(force = false) {
    clearTimeout(sendTimer);
    sendTimer = 0;
    if (!activeTransport()) return;
    const now = performance.now();
    const wait = SEND_INTERVAL_MS - (now - lastSentAt);
    if (!force && wait > 0) {
      sendTimer = setTimeout(() => sendState(true), wait);
      return;
    }
    // Ordered WebSockets must not accumulate old steering positions. Wait for
    // the current tiny report to clear, then send only the newest state.
    if (transportBufferedAmount() > MAX_BUFFERED_BYTES) {
      droppedThisSecond += 1;
      sendTimer = setTimeout(() => sendState(false), 2);
      return;
    }
    const packet = buildInputPacket();
    if (!sendTransport(packet.buffer)) return;
    sentPackets.set(packet.sequence, now);
    while (sentPackets.size > 96) sentPackets.delete(sentPackets.keys().next().value);
    lastSentAt = now;
    packetsThisSecond += 1;
  }

  function queueState() { updateInputMonitor(); sendState(false); }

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
    try { element.setPointerCapture?.(event.pointerId); } catch {}
    buttonPointers.set(event.pointerId, { element, button: Number(element.dataset.button) || 0, trigger: element.dataset.trigger || '' });
    element.classList.add('active');
    recomputeButtons(); vibrate(7);
  }

  function releaseControl(event) {
    const control = buttonPointers.get(event.pointerId);
    if (!control) return;
    buttonPointers.delete(event.pointerId);
    if (![...buttonPointers.values()].some((entry) => entry.element === control.element)) control.element.classList.remove('active');
    recomputeButtons();
  }

  function stickPosition(element, event) {
    const rect = element.getBoundingClientRect();
    const radius = Math.max(1, Math.min(rect.width, rect.height) * .41);
    let x = (event.clientX - (rect.left + rect.width / 2)) / radius;
    let y = (event.clientY - (rect.top + rect.height / 2)) / radius;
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
    element.querySelector('.stick-knob').style.transform = `translate(${position.px}px,${position.py}px)`;
    queueState();
  }

  function beginStick(element, event) {
    event.preventDefault();
    if ([...stickPointers.values()].some((entry) => entry.element === element)) return;
    try { element.setPointerCapture?.(event.pointerId); } catch {}
    stickPointers.set(event.pointerId, { element, side: element.dataset.stick });
    element.classList.add('active'); updateStick(element, event); vibrate(5);
  }
  function moveStick(event) { const pointer = stickPointers.get(event.pointerId); if (pointer) updateStick(pointer.element, event); }
  function endStick(event) {
    const pointer = stickPointers.get(event.pointerId);
    if (!pointer) return;
    stickPointers.delete(event.pointerId); pointer.element.classList.remove('active');
    pointer.element.querySelector('.stick-knob').style.transform = '';
    if (pointer.side === 'left') { state.leftX = 0; state.leftY = 0; } else { state.rightX = 0; state.rightY = 0; }
    queueState();
  }

  function resetAnalog() {
    state.leftX = 0; state.leftY = 0; state.rightX = 0; state.rightY = 0;
    smoothedSteering = 0;
    for (const stick of document.querySelectorAll('.stick')) stick.querySelector('.stick-knob').style.transform = '';
    queueState();
  }

  function recenterMotion() {
    if (!orientationQuaternion) return showNotice('Move the phone once, then center again.', 3200);
    motionCenterQuaternion = [...orientationQuaternion];
    smoothedSteering = 0; lastSteeringAngle = 0; lastMotionAt = performance.now();
    updateSteeringVisual(0, 0);
    showNotice('Steering center saved', 1200); vibrate(12);
  }

  function scheduleMotion() {
    if (motionFrame) return;
    motionFrame = requestAnimationFrame(() => { motionFrame = 0; applyMotion(); });
  }

  function applyMotion() {
    if (!orientationQuaternion || !motionCenterQuaternion) return;
    const angle = calibration.relativeTwistDegrees(motionCenterQuaternion, orientationQuaternion);
    lastSteeringAngle = angle;
    updateCalibrationMeter(angle);
    if (calibrationRun) return;
    if (!motionEnabled) return;
    const profile = document.body.dataset.profile;
    if (profile === 'racing' && ![...stickPointers.values()].some((entry) => entry.side === 'left')) {
      const now = performance.now();
      const target = calibration.normalizeSteering(angle, settings);
      smoothedSteering = calibration.smoothAxis(smoothedSteering, target, now - (lastMotionAt || now), settings.smoothingMs);
      lastMotionAt = now;
      state.leftX = Math.round(smoothedSteering * 32767);
      updateSteeringVisual(smoothedSteering, angle);
      queueState();
    } else if (profile === 'shooter' && motionClutchHeld) {
      const relative = calibration.relativeQuaternion(motionCenterQuaternion, orientationQuaternion);
      const yaw = calibration.clamp(2 * Math.atan2(relative[2], relative[0]) * 180 / Math.PI / 13, -1, 1);
      const pitch = calibration.clamp(2 * Math.atan2(relative[1], relative[0]) * 180 / Math.PI / 11, -1, 1);
      state.rightX = Math.round(yaw * 32767); state.rightY = Math.round(-pitch * 32767); queueState();
    }
  }

  function updateSteeringVisual(value, angle) {
    elements.motionWheel.style.transform = `rotate(${calibration.clamp(value, -1, 1) * 92}deg)`;
    elements.steeringValue.textContent = `${Math.round(value * 100)}%`;
    elements.steeringMode.textContent = motionEnabled ? `${angle.toFixed(1)}° calibrated gyro` : 'Touch steering';
  }

  function waitForOrientation(previousSamples, timeoutMs = 1800) {
    return new Promise((resolve) => {
      const deadline = performance.now() + timeoutMs;
      const check = () => {
        if (orientationSamples > previousSamples && orientationQuaternion) return resolve(true);
        if (performance.now() >= deadline) return resolve(false);
        setTimeout(check, 40);
      };
      check();
    });
  }

  async function enableMotion() {
    if (motionEnabled) { setMotionEnabled(false); resetAnalog(); return false; }
    try {
      if (!globalThis.DeviceOrientationEvent) throw new Error('This browser does not expose motion sensors.');
      if (typeof globalThis.DeviceOrientationEvent.requestPermission === 'function') {
        if (motionPermission !== 'granted') motionPermission = await globalThis.DeviceOrientationEvent.requestPermission();
        if (motionPermission !== 'granted') throw new Error('Motion permission was not granted.');
      }
      const prior = orientationSamples;
      showNotice('Reading the phone sensor…', 1800);
      if (!await waitForOrientation(prior)) {
        throw new Error(globalThis.isSecureContext ? 'No orientation samples arrived.' : 'This browser blocks gyro on local HTTP. Secure motion mode is required.');
      }
      setMotionEnabled(true); recenterMotion(); return true;
    } catch (error) {
      setMotionEnabled(false);
      showNotice(`${error.message || 'Motion is unavailable.'} Touch steering remains active.`, 5200);
      return false;
    }
  }

  function setMotionEnabled(enabled) {
    motionEnabled = Boolean(enabled);
    for (const button of [elements.motionButton, elements.drivingMotionToggle]) {
      button.classList.toggle('enabled', motionEnabled);
      button.setAttribute('aria-pressed', String(motionEnabled));
    }
    elements.motionButton.textContent = motionEnabled ? 'Gyro on' : 'Gyro off';
    elements.drivingMotionToggle.querySelector('b').textContent = motionEnabled ? 'GYRO ON' : 'GYRO OFF';
    elements.drivingMotionToggle.querySelector('small').textContent = motionEnabled ? 'Tap to disable steering' : 'Tap to enable steering';
    updateMotionUi();
  }

  function updateMotionUi() {
    const racing = document.body.dataset.profile === 'racing';
    elements.recenterButton.disabled = !motionEnabled;
    elements.steeringMode.textContent = racing && motionEnabled ? `${lastSteeringAngle.toFixed(1)}° calibrated gyro` : 'Touch steering';
  }

  function updateInputMonitor() {
    const axis = (value) => (value / 32767).toFixed(2);
    elements.inputMonitor.textContent = `Input · B 0x${state.buttons.toString(16).padStart(4, '0')} · LT ${state.leftTrigger} · RT ${state.rightTrigger} · LS ${axis(state.leftX)},${axis(state.leftY)} · RS ${axis(state.rightX)},${axis(state.rightY)}`;
  }

  function applySettingsToUi() {
    settings = calibration.sanitizeSettings(settings);
    document.body.dataset.handedness = settings.handedness;
    document.body.dataset.pedals = settings.pedalArrangement;
    document.documentElement.style.setProperty('--control-scale', String(settings.controlScale));
    elements.handednessSelect.value = settings.handedness;
    elements.pedalSelect.value = settings.pedalArrangement;
    elements.sizeSlider.value = String(Math.round(settings.controlScale * 100));
    elements.sizeOutput.value = `${Math.round(settings.controlScale * 100)}%`;
    elements.deadzoneSlider.value = String(settings.deadzone * 100);
    elements.deadzoneOutput.value = `${(settings.deadzone * 100).toFixed(1)}%`;
    elements.curveSlider.value = String(Math.round(settings.responseCurve * 100));
    elements.curveOutput.value = settings.responseCurve.toFixed(2);
    elements.smoothingSlider.value = String(Math.round(settings.smoothingMs));
    elements.smoothingOutput.value = `${Math.round(settings.smoothingMs)} ms`;
    elements.invertSteering.checked = settings.invertSteering;
    elements.handbrakeSelect.value = String(settings.handbrakeButton);
    elements.drivingHandbrake.dataset.button = String(settings.handbrakeButton);
    elements.drivingHandbrake.querySelector('small').textContent = ({ 256: 'LB', 512: 'RB', 4096: 'A', 8192: 'B', 16384: 'X', 32768: 'Y' })[settings.handbrakeButton] || 'RB';
    elements.calibrationCopy.textContent = `Learned range: left ${settings.leftAngle.toFixed(1)}° · right ${settings.rightAngle.toFixed(1)}°.`;
    elements.motionSecurityNote.textContent = globalThis.isSecureContext
      ? 'Secure sensor context detected. Motion still requires your explicit permission.'
      : 'Local touch control is direct. This HTTP origin can use gyro only on browsers that expose motion here; otherwise PocketPad reports the block instead of inventing steering data.';
    saveSettings(); updateInputMonitor();
  }

  function updateCalibrationMeter(angle) {
    const percent = calibration.clamp(angle / 90, -1, 1) * 50;
    elements.calibrationMeterFill.style.left = percent < 0 ? `${50 + percent}%` : '50%';
    elements.calibrationMeterFill.style.width = `${Math.abs(percent)}%`;
    elements.calibrationAngle.textContent = `${angle.toFixed(1)}°`;
    if (calibrationRun && calibrationRun.stage > 0) calibrationRun.samples.push(angle);
  }

  function percentileExtreme(samples) {
    const values = samples.filter(Number.isFinite).sort((a, b) => Math.abs(a) - Math.abs(b));
    return values.length ? values[Math.max(0, Math.floor(values.length * .9) - 1)] : 0;
  }

  async function startCalibration() {
    if (!motionEnabled && !await enableMotion()) return;
    if (!orientationQuaternion) return showNotice('The sensor has not produced a valid orientation.', 3600);
    calibrationRun = { cancelled: false, stage: 0, samples: [], left: 0, right: 0 };
    state.leftX = 0; state.leftY = 0; queueState();
    elements.calibrationOverlay.hidden = false;
    const stages = [
      ['Hold the phone naturally', 'Keep it still while PocketPad records the center.'],
      ['Turn fully left', 'Use the maximum comfortable steering angle and hold it.'],
      ['Turn fully right', 'Use the maximum comfortable steering angle and hold it.']
    ];
    for (let stage = 0; stage < stages.length; stage += 1) {
      if (calibrationRun.cancelled) break;
      calibrationRun.stage = stage;
      calibrationRun.samples = [];
      elements.calibrationStage.textContent = stages[stage][0];
      elements.calibrationInstruction.textContent = stages[stage][1];
      for (let count = 3; count > 0; count -= 1) {
        elements.calibrationCountdown.textContent = String(count); vibrate(8);
        await new Promise((resolve) => setTimeout(resolve, 720));
        if (calibrationRun.cancelled) break;
      }
      if (calibrationRun.cancelled) break;
      if (stage === 0) { motionCenterQuaternion = [...orientationQuaternion]; lastMotionAt = performance.now(); }
      if (stage === 1) calibrationRun.left = percentileExtreme(calibrationRun.samples);
      if (stage === 2) calibrationRun.right = percentileExtreme(calibrationRun.samples);
      vibrate(28);
      await new Promise((resolve) => setTimeout(resolve, 260));
    }
    const result = calibrationRun;
    calibrationRun = null;
    elements.calibrationOverlay.hidden = true;
    if (result.cancelled) return showNotice('Calibration cancelled', 1800);
    if (Math.abs(result.left) < 8 || Math.abs(result.right) < 8 || Math.sign(result.left) === Math.sign(result.right)) {
      return showNotice('Calibration range was unclear. Keep the center still and turn farther in opposite directions.', 5200);
    }
    settings.leftAngle = result.left; settings.rightAngle = result.right;
    applySettingsToUi(); recenterMotion();
    elements.calibrationTitle.textContent = 'Calibration saved';
    showNotice('Precise steering range saved', 2600);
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

  elements.motionClutch.addEventListener('pointerdown', (event) => {
    event.preventDefault(); try { elements.motionClutch.setPointerCapture?.(event.pointerId); } catch {}
    motionClutchHeld = true; elements.motionClutch.classList.add('active'); recenterMotion();
  });
  const releaseClutch = () => {
    motionClutchHeld = false; elements.motionClutch.classList.remove('active');
    state.rightX = 0; state.rightY = 0; queueState();
  };
  elements.motionClutch.addEventListener('pointerup', releaseClutch);
  elements.motionClutch.addEventListener('pointercancel', releaseClutch);
  elements.motionClutch.addEventListener('lostpointercapture', releaseClutch);
  elements.profileSelect.addEventListener('change', () => {
    saved.gameLayouts = saved.gameLayouts || {}; saved.gameLayouts[currentGameKey] = elements.profileSelect.value; saveSettings(); applyProfile();
  });
  for (const button of [elements.motionButton, elements.drivingMotionToggle]) button.addEventListener('click', enableMotion);
  elements.recenterButton.addEventListener('click', recenterMotion);
  elements.tuneButton.addEventListener('click', () => { elements.tuningPanel.hidden = false; updateCalibrationMeter(lastSteeringAngle); });
  elements.closeTuning.addEventListener('click', () => { elements.tuningPanel.hidden = true; });
  elements.fullscreenButton.addEventListener('click', enterFullscreen);
  elements.calibrateButton.addEventListener('click', startCalibration);
  elements.cancelCalibration.addEventListener('click', () => { if (calibrationRun) calibrationRun.cancelled = true; });
  elements.pairingButton.addEventListener('click', connectHosted);

  const settingListeners = [
    [elements.handednessSelect, 'change', () => { settings.handedness = elements.handednessSelect.value; }],
    [elements.pedalSelect, 'change', () => { settings.pedalArrangement = elements.pedalSelect.value; }],
    [elements.sizeSlider, 'input', () => { settings.controlScale = Number(elements.sizeSlider.value) / 100; }],
    [elements.deadzoneSlider, 'input', () => { settings.deadzone = Number(elements.deadzoneSlider.value) / 100; }],
    [elements.curveSlider, 'input', () => { settings.responseCurve = Number(elements.curveSlider.value) / 100; }],
    [elements.smoothingSlider, 'input', () => { settings.smoothingMs = Number(elements.smoothingSlider.value); }],
    [elements.invertSteering, 'change', () => { settings.invertSteering = elements.invertSteering.checked; }],
    [elements.handbrakeSelect, 'change', () => { settings.handbrakeButton = Number(elements.handbrakeSelect.value); }]
  ];
  for (const [element, eventName, update] of settingListeners) element.addEventListener(eventName, () => { update(); applySettingsToUi(); });

  window.addEventListener('deviceorientation', (event) => {
    if (![event.alpha, event.beta, event.gamma].every(Number.isFinite)) return;
    orientationQuaternion = calibration.orientationQuaternion(event.alpha, event.beta, event.gamma);
    orientationSamples += 1;
    if (!motionCenterQuaternion) motionCenterQuaternion = [...orientationQuaternion];
    scheduleMotion();
  }, { passive: true });
  window.addEventListener('online', connect);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    buttonPointers.clear(); stickPointers.clear(); state.buttons = 0; state.leftTrigger = 0; state.rightTrigger = 0; resetAnalog(); sendState(true);
  });
  document.addEventListener('contextmenu', (event) => event.preventDefault());

  setInterval(() => sendState(true), KEEPALIVE_MS);
  rateTimer = setInterval(() => {
    elements.packetLabel.textContent = droppedThisSecond ? `${packetsThisSecond} Hz · ${droppedThisSecond} stale dropped` : `${packetsThisSecond} Hz`;
    packetsThisSecond = 0; droppedThisSecond = 0;
  }, 1000);
  window.addEventListener('pagehide', () => { clearInterval(rateTimer); stopPing(); });
  applySettingsToUi();
  elements.profileSelect.value = saved.gameLayouts?.blackglass || settings.layoutMode || 'auto';
  applyProfile();
  connect();
}());
