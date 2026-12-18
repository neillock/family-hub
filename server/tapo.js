import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoveeService } from './govee.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_HELPER_PATH = path.join(__dirname, 'tapo_helper.py');

const EXEC_TIMEOUT_MS = 25_000;
const EXEC_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_ALL_OFF_TARGETS = 64;
const AUTO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours full UDP discovery
const STATUS_REFRESH_INTERVAL_MS = 60 * 1000; // 1 minute background status poll

const STRICT_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

export class TapoError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'TapoError';
    this.statusCode = statusCode;
  }
}

export function isPrivateLanIpv4(host) {
  if (typeof host !== 'string' || !host || host !== host.trim()) {
    return false;
  }
  let ipPart = host;
  if (host.includes(':')) {
    const parts = host.split(':');
    if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[1])) {
      return false;
    }
    const childIdx = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(childIdx) || childIdx < 0 || childIdx > 15 || String(childIdx) !== parts[1]) {
      return false;
    }
    ipPart = parts[0];
  }
  const match = STRICT_IPV4_RE.exec(ipPart);
  if (!match) {
    return false;
  }
  const octets = [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseInt(match[4], 10),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = octets;
  // Strictly RFC1918 private LAN ranges only (blocks loopback, link-local, public, multicast, unspecified)
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function assertPrivateLanIpv4(host) {
  if (!isPrivateLanIpv4(host)) {
    throw new TapoError('Invalid host: must be a private LAN IPv4 address', 400);
  }
  return host;
}

export function parseExtraHosts(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [];
  }
  const seen = new Set();
  const hosts = [];
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (candidate && isPrivateLanIpv4(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      hosts.push(candidate);
      if (hosts.length >= MAX_ALL_OFF_TARGETS) break;
    }
  }
  return hosts;
}

export function resolvePythonBinary(projectRoot = DEFAULT_PROJECT_ROOT) {
  const venvPython = path.join(projectRoot, '.venv', 'bin', 'python3');
  if (fs.existsSync(venvPython)) {
    return venvPython;
  }
  if (fs.existsSync('/usr/bin/python3')) {
    return '/usr/bin/python3';
  }
  return 'python3';
}

export function validateLightPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TapoError('Light payload must be a JSON object', 400);
  }

  const allowedKeys = new Set(['brightness', 'colorTemp', 'color_temp', 'hue', 'saturation']);
  const keys = Object.keys(payload);
  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      throw new TapoError(`Unsupported light parameter: ${key}`, 400);
    }
  }

  if (payload.colorTemp !== undefined && payload.color_temp !== undefined) {
    throw new TapoError('Specify only one of colorTemp or color_temp', 400);
  }

  const out = {};

  if (payload.brightness !== undefined) {
    if (
      typeof payload.brightness !== 'number' ||
      !Number.isInteger(payload.brightness) ||
      payload.brightness < 0 ||
      payload.brightness > 100
    ) {
      throw new TapoError('brightness must be an integer between 0 and 100', 400);
    }
    out.brightness = payload.brightness;
  }

  const rawColorTemp = payload.colorTemp !== undefined ? payload.colorTemp : payload.color_temp;
  if (rawColorTemp !== undefined) {
    if (
      typeof rawColorTemp !== 'number' ||
      !Number.isInteger(rawColorTemp) ||
      rawColorTemp < 2500 ||
      rawColorTemp > 9000
    ) {
      throw new TapoError('colorTemp must be an integer between 2500 and 9000', 400);
    }
    out.color_temp = rawColorTemp;
  }

  if (payload.hue !== undefined) {
    if (
      typeof payload.hue !== 'number' ||
      !Number.isInteger(payload.hue) ||
      payload.hue < 0 ||
      payload.hue > 360
    ) {
      throw new TapoError('hue must be an integer between 0 and 360', 400);
    }
    out.hue = payload.hue;
  }

  if (payload.saturation !== undefined) {
    if (
      typeof payload.saturation !== 'number' ||
      !Number.isInteger(payload.saturation) ||
      payload.saturation < 0 ||
      payload.saturation > 100
    ) {
      throw new TapoError('saturation must be an integer between 0 and 100', 400);
    }
    out.saturation = payload.saturation;
  }

  if (Object.keys(out).length === 0) {
    throw new TapoError(
      'At least one of brightness, colorTemp, hue, or saturation is required',
      400
    );
  }

  return out;
}

