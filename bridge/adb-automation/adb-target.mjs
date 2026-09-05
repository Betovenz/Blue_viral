const DEFAULT_ADB_SERVER_PORT = 5037;
const RAW_SERIAL_PATTERN = /^[\w.:-]+$/;

export function makeAdbDeviceId(adbServerPort, serial) {
  const port = Number(adbServerPort) || DEFAULT_ADB_SERVER_PORT;
  const udid = String(serial || "").trim();
  return port === DEFAULT_ADB_SERVER_PORT ? udid : `adb:${port}:${udid}`;
}

export function resolveAdbTarget(deviceId) {
  const value = String(deviceId || "").trim();
  const match = value.match(/^adb:(\d{1,5}):(.+)$/);
  if (!match) return { deviceId: value, serial: value, adbServerPort: DEFAULT_ADB_SERVER_PORT };
  return { deviceId: value, serial: match[2], adbServerPort: Number(match[1]) };
}

export function isValidDeviceId(deviceId) {
  const target = resolveAdbTarget(deviceId);
  return target.deviceId.length > 0
    && target.deviceId.length <= 160
    && target.serial.length > 0
    && target.serial.length <= 128
    && RAW_SERIAL_PATTERN.test(target.serial)
    && Number.isInteger(target.adbServerPort)
    && target.adbServerPort >= 1
    && target.adbServerPort <= 65_535;
}

export { DEFAULT_ADB_SERVER_PORT };
