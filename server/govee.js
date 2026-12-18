import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

const GOVEE_SCAN_PORT = 4001;
const GOVEE_LISTEN_PORT = 4002;
const GOVEE_CTRL_PORT = 4003;
const GOVEE_MULTICAST_ADDR = '239.255.255.250';
const MAX_DEVICES = 64;

const STRICT_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

// Friendly default names for common Govee SKUs (user can also rename in phone Settings)
const KNOWN_SKU_NAMES = {
  H7067: 'Outdoor Deck Lights',
  H7060: 'Outdoor Flood Lights',
  H7061: 'Outdoor Flood Lights',
  H7062: 'Outdoor Flood Lights',
  H705A: 'Permanent Outdoor Lights',
  H705B: 'Permanent Outdoor Lights',
  H705C: 'Permanent Outdoor Lights',
  H7050: 'Outdoor Ground Lights',
  H7051: 'Outdoor Ground Lights',
  H7020: 'Outdoor String Lights',
  H7021: 'Outdoor String Lights',
  H7041: 'Outdoor Curtain Lights',
  H6072: 'Lyra Floor Lamp',
  H6076: 'Floor Lamp',
  H6056: 'Flow Plus Light Bars',
  H605B: 'Desk Light',
  H6008: 'Smart Bulb',
  H6009: 'Smart Bulb',
  H6159: 'LED Strip Light',
  H6163: 'LED Strip Light',
  H619A: 'RGBIC LED Strip',
  H619C: 'RGBIC LED Strip',
};