function normalizeLight(rawLight) {
  if (!rawLight || typeof rawLight !== 'object') {
    return null;
  }
  const brightness =
    typeof rawLight.brightness === 'number' && Number.isFinite(rawLight.brightness)
      ? Math.round(rawLight.brightness)
      : null;

  const rawTemp = rawLight.color_temp ?? rawLight.colorTemp;
  const colorTemp =
    typeof rawTemp === 'number' && Number.isFinite(rawTemp) ? Math.round(rawTemp) : null;

  const rawRange = rawLight.color_temp_range ?? rawLight.colorTempRange;
  const colorTempRange =
    Array.isArray(rawRange) &&
    rawRange.length >= 2 &&
    typeof rawRange[0] === 'number' &&
    typeof rawRange[1] === 'number'
      ? [Math.round(rawRange[0]), Math.round(rawRange[1])]
      : null;

  let hsv = null;
  if (rawLight.hsv && typeof rawLight.hsv === 'object') {
    const { hue, saturation, value } = rawLight.hsv;
    if (
      typeof hue === 'number' &&
      typeof saturation === 'number' &&
      typeof value === 'number'
    ) {
      hsv = {
        hue: Math.round(hue),
        saturation: Math.round(saturation),
        value: Math.round(value),
      };
    }
  }

  return {
    brightness,
    colorTemp,
    colorTempRange,
    hsv,
  };
}

export function normalizeDevice(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!isPrivateLanIpv4(host)) {
    return null;
  }

  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const rawAlias = typeof raw.alias === 'string' ? raw.alias.trim() : '';
  const lastOctet = host.split('.').pop();
  const alias = rawAlias || `${model || 'Smart Plug'} (${lastOctet})`;

  const isOn = Boolean(raw.isOn ?? raw.is_on);
  const deviceType =
    typeof (raw.deviceType ?? raw.device_type) === 'string' &&
    (raw.deviceType ?? raw.device_type).trim()
      ? (raw.deviceType ?? raw.device_type).trim().toLowerCase()
      : 'unknown';

  const supportsBrightness = Boolean(raw.supportsBrightness ?? raw.supports_brightness);
  const supportsColor = Boolean(raw.supportsColor ?? raw.supports_color);
  const supportsColorTemp = Boolean(raw.supportsColorTemp ?? raw.supports_color_temp);
  const light = normalizeLight(raw.light);

  return {
    host,
    alias,
    model,
    isOn,
    deviceType,
    supportsBrightness,
    supportsColor,
    supportsColorTemp,
    light,
  };
}

function sanitizeErrorText(text, env) {
  let clean = String(text || 'Smart home command failed').trim();
  const secrets = [env?.TAPO_PASSWORD, env?.TAPO_USERNAME].filter(
    (s) => typeof s === 'string' && s.length >= 2
  );
  for (const secret of secrets) {
    clean = clean.split(secret).join('[redacted]');
  }
  if (clean.length > 400) {
    clean = `${clean.slice(0, 397)}...`;
  }
  return clean;
}

