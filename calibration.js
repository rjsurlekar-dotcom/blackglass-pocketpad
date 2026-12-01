(function pocketPadCalibration(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PocketPadCalibration = api;
}(typeof globalThis === 'object' ? globalThis : this, () => {
  'use strict';

  const DEG_TO_RAD = Math.PI / 180;
  const RAD_TO_DEG = 180 / Math.PI;
  const DEFAULT_SETTINGS = Object.freeze({
    leftAngle: -42,
    rightAngle: 42,
    deadzone: 0.03,
    responseCurve: 1,
    smoothingMs: 10,
    gyroTarget: 'right',
    motionMode: 'gamepad',
    outputMode: 'auto',
    gamepadSwapped: false,
    gyroSensitivity: 1,
    invertGyroX: false,
    invertGyroY: false,
    driveSteeringSide: 'right',
    driveBoostButton: 0x1000,
    driveHandbrakeButton: 0x4000,
    invertSteering: false,
    handedness: 'right',
    pedalArrangement: 'stacked',
    controlScale: 1,
    layoutMode: 'auto',
    handbrakeButton: 0x0200
  });

  function clamp(value, minimum, maximum) {
    const numeric = Number(value);
    return Math.min(maximum, Math.max(minimum, Number.isFinite(numeric) ? numeric : minimum));
  }

  function normalizeQuaternion(value) {
    const input = Array.isArray(value) ? value : [1, 0, 0, 0];
    const magnitude = Math.hypot(...input);
    if (!Number.isFinite(magnitude) || magnitude < 0.000001) return [1, 0, 0, 0];
    return input.map((entry) => entry / magnitude);
  }

  // W3C Device Orientation uses a Z-X'-Y'' rotation order. Keeping that exact
  // order is important: a phone held in landscape cannot be calibrated from a
  // single beta or gamma value without coupling and gimbal errors.
  function orientationQuaternion(alpha, beta, gamma) {
    const x = (Number(beta) || 0) * DEG_TO_RAD;
    const y = (Number(gamma) || 0) * DEG_TO_RAD;
    const z = (Number(alpha) || 0) * DEG_TO_RAD;
    const cX = Math.cos(x / 2); const cY = Math.cos(y / 2); const cZ = Math.cos(z / 2);
    const sX = Math.sin(x / 2); const sY = Math.sin(y / 2); const sZ = Math.sin(z / 2);
    return normalizeQuaternion([
      cX * cY * cZ - sX * sY * sZ,
      sX * cY * cZ - cX * sY * sZ,
      cX * sY * cZ + sX * cY * sZ,
      cX * cY * sZ + sX * sY * cZ
    ]);
  }

  function multiplyQuaternion(a, b) {
    const [aw, ax, ay, az] = normalizeQuaternion(a);
    const [bw, bx, by, bz] = normalizeQuaternion(b);
    return normalizeQuaternion([
      aw * bw - ax * bx - ay * by - az * bz,
      aw * bx + ax * bw + ay * bz - az * by,
      aw * by - ax * bz + ay * bw + az * bx,
      aw * bz + ax * by - ay * bx + az * bw
    ]);
  }

  function conjugateQuaternion(value) {
    const [w, x, y, z] = normalizeQuaternion(value);
    return [w, -x, -y, -z];
  }

  function relativeQuaternion(center, current) {
    let relative = multiplyQuaternion(conjugateQuaternion(center), current);
    if (relative[0] < 0) relative = relative.map((entry) => -entry);
    return relative;
  }

  // Swing-twist decomposition around the phone's local screen-normal axis.
  // x/y swing is deliberately discarded so pitching the phone does not steer.
  function relativeTwistDegrees(center, current) {
    const [w, , , z] = relativeQuaternion(center, current);
    let degrees = 2 * Math.atan2(z, w) * RAD_TO_DEG;
    while (degrees > 180) degrees -= 360;
    while (degrees < -180) degrees += 360;
    return degrees;
  }

  // Returns the calibrated phone rotation around its local screen X, screen Y
  // and screen-normal axes. This keeps steering, strafe and pitch independent.
  function relativeRotationDegrees(center, current) {
    const [w, x, y, z] = relativeQuaternion(center, current);
    const vectorLength = Math.hypot(x, y, z);
    if (vectorLength < 0.000001) return { x: 0, y: 0, z: 0 };
    const angle = 2 * Math.atan2(vectorLength, Math.max(0.000001, w)) * RAD_TO_DEG;
    return {
      x: x / vectorLength * angle,
      y: y / vectorLength * angle,
      z: z / vectorLength * angle
    };
  }

  function shapeAxis(value, deadzone = DEFAULT_SETTINGS.deadzone, responseCurve = DEFAULT_SETTINGS.responseCurve) {
    const bounded = clamp(value, -1, 1);
    const absolute = Math.abs(bounded);
    const safeDeadzone = clamp(deadzone, 0, 0.35);
    if (absolute <= safeDeadzone) return 0;
    const normalized = (absolute - safeDeadzone) / (1 - safeDeadzone);
    return Math.sign(bounded) * Math.pow(normalized, clamp(responseCurve, 0.55, 2.4));
  }

  function normalizeSteering(angle, settings = DEFAULT_SETTINGS) {
    const leftAngle = Number(settings.leftAngle);
    const rightAngle = Number(settings.rightAngle);
    let value = 0;
    if (Number.isFinite(angle) && Number.isFinite(leftAngle) && Number.isFinite(rightAngle)
        && Math.abs(leftAngle) >= 5 && Math.abs(rightAngle) >= 5
        && Math.sign(leftAngle) !== Math.sign(rightAngle)) {
      if (Math.sign(angle) === Math.sign(leftAngle)) value = -Math.min(1, Math.abs(angle / leftAngle));
      else if (Math.sign(angle) === Math.sign(rightAngle)) value = Math.min(1, Math.abs(angle / rightAngle));
    }
    value = shapeAxis(value, settings.deadzone, settings.responseCurve);
    return settings.invertSteering ? -value : value;
  }

  function smoothAxis(previous, target, deltaMs, smoothingMs = DEFAULT_SETTINGS.smoothingMs) {
    const tau = clamp(smoothingMs, 0, 120);
    if (tau <= 0) return clamp(target, -1, 1);
    const alpha = 1 - Math.exp(-Math.max(0, Number(deltaMs) || 0) / tau);
    return clamp(Number(previous) + (Number(target) - Number(previous)) * alpha, -1, 1);
  }

  function sanitizeSettings(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const leftAngle = clamp(source.leftAngle ?? DEFAULT_SETTINGS.leftAngle, -120, 120);
    const rightAngle = clamp(source.rightAngle ?? DEFAULT_SETTINGS.rightAngle, -120, 120);
    const validRange = Math.abs(leftAngle) >= 5 && Math.abs(rightAngle) >= 5 && Math.sign(leftAngle) !== Math.sign(rightAngle);
    const handbrake = Number(source.handbrakeButton);
    const driveBoost = Number(source.driveBoostButton);
    const driveHandbrake = Number(source.driveHandbrakeButton);
    const driveButtons = [0x0100, 0x0200, 0x1000, 0x2000, 0x4000, 0x8000];
    return {
      leftAngle: validRange ? leftAngle : DEFAULT_SETTINGS.leftAngle,
      rightAngle: validRange ? rightAngle : DEFAULT_SETTINGS.rightAngle,
      deadzone: clamp(source.deadzone ?? DEFAULT_SETTINGS.deadzone, 0, 0.35),
      responseCurve: clamp(source.responseCurve ?? DEFAULT_SETTINGS.responseCurve, 0.55, 2.4),
      smoothingMs: clamp(source.smoothingMs ?? DEFAULT_SETTINGS.smoothingMs, 0, 120),
      gyroTarget: source.gyroTarget === 'left' ? 'left' : 'right',
      motionMode: ['gamepad', 'wheel', 'antigrav'].includes(source.motionMode) ? source.motionMode : DEFAULT_SETTINGS.motionMode,
      outputMode: ['auto', 'xbox', 'playstation'].includes(source.outputMode) ? source.outputMode : DEFAULT_SETTINGS.outputMode,
      gamepadSwapped: Boolean(source.gamepadSwapped),
      gyroSensitivity: clamp(source.gyroSensitivity ?? DEFAULT_SETTINGS.gyroSensitivity, 0.25, 2),
      invertGyroX: Boolean(source.invertGyroX),
      invertGyroY: Boolean(source.invertGyroY),
      driveSteeringSide: source.driveSteeringSide === 'left' ? 'left' : 'right',
      driveBoostButton: driveButtons.includes(driveBoost) ? driveBoost : DEFAULT_SETTINGS.driveBoostButton,
      driveHandbrakeButton: driveButtons.includes(driveHandbrake) ? driveHandbrake : DEFAULT_SETTINGS.driveHandbrakeButton,
      invertSteering: Boolean(source.invertSteering),
      handedness: source.handedness === 'left' ? 'left' : 'right',
      pedalArrangement: source.pedalArrangement === 'side-by-side' ? 'side-by-side' : 'stacked',
      controlScale: clamp(source.controlScale ?? DEFAULT_SETTINGS.controlScale, 0.82, 1.22),
      layoutMode: ['auto', 'menu', 'gamepad', 'racing', 'shooter'].includes(source.layoutMode) ? source.layoutMode : 'auto',
      handbrakeButton: [0x0100, 0x0200, 0x1000, 0x2000, 0x4000, 0x8000].includes(handbrake) ? handbrake : DEFAULT_SETTINGS.handbrakeButton
    };
  }

  return {
    DEFAULT_SETTINGS,
    clamp,
    conjugateQuaternion,
    multiplyQuaternion,
    normalizeQuaternion,
    normalizeSteering,
    orientationQuaternion,
    relativeQuaternion,
    relativeRotationDegrees,
    relativeTwistDegrees,
    sanitizeSettings,
    shapeAxis,
    smoothAxis
  };
}));