function isPrivateLanIpv4(host) {
  if (typeof host !== 'string' || !host || host !== host.trim()) return false;
  const m = STRICT_IPV4_RE.exec(host);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function rgbToHsv(r, g, b) {
  const rn = Math.max(0, Math.min(255, Number(r) || 0)) / 255;
  const gn = Math.max(0, Math.min(255, Number(g) || 0)) / 255;
  const bn = Math.max(0, Math.min(255, Number(b) || 0)) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : Math.round((d / max) * 100);
  const v = Math.round(max * 100);
  return { hue: h, saturation: s, value: v };
}

function hsvToRgb(hue, saturation, value = 100) {
  const h = ((Number(hue) % 360) + 360) % 360;
  const s = Math.max(0, Math.min(100, Number(saturation))) / 100;
  const v = Math.max(0, Math.min(100, Number(value))) / 100;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

function defaultAliasForSku(sku, ip) {
  const cleanSku = String(sku || '').trim().toUpperCase();
  if (cleanSku && KNOWN_SKU_NAMES[cleanSku]) {
    return KNOWN_SKU_NAMES[cleanSku];
  }
  if (cleanSku) return `Govee ${cleanSku}`;
  return `Govee Light (${ip})`;
}

export function createGoveeService(options = {}) {
  const projectRoot = options.projectRoot || DEFAULT_PROJECT_ROOT;
  const cachePath =
    options.cachePath === null
      ? null
      : options.cachePath || path.join(projectRoot, 'data', 'govee_devices.json');

  const devicesByHost = new Map();
  let listenSocket = null;
  let listenReady = null;
  const scanListeners = new Set();
  const statusWaiters = new Map(); // ip -> Set<resolveFn>

  function toUnifiedDevice(entry) {
    const brightness = Number.isFinite(Number(entry.brightness))
      ? Math.max(0, Math.min(100, Math.round(Number(entry.brightness))))
      : 100;
    const colorTemp = Number.isFinite(Number(entry.colorTemp)) && Number(entry.colorTemp) > 0
      ? Math.round(Number(entry.colorTemp))
      : null;
    const hsv =
      entry.color && typeof entry.color === 'object'
        ? rgbToHsv(entry.color.r, entry.color.g, entry.color.b)
        : null;
    const sku = String(entry.sku || '').trim().toUpperCase();
    return {
      host: entry.host,
      alias: entry.alias || defaultAliasForSku(sku, entry.host),
      model: sku ? `Govee ${sku}` : 'Govee LAN',
      provider: 'govee',
      goveeDeviceId: entry.deviceId || '',
      goveeSku: sku,
      isOn: Boolean(entry.isOn),
      deviceType: 'light',
      supportsBrightness: true,
      supportsColor: true,
      supportsColorTemp: true,
      light: {
        brightness,
        colorTemp,
        colorTempRange: [2000, 9000],
        hsv,
      },
    };
  }

  function loadCache() {
    if (!cachePath) return;
    try {
      if (!fs.existsSync(cachePath)) return;
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(raw?.devices) ? raw.devices : [];
      for (const item of list) {
        if (!item || !isPrivateLanIpv4(item.host)) continue;
        devicesByHost.set(item.host, {
          host: item.host,
          deviceId: typeof item.deviceId === 'string' ? item.deviceId : '',
          sku: typeof item.sku === 'string' ? item.sku : '',
          alias: typeof item.alias === 'string' ? item.alias : '',
          isOn: Boolean(item.isOn),
          brightness: Number.isFinite(Number(item.brightness)) ? Number(item.brightness) : 100,
          color: item.color && typeof item.color === 'object' ? item.color : { r: 255, g: 255, b: 255 },
          colorTemp: Number.isFinite(Number(item.colorTemp)) ? Number(item.colorTemp) : 0,
        });
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  function persistCache() {
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({ devices: Array.from(devicesByHost.values()) }, null, 2);
      const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, cachePath);
    } catch {
      // Best effort
    }
  }

  loadCache();

  function ensureListener() {
    if (listenReady) return listenReady;
    listenReady = new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', (err) => {
        if (!listenSocket) {
          listenReady = null;
          reject(err);
        }
      });
      sock.on('message', (msg, rinfo) => {
        const ip = rinfo?.address;
        if (!isPrivateLanIpv4(ip)) return;
        let parsed;
        try {
          parsed = JSON.parse(msg.toString('utf8'));
        } catch {
          return;
        }
        const cmd = parsed?.msg?.cmd;
        const data = parsed?.msg?.data;
        if (!cmd || !data || typeof data !== 'object') return;

        if (cmd === 'scan') {
          const targetIp = isPrivateLanIpv4(data.ip) ? data.ip : ip;
          for (const fn of scanListeners) {
            fn({
              host: targetIp,
              deviceId: typeof data.device === 'string' ? data.device.trim() : '',
              sku: typeof data.sku === 'string' ? data.sku.trim().toUpperCase() : '',
            });
          }
        } else if (cmd === 'devStatus') {
          const existing = devicesByHost.get(ip);
          if (existing) {
            existing.isOn = Number(data.onOff) === 1;
            if (Number.isFinite(Number(data.brightness))) {
              existing.brightness = Math.max(0, Math.min(100, Math.round(Number(data.brightness))));
            }
            if (data.color && typeof data.color === 'object') {
              existing.color = {
                r: Number(data.color.r) || 0,
                g: Number(data.color.g) || 0,
                b: Number(data.color.b) || 0,
              };
            }
            if (Number.isFinite(Number(data.colorTemInKelvin))) {
              existing.colorTemp = Math.round(Number(data.colorTemInKelvin));
            }
          }
          const waiters = statusWaiters.get(ip);
          if (waiters) {
            statusWaiters.delete(ip);
            for (const fn of waiters) fn(data);
          }
        }
      });
      sock.bind(GOVEE_LISTEN_PORT, () => {
        listenSocket = sock;
        if (typeof sock.unref === 'function') sock.unref();
        resolve(sock);
      });
    });
    return listenReady;
  }

  function sendUdpJson(ip, port, obj, broadcast = false) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      const buf = Buffer.from(JSON.stringify(obj), 'utf8');
      sock.on('error', (err) => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        reject(err);
      });
      sock.bind(() => {
        if (broadcast) {
          try {
            sock.setBroadcast(true);
          } catch {
            // ignore
          }
        }
        sock.send(buf, 0, buf.length, port, ip, (err) => {
          try {
            sock.close();
          } catch {
            // ignore
          }
          if (err) reject(err);
          else resolve();
        });
      });
    });
  }

  async function queryStatus(ip, timeoutMs = 1500) {
    if (!isPrivateLanIpv4(ip)) return null;
    try {
      await ensureListener();
    } catch {
      return null;
    }

    return new Promise((resolve) => {
      let settled = false;
      const onData = (data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(data);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const set = statusWaiters.get(ip);
        if (set) {
          set.delete(onData);
          if (set.size === 0) statusWaiters.delete(ip);
        }
        resolve(null);
      }, timeoutMs);

      if (!statusWaiters.has(ip)) statusWaiters.set(ip, new Set());
      statusWaiters.get(ip).add(onData);

      sendUdpJson(ip, GOVEE_CTRL_PORT, { msg: { cmd: 'devStatus', data: {} } }).catch(() => {
        onData(null);
      });
    });
  }

  async function discover({ timeoutMs = 2500 } = {}) {
    try {
      await ensureListener();
    } catch {
      return getCachedDevices();
    }

    const found = new Map();
    const onScan = (item) => {
      if (found.size < MAX_DEVICES && isPrivateLanIpv4(item.host)) {
        found.set(item.host, item);
      }
    };
    scanListeners.add(onScan);

    const scanPacket = { msg: { cmd: 'scan', data: { account_topic: 'reserve' } } };
    try {
      await sendUdpJson(GOVEE_MULTICAST_ADDR, GOVEE_SCAN_PORT, scanPacket, false).catch(() => {});
      await sendUdpJson('255.255.255.255', GOVEE_SCAN_PORT, scanPacket, true).catch(() => {});
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.floor(timeoutMs / 2))));
      await sendUdpJson(GOVEE_MULTICAST_ADDR, GOVEE_SCAN_PORT, scanPacket, false).catch(() => {});
      await new Promise((r) => setTimeout(r, Math.max(500, timeoutMs - 1000)));
    } finally {
      scanListeners.delete(onScan);
    }

    for (const [ip, item] of found.entries()) {
      const prev = devicesByHost.get(ip);
      devicesByHost.set(ip, {
        host: ip,
        deviceId: item.deviceId || prev?.deviceId || '',
        sku: item.sku || prev?.sku || '',
        alias: prev?.alias || defaultAliasForSku(item.sku, ip),
        isOn: prev?.isOn ?? false,
        brightness: prev?.brightness ?? 100,
        color: prev?.color || { r: 255, g: 255, b: 255 },
        colorTemp: prev?.colorTemp ?? 0,
      });
    }

    // Read live status for every discovered/known Govee device in parallel
    await refreshStatuses();
    return getCachedDevices();
  }

  async function refreshStatuses() {
    const hosts = Array.from(devicesByHost.keys());
    if (hosts.length === 0) return [];
    await Promise.all(hosts.map((ip) => queryStatus(ip, 1500)));
    persistCache();
    return getCachedDevices();
  }

  function hasHost(host) {
    return devicesByHost.has(host);
  }

  function getCachedDevices() {
    return Array.from(devicesByHost.values()).map(toUnifiedDevice);
  }

  async function getDeviceStatus(host) {
    const entry = devicesByHost.get(host);
    if (!entry) throw new Error('Govee device not found');
    await queryStatus(host, 1800);
    persistCache();
    return toUnifiedDevice(entry);
  }

  async function turnOn(host) {
    const entry = devicesByHost.get(host);
    if (!entry) throw new Error('Govee device not found');
    await sendUdpJson(host, GOVEE_CTRL_PORT, { msg: { cmd: 'turn', data: { value: 1 } } });
    entry.isOn = true;
    await new Promise((r) => setTimeout(r, 150));
    await queryStatus(host, 1000);
    persistCache();
    return toUnifiedDevice(entry);
  }

  async function turnOff(host) {
    const entry = devicesByHost.get(host);
    if (!entry) throw new Error('Govee device not found');
    await sendUdpJson(host, GOVEE_CTRL_PORT, { msg: { cmd: 'turn', data: { value: 0 } } });
    entry.isOn = false;
    await new Promise((r) => setTimeout(r, 150));
    await queryStatus(host, 1000);
    persistCache();
    return toUnifiedDevice(entry);
  }

  async function toggle(host) {
    const entry = devicesByHost.get(host);
    if (!entry) throw new Error('Govee device not found');
    return entry.isOn ? turnOff(host) : turnOn(host);
  }

  async function setLight(host, payload = {}) {
    const entry = devicesByHost.get(host);
    if (!entry) throw new Error('Govee device not found');

    if (typeof payload.brightness === 'number') {
      const b = Math.max(0, Math.min(100, Math.round(payload.brightness)));
      if (b === 0) {
        return turnOff(host);
      }
      if (!entry.isOn) {
        await sendUdpJson(host, GOVEE_CTRL_PORT, { msg: { cmd: 'turn', data: { value: 1 } } });
        entry.isOn = true;
      }
      await sendUdpJson(host, GOVEE_CTRL_PORT, { msg: { cmd: 'brightness', data: { value: b } } });
      entry.brightness = b;
    }

    const colorTemp = payload.color_temp ?? payload.colorTemp;
    if (typeof colorTemp === 'number') {
      const k = Math.max(2000, Math.min(9000, Math.round(colorTemp)));
      await sendUdpJson(host, GOVEE_CTRL_PORT, {
        msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: k } },
      });
      entry.colorTemp = k;
    } else if (typeof payload.hue === 'number' || typeof payload.saturation === 'number') {
      const curHsv = rgbToHsv(entry.color?.r, entry.color?.g, entry.color?.b);
      const rgb = hsvToRgb(
        payload.hue ?? curHsv.hue,
        payload.saturation ?? curHsv.saturation,
        100
      );
      await sendUdpJson(host, GOVEE_CTRL_PORT, {
        msg: { cmd: 'colorwc', data: { color: rgb, colorTemInKelvin: 0 } },
      });
      entry.color = rgb;
      entry.colorTemp = 0;
    }

    await new Promise((r) => setTimeout(r, 150));
    await queryStatus(host, 1000);
    persistCache();
    return toUnifiedDevice(entry);
  }

  function close() {
    if (listenSocket) {
      try {
        listenSocket.close();
      } catch {
        // ignore
      }
      listenSocket = null;
      listenReady = null;
    }
  }

  return {
    discover,
    refreshStatuses,
    hasHost,
    getCachedDevices,
    getDeviceStatus,
    turnOn,
    turnOff,
    toggle,
    setLight,
    close,
  };
}

export default createGoveeService;