function runExecFile(execFileFn, bin, args, options) {
  return new Promise((resolve, reject) => {
    execFileFn(bin, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function sortDevices(list) {
  return [...list].sort((a, b) => {
    const aliasCmp = a.alias.localeCompare(b.alias, undefined, { sensitivity: 'base' });
    if (aliasCmp !== 0) return aliasCmp;
    return a.host.localeCompare(b.host);
  });
}

export function createTapoService(options = {}) {
  const projectRoot = options.projectRoot || DEFAULT_PROJECT_ROOT;
  const helperPath = options.helperPath || DEFAULT_HELPER_PATH;
  const cachePath =
    options.cachePath !== undefined
      ? options.cachePath
      : path.join(projectRoot, 'data', 'tapo_devices.json');
  const execFileFn = options.execFileImpl || execFile;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : EXEC_TIMEOUT_MS;
  const getEnv = () => options.env || process.env;
  const integrationsConfig = options.integrationsConfig || null;

  const devicesByHost = new Map();
  const goveeService =
    options.goveeService ||
    createGoveeService({
      projectRoot,
      cachePath: options.cachePath === null ? null : undefined,
    });
  let unsupportedDevices = [];
  let discoveredAt = null;
  let statusRefreshedAt = null;
  let inFlightDiscover = null;
  let inFlightStatusRefresh = null;
  let refreshTimer = null;
  let statusRefreshTimer = null;

  function loadPersistedCache() {
    if (!cachePath) return;
    try {
      if (!fs.existsSync(cachePath)) return;
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (Array.isArray(raw.devices)) {
        for (const item of raw.devices) {
          const normalized = normalizeDevice(item);
          if (normalized) {
            devicesByHost.set(normalized.host, normalized);
          }
        }
      }
      if (Array.isArray(raw.unsupported)) {
        unsupportedDevices = raw.unsupported
          .filter((u) => u && typeof u === 'object' && isPrivateLanIpv4(u.host))
          .map((u) => ({
            host: String(u.host),
            model: typeof u.model === 'string' ? u.model.trim() : 'Tapo Device',
            deviceType:
              typeof (u.deviceType ?? u.device_type) === 'string'
                ? (u.deviceType ?? u.device_type).trim()
                : 'unknown',
            reason: typeof u.reason === 'string' ? u.reason.trim() : 'TPAP',
          }));
      }
      if (typeof raw.discoveredAt === 'string' && raw.discoveredAt) {
        discoveredAt = raw.discoveredAt;
      }
      if (typeof raw.statusRefreshedAt === 'string' && raw.statusRefreshedAt) {
        statusRefreshedAt = raw.statusRefreshedAt;
      }
    } catch {
      // Ignore corrupt or unreadable cache file; discovery will rebuild it.
    }
  }

  function persistCache() {
    if (!cachePath) return;
    try {
      const dir = path.dirname(cachePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify(
        {
          discoveredAt,
          statusRefreshedAt,
          devices: getCachedDevices(),
          unsupported: unsupportedDevices,
        },
        null,
        2
      );
      const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, cachePath);
      try {
        fs.chmodSync(cachePath, 0o600);
      } catch {
        // Best effort
      }
    } catch {
      // Best effort; in-memory cache still functions
    }
  }

  function isCacheStale() {
    if (!discoveredAt) return true;
    const ts = Date.parse(discoveredAt);
    if (!Number.isFinite(ts)) return true;
    return Date.now() - ts >= AUTO_REFRESH_INTERVAL_MS;
  }

  function triggerBackgroundDiscover() {
    if (!isConfigured() || inFlightDiscover) return;
    discover({ timeout: 5 }).catch(() => {
      // Background refresh failure is non-fatal; stored cache remains served
    });
  }

  loadPersistedCache();

  function resolveTapoCredentials() {
    if (integrationsConfig && !options.env) {
      return integrationsConfig.getTapoConfig();
    }
    const env = getEnv();
    return {
      username: typeof env.TAPO_USERNAME === 'string' ? env.TAPO_USERNAME.trim() : '',
      password: typeof env.TAPO_PASSWORD === 'string' ? env.TAPO_PASSWORD : '',
      extraHosts: parseExtraHosts(env.TAPO_EXTRA_HOSTS),
    };
  }

  function isConfigured() {
    const creds = resolveTapoCredentials();
    return Boolean(creds.username && creds.password);
  }

  function getCachedDevices() {
    const merged = new Map();
    for (const d of devicesByHost.values()) {
      merged.set(d.host, d);
    }
    for (const g of goveeService.getCachedDevices()) {
      if (!merged.has(g.host)) {
        merged.set(g.host, g);
      }
    }
    return sortDevices(Array.from(merged.values()));
  }

  function upsertCachedDevice(device) {
    if (device && device.host) {
      devicesByHost.set(device.host, device);
      persistCache();
    }
  }

  function buildChildEnv() {
    const env = getEnv();
    const childEnv = {
      PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: env.HOME || '',
      LANG: env.LANG || 'en_US.UTF-8',
      TMPDIR: env.TMPDIR || '/tmp',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
    };
    if (env.LC_ALL) childEnv.LC_ALL = env.LC_ALL;
    if (env.VIRTUAL_ENV) childEnv.VIRTUAL_ENV = env.VIRTUAL_ENV;
    if (env.PYTHONPATH) childEnv.PYTHONPATH = env.PYTHONPATH;

    const creds = resolveTapoCredentials();
    if (creds.username) {
      childEnv.TAPO_USERNAME = creds.username;
    }
    if (creds.password) {
      childEnv.TAPO_PASSWORD = creds.password;
    }

    if (Array.isArray(creds.extraHosts) && creds.extraHosts.length > 0) {
      childEnv.TAPO_EXTRA_HOSTS = creds.extraHosts.join(',');
    }

    return childEnv;
  }

  async function runHelper(args) {
    const pythonBin = options.pythonBin || resolvePythonBinary(projectRoot);
    const env = getEnv();
    const childEnv = buildChildEnv();

    let stdout = '';
    try {
      const res = await runExecFile(execFileFn, pythonBin, [helperPath, ...args], {
        timeout: timeoutMs,
        maxBuffer: EXEC_MAX_BUFFER,
        shell: false,
        env: childEnv,
      });
      stdout = String(res.stdout || '').trim();
    } catch (err) {
      const rawOut = String(err?.stdout || '').trim();
      if (rawOut) {
        try {
          const parsed = JSON.parse(rawOut);
          if (parsed && parsed.ok === false) {
            const statusCode = parsed.code === 'VALIDATION_ERROR' ? 400 : 502;
            throw new TapoError(sanitizeErrorText(parsed.error, env), statusCode);
          }
        } catch (parseErr) {
          if (parseErr instanceof TapoError) throw parseErr;
        }
      }
      if (err?.killed || err?.code === 'ETIMEDOUT') {
        throw new TapoError('Smart home device request timed out', 504);
      }
      if (err?.code === 'ENOENT') {
        throw new TapoError('Python runtime not found for Tapo/Kasa control', 503);
      }
      throw new TapoError(sanitizeErrorText(err?.message || 'Tapo helper failed', env), 502);
    }

    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new TapoError('Invalid response from smart home helper', 502);
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new TapoError('Unexpected response from smart home helper', 502);
    }
    if (parsed.ok !== true) {
      const statusCode = parsed.code === 'VALIDATION_ERROR' ? 400 : 502;
      throw new TapoError(sanitizeErrorText(parsed.error, env), statusCode);
    }

    return parsed;
  }

  async function discover({ timeout = 5 } = {}) {
    if (inFlightDiscover) {
      return inFlightDiscover;
    }

    const parsedTimeout = Number.isFinite(Number(timeout)) ? Math.round(Number(timeout)) : 5;
    const clampedTimeout = Math.max(1, Math.min(15, parsedTimeout));

    const run = (async () => {
      const [response] = await Promise.all([
        runHelper(['discover', String(clampedTimeout)]),
        goveeService.discover({ timeoutMs: 2500 }).catch(() => []),
      ]);
      const rawList = Array.isArray(response.devices) ? response.devices : [];
      const rawUnsupported = Array.isArray(response.unsupported) ? response.unsupported : [];

      devicesByHost.clear();
      for (const item of rawList) {
        const normalized = normalizeDevice(item);
        if (normalized) {
          devicesByHost.set(normalized.host, normalized);
        }
      }
      unsupportedDevices = rawUnsupported
        .filter((u) => u && typeof u === 'object' && isPrivateLanIpv4(u.host))
        .map((u) => ({
          host: String(u.host),
          model: typeof u.model === 'string' ? u.model.trim() : 'Tapo Device',
          deviceType: typeof (u.deviceType ?? u.device_type) === 'string' ? (u.deviceType ?? u.device_type).trim() : 'unknown',
          reason: typeof u.reason === 'string' ? u.reason.trim() : 'TPAP',
        }));
      discoveredAt = new Date().toISOString();
      statusRefreshedAt = discoveredAt;
      persistCache();

      return {
        configured: isConfigured(),
        discoveredAt,
        statusRefreshedAt,
        devices: getCachedDevices(),
        unsupported: unsupportedDevices,
      };
    })();

    inFlightDiscover = run;
    try {
      return await run;
    } finally {
      if (inFlightDiscover === run) {
        inFlightDiscover = null;
      }
    }
  }

  async function refreshStatuses() {
    if (inFlightDiscover) {
      return inFlightDiscover;
    }
    if (inFlightStatusRefresh) {
      return inFlightStatusRefresh;
    }
    if (devicesByHost.size === 0) {
      return discover({ timeout: 5 });
    }

    const baseHosts = Array.from(
      new Set(Array.from(devicesByHost.keys()).map((h) => String(h).split(':')[0]))
    ).slice(0, MAX_ALL_OFF_TARGETS);

    if (baseHosts.length === 0) {
      return discover({ timeout: 5 });
    }

    const run = (async () => {
      const goveeTask =
        goveeService.getCachedDevices().length > 0
          ? goveeService.refreshStatuses().catch(() => [])
          : goveeService.discover({ timeoutMs: 2000 }).catch(() => []);
      const [response] = await Promise.all([
        runHelper(['status-all', ...baseHosts]),
        goveeTask,
      ]);
      const rawList = Array.isArray(response.devices) ? response.devices : [];
      for (const item of rawList) {
        const normalized = normalizeDevice(item);
        if (normalized) {
          devicesByHost.set(normalized.host, normalized);
        }
      }
      statusRefreshedAt = new Date().toISOString();
      persistCache();

      return {
        configured: isConfigured(),
        discoveredAt,
        statusRefreshedAt,
        devices: getCachedDevices(),
        unsupported: unsupportedDevices,
        refreshing: false,
      };
    })();

    inFlightStatusRefresh = run;
    try {
      return await run;
    } finally {
      if (inFlightStatusRefresh === run) {
        inFlightStatusRefresh = null;
      }
    }
  }

  function triggerBackgroundStatusRefresh() {
    if (!isConfigured() || inFlightDiscover || inFlightStatusRefresh || devicesByHost.size === 0) {
      return;
    }
    refreshStatuses().catch(() => {
      // Background status poll failure is non-fatal; cached devices remain served
    });
  }

  async function getDevices() {
    if (discoveredAt === null && devicesByHost.size === 0 && isConfigured()) {
      return discover({ timeout: 5 });
    }
    if (isCacheStale() && isConfigured()) {
      // Serve stored devices instantly while refreshing in background
      triggerBackgroundDiscover();
    }
    return {
      configured: isConfigured(),
      discoveredAt,
      statusRefreshedAt: statusRefreshedAt || discoveredAt,
      devices: getCachedDevices(),
      unsupported: unsupportedDevices,
      refreshing: Boolean(inFlightDiscover || inFlightStatusRefresh),
    };
  }

  function startScheduler() {
    if (!refreshTimer) {
      if (isConfigured() && (discoveredAt === null || isCacheStale())) {
        triggerBackgroundDiscover();
      }
      refreshTimer = setInterval(() => {
        triggerBackgroundDiscover();
      }, AUTO_REFRESH_INTERVAL_MS);
      if (typeof refreshTimer.unref === 'function') {
        refreshTimer.unref();
      }
    }
    if (!statusRefreshTimer) {
      // Poll live on/off + brightness status of known devices once a minute in the background
      statusRefreshTimer = setInterval(() => {
        triggerBackgroundStatusRefresh();
      }, STATUS_REFRESH_INTERVAL_MS);
      if (typeof statusRefreshTimer.unref === 'function') {
        statusRefreshTimer.unref();
      }
      // Also run one quick status refresh shortly after boot so persisted cache catches up immediately
      const bootPoll = setTimeout(() => {
        triggerBackgroundStatusRefresh();
      }, 8000);
      if (typeof bootPoll.unref === 'function') {
        bootPoll.unref();
      }
    }
  }

  function stopScheduler() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (statusRefreshTimer) {
      clearInterval(statusRefreshTimer);
      statusRefreshTimer = null;
    }
    goveeService.close();
  }

  async function runSingleDeviceCommand(subcommand, host, extraArgs = []) {
    const validHost = assertPrivateLanIpv4(host);
    const response = await runHelper([subcommand, validHost, ...extraArgs]);
    const normalized = normalizeDevice(response.device);
    if (!normalized) {
      throw new TapoError('Smart home helper returned invalid device data', 502);
    }
    upsertCachedDevice(normalized);
    return normalized;
  }

  async function getDeviceStatus(host) {
    const validHost = assertPrivateLanIpv4(host);
    if (goveeService.hasHost(validHost)) {
      return goveeService.getDeviceStatus(validHost);
    }
    return runSingleDeviceCommand('status', validHost);
  }

  async function turnOn(host) {
    const validHost = assertPrivateLanIpv4(host);
    if (goveeService.hasHost(validHost)) {
      return goveeService.turnOn(validHost);
    }
    return runSingleDeviceCommand('on', validHost);
  }

  async function turnOff(host) {
    const validHost = assertPrivateLanIpv4(host);
    if (goveeService.hasHost(validHost)) {
      return goveeService.turnOff(validHost);
    }
    return runSingleDeviceCommand('off', validHost);
  }

  async function toggle(host) {
    const validHost = assertPrivateLanIpv4(host);
    if (goveeService.hasHost(validHost)) {
      return goveeService.toggle(validHost);
    }
    return runSingleDeviceCommand('toggle', validHost);
  }

  async function setLight(host, payload) {
    const validHost = assertPrivateLanIpv4(host);
    const validatedPayload = validateLightPayload(payload);
    if (goveeService.hasHost(validHost)) {
      return goveeService.setLight(validHost, validatedPayload);
    }
    return runSingleDeviceCommand('light', validHost, [JSON.stringify(validatedPayload)]);
  }

  async function allOff(hosts) {
    let targetHosts;
    if (hosts === undefined) {
      targetHosts = getCachedDevices()
        .filter((d) => d.isOn)
        .map((d) => d.host);
    } else {
      if (!Array.isArray(hosts)) {
        throw new TapoError('hosts must be an array of private LAN IPv4 addresses', 400);
      }
      if (hosts.length > MAX_ALL_OFF_TARGETS) {
        throw new TapoError(`Too many hosts (max ${MAX_ALL_OFF_TARGETS})`, 400);
      }
      const seen = new Set();
      targetHosts = [];
      for (const h of hosts) {
        const valid = assertPrivateLanIpv4(h);
        if (!seen.has(valid)) {
          seen.add(valid);
          targetHosts.push(valid);
        }
      }
    }

    if (targetHosts.length === 0) {
      return {
        results: [],
        devices: getCachedDevices(),
      };
    }

    const goveeHosts = targetHosts.filter((h) => goveeService.hasHost(h));
    const tapoHosts = targetHosts.filter((h) => !goveeService.hasHost(h));

    const results = [];

    const [goveeSettled, tapoResponse] = await Promise.all([
      Promise.allSettled(goveeHosts.map((h) => goveeService.turnOff(h))),
      tapoHosts.length > 0 ? runHelper(['all-off', ...tapoHosts]) : Promise.resolve({ results: [] }),
    ]);

    goveeSettled.forEach((outcome, i) => {
      const host = goveeHosts[i];
      if (outcome.status === 'fulfilled') {
        results.push({ host, ok: true, device: outcome.value });
      } else {
        results.push({
          host,
          ok: false,
          error: outcome.reason?.message || 'Failed to turn off Govee device',
        });
      }
    });

    const rawResults = Array.isArray(tapoResponse.results) ? tapoResponse.results : [];
    for (const entry of rawResults) {
      if (entry && entry.ok === true && entry.device) {
        const normalized = normalizeDevice(entry.device);
        if (normalized) {
          upsertCachedDevice(normalized);
          results.push({ host: normalized.host, ok: true, device: normalized });
          continue;
        }
      }
      results.push({
        host: typeof entry?.host === 'string' ? entry.host : '',
        ok: false,
        error: typeof entry?.error === 'string' ? entry.error : 'Failed to turn off device',
      });
    }

    return {
      results,
      devices: getCachedDevices(),
    };
  }

  async function setMany(hosts, on) {
    if (!on) {
      return allOff(hosts);
    }
    if (!Array.isArray(hosts)) {
      throw new TapoError('hosts must be an array of private LAN IPv4 addresses', 400);
    }
    if (hosts.length > MAX_ALL_OFF_TARGETS) {
      throw new TapoError(`Too many hosts (max ${MAX_ALL_OFF_TARGETS})`, 400);
    }
    const seen = new Set();
    const targetHosts = [];
    for (const h of hosts) {
      const valid = assertPrivateLanIpv4(h);
      if (!seen.has(valid)) {
        seen.add(valid);
        targetHosts.push(valid);
      }
    }
    if (targetHosts.length === 0) {
      return { results: [], devices: getCachedDevices() };
    }

    const settled = await Promise.allSettled(targetHosts.map((h) => turnOn(h)));
    const results = settled.map((outcome, i) => {
      const host = targetHosts[i];
      if (outcome.status === 'fulfilled') {
        return { host, ok: true, device: outcome.value };
      }
      return {
        host,
        ok: false,
        error: outcome.reason?.message || 'Failed to turn on device',
      };
    });

    return {
      results,
      devices: getCachedDevices(),
    };
  }

  return {
    isConfigured,
    getDevices,
    discover,
    discoverGovee: (opts) => goveeService.discover(opts),
    refreshStatuses,
    getDeviceStatus,
    turnOn,
    turnOff,
    toggle,
    setLight,
    allOff,
    setMany,
    startScheduler,
    stopScheduler,
  };
}

export default createTapoService;
