import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './db.js';

const STRICT_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const MAX_HOSTS = 32;
const MAX_CREDENTIAL_LEN = 512;
const ALLOWED_SERVICES = new Set(['sonos', 'spotify', 'tapo', 'google', 'gemini']);

export class IntegrationConfigError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'IntegrationConfigError';
    this.statusCode = statusCode;
  }
}

export function isStrictPrivateLanIpv4(ip) {
  if (typeof ip !== 'string' || !ip || ip !== ip.trim()) return false;
  const match = STRICT_IPV4_RE.exec(ip);
  if (!match) return false;
  const octets = [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseInt(match[4], 10),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function parseAndValidatePrivateIpList(rawInput, fieldName = 'IP addresses') {
  if (rawInput === undefined || rawInput === null || rawInput === '') {
    return [];
  }
  const items = Array.isArray(rawInput)
    ? rawInput
    : typeof rawInput === 'string'
      ? rawInput.split(/[\s,;]+/)
      : null;

  if (!items) {
    throw new IntegrationConfigError(`${fieldName} must be a list of private LAN IPv4 addresses`, 400);
  }

  const seen = new Set();
  const valid = [];
  for (const raw of items) {
    const candidate = String(raw || '').trim();
    if (!candidate) continue;
    if (!isStrictPrivateLanIpv4(candidate)) {
      throw new IntegrationConfigError(
        `Invalid ${fieldName} entry "${candidate}": must be a private LAN IPv4 address (10.x.x.x, 172.16-31.x.x, or 192.168.x.x)`,
        400
      );
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      valid.push(candidate);
      if (valid.length > MAX_HOSTS) {
        throw new IntegrationConfigError(`Too many ${fieldName} entries (max ${MAX_HOSTS})`, 400);
      }
    }
  }
  return valid;
}

export function validateHttpUrl(raw, fieldName = 'Redirect URI') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return '';
  }
  const s = String(raw).trim();
  if (s.length > MAX_CREDENTIAL_LEN) {
    throw new IntegrationConfigError(`${fieldName} is too long`, 400);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new IntegrationConfigError(`${fieldName} must be a valid http:// or https:// URL`, 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new IntegrationConfigError(`${fieldName} must start with http:// or https://`, 400);
  }
  return s;
}

export function maskEmailOrUser(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  const atIdx = s.indexOf('@');
  if (atIdx > 0) {
    const local = s.slice(0, atIdx);
    const domain = s.slice(atIdx + 1);
    const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
    return `${prefix}***@${domain}`;
  }
  if (s.length <= 3) return `${s[0]}***`;
  return `${s.slice(0, 2)}***${s.slice(-1)}`;
}

export function maskClientId(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}••••`;
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function loadMasterSecret(dataDir, explicitSecret) {
  if (typeof explicitSecret === 'string' && explicitSecret.trim().length >= 32) {
    return explicitSecret.trim();
  }
  const envSecret = process.env.SESSION_SECRET;
  if (typeof envSecret === 'string' && envSecret.trim().length >= 32) {
    return envSecret.trim();
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const secretPath = path.join(dataDir, '.session_secret');
  try {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err;
    }
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(secretPath, `${generated}\n`, { mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(secretPath, 0o600);
    } catch {
      // Best effort
    }
    return generated;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    throw err;
  }
}

function deriveEncryptionKey(masterSecret, saltBuf) {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(masterSecret, 'utf8'),
      saltBuf,
      Buffer.from('family-hub-integrations-config-v1', 'utf8'),
      32
    )
  );
}

function encryptObject(obj, masterSecret) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveEncryptionKey(masterSecret, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

function decryptObject(envelope, masterSecret) {
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    return {};
  }
  const salt = Buffer.from(String(envelope.salt || ''), 'base64');
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    return {};
  }
  const key = deriveEncryptionKey(masterSecret, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = JSON.parse(decrypted.toString('utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function sanitizeCredentialString(val, fieldName) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') {
    throw new IntegrationConfigError(`${fieldName} must be a string`, 400);
  }
  const trimmed = val.trim();
  if (trimmed.length > MAX_CREDENTIAL_LEN) {
    throw new IntegrationConfigError(`${fieldName} exceeds maximum length`, 400);
  }
  return trimmed;
}

export function createIntegrationsConfig(options = {}) {
  const dataDir = options.dataDir || DATA_DIR;
  if (dataDir === DATA_DIR) {
    ensureDataDir();
  } else {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  const filePath = options.filePath || path.join(dataDir, 'integrations.json');
  const getEnv = () => options.env || process.env;
  const masterSecret = loadMasterSecret(dataDir, options.masterSecret);

  let cache = null;
  let cachedMtimeMs = -1;

  function loadStored() {
    try {
      const stat = fs.statSync(filePath);
      if (cache && stat.mtimeMs === cachedMtimeMs) {
        return cache;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const envelope = JSON.parse(raw);
      cache = decryptObject(envelope, masterSecret);
      cachedMtimeMs = stat.mtimeMs;
      return cache;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        cache = {};
        cachedMtimeMs = -1;
        return cache;
      }
      // If file is corrupt or key rotated, return empty rather than crashing the server
      cache = {};
      cachedMtimeMs = -1;
      return cache;
    }
  }

  function saveStored(nextObj) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const envelope = encryptObject(nextObj, masterSecret);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best effort
    }
    try {
      cachedMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      cachedMtimeMs = Date.now();
    }
    cache = nextObj;
  }

  function getSonosConfig() {
    const stored = loadStored().sonos || {};
    const env = getEnv();
    const storedIps = Array.isArray(stored.seedIps)
      ? stored.seedIps.filter((ip) => isStrictPrivateLanIpv4(ip))
      : [];
    const envIps =
      typeof env.SONOS_SEED_IPS === 'string' && env.SONOS_SEED_IPS.trim()
        ? env.SONOS_SEED_IPS.split(',')
            .map((s) => s.trim())
            .filter((ip) => isStrictPrivateLanIpv4(ip))
        : [];
    const seedIps = storedIps.length > 0 ? storedIps : envIps;
    return {
      seedIps,
      source: storedIps.length > 0 ? 'ui' : envIps.length > 0 ? 'env' : 'auto',
    };
  }

  function getSpotifyConfig() {
    const stored = loadStored().spotify || {};
    const env = getEnv();
    const clientId = (stored.clientId || env.SPOTIFY_CLIENT_ID || '').trim();
    const clientSecret = (stored.clientSecret || env.SPOTIFY_CLIENT_SECRET || '').trim();
    const defaultPort = env.PORT || '3456';
    const defaultRedirect = `http://127.0.0.1:${defaultPort}/api/spotify/callback`;
    const redirectUri = (stored.redirectUri || env.SPOTIFY_REDIRECT_URI || defaultRedirect).trim();
    const source =
      stored.clientId || stored.clientSecret
        ? 'ui'
        : env.SPOTIFY_CLIENT_ID || env.SPOTIFY_CLIENT_SECRET
          ? 'env'
          : 'none';
    return {
      clientId,
      clientSecret,
      redirectUri,
      configured: Boolean(clientId && clientSecret),
      source,
    };
  }

  function getTapoConfig() {
    const stored = loadStored().tapo || {};
    const env = getEnv();
    const username = (stored.username || env.TAPO_USERNAME || '').trim();
    const password =
      typeof stored.password === 'string' && stored.password.length > 0
        ? stored.password
        : typeof env.TAPO_PASSWORD === 'string'
          ? env.TAPO_PASSWORD
          : '';
    const storedHosts = Array.isArray(stored.extraHosts)
      ? stored.extraHosts.filter((ip) => isStrictPrivateLanIpv4(ip))
      : [];
    const envHosts =
      typeof env.TAPO_EXTRA_HOSTS === 'string' && env.TAPO_EXTRA_HOSTS.trim()
        ? env.TAPO_EXTRA_HOSTS.split(',')
            .map((s) => s.trim())
            .filter((ip) => isStrictPrivateLanIpv4(ip))
        : [];
    const extraHosts = storedHosts.length > 0 ? storedHosts : envHosts;
    const source =
      stored.username || stored.password
        ? 'ui'
        : env.TAPO_USERNAME || env.TAPO_PASSWORD
          ? 'env'
          : 'none';
    return {
      username,
      password,
      extraHosts,
      configured: Boolean(username && password),
      source,
    };
  }

  function getGoogleConfig() {
    const stored = loadStored().google || {};
    const env = getEnv();
    const clientId = (stored.clientId || env.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = (stored.clientSecret || env.GOOGLE_CLIENT_SECRET || '').trim();
    const redirectUri = (stored.redirectUri || env.GOOGLE_REDIRECT_URI || 'http://127.0.0.1:8000/auth/google/callback').trim();
    const source =
      stored.clientId || stored.clientSecret
        ? 'ui'
        : env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_SECRET
          ? 'env'
          : 'none';
    return {
      clientId,
      clientSecret,
      redirectUri,
      configured: Boolean(clientId && clientSecret),
      source,
    };
  }

  function getGeminiConfig() {
    const stored = loadStored().gemini || {};
    const env = getEnv();
    const apiKey = (stored.apiKey || env.GEMINI_API_KEY || '').trim();
    const source = stored.apiKey ? 'ui' : env.GEMINI_API_KEY ? 'env' : 'none';
    return {
      apiKey,
      configured: Boolean(apiKey),
      source,
    };
  }

  function updateSonos({ seedIps } = {}) {
    const next = { ...loadStored() };
    const validated = parseAndValidatePrivateIpList(seedIps, 'Sonos speaker IP');
    next.sonos = { seedIps: validated };
    saveStored(next);
    return getSonosConfig();
  }

  function updateSpotify({ clientId, clientSecret, redirectUri } = {}) {
    const current = loadStored();
    const prev = current.spotify || {};
    const nextClientId =
      clientId !== undefined ? sanitizeCredentialString(clientId, 'Spotify Client ID') : prev.clientId || '';
    const nextClientSecret =
      clientSecret !== undefined && String(clientSecret).trim() !== ''
        ? sanitizeCredentialString(clientSecret, 'Spotify Client Secret')
        : prev.clientSecret || '';
    const nextRedirectUri =
      redirectUri !== undefined
        ? validateHttpUrl(redirectUri, 'Spotify Redirect URI')
        : prev.redirectUri || '';

    if (!nextClientId) {
      throw new IntegrationConfigError('Spotify Client ID is required', 400);
    }
    if (!nextClientSecret) {
      throw new IntegrationConfigError('Spotify Client Secret is required', 400);
    }

    const next = {
      ...current,
      spotify: {
        clientId: nextClientId,
        clientSecret: nextClientSecret,
        ...(nextRedirectUri ? { redirectUri: nextRedirectUri } : {}),
      },
    };
    saveStored(next);
    return getSpotifyConfig();
  }

  function updateTapo({ username, password, extraHosts } = {}) {
    const current = loadStored();
    const prev = current.tapo || {};
    const nextUsername =
      username !== undefined ? sanitizeCredentialString(username, 'Tapo Email') : prev.username || '';
    const nextPassword =
      typeof password === 'string' && password.length > 0
        ? password.length > MAX_CREDENTIAL_LEN
          ? (() => {
              throw new IntegrationConfigError('Tapo password exceeds maximum length', 400);
            })()
          : password
        : prev.password || '';
    const nextExtraHosts =
      extraHosts !== undefined
        ? parseAndValidatePrivateIpList(extraHosts, 'Tapo extra host IP')
        : Array.isArray(prev.extraHosts)
          ? prev.extraHosts
          : [];

    if (!nextUsername) {
      throw new IntegrationConfigError('Tapo/TP-Link account email is required', 400);
    }
    if (!nextPassword) {
      throw new IntegrationConfigError('Tapo/TP-Link password is required', 400);
    }

    const next = {
      ...current,
      tapo: {
        username: nextUsername,
        password: nextPassword,
        extraHosts: nextExtraHosts,
      },
    };
    saveStored(next);
    return getTapoConfig();
  }

  function updateGoogle({ clientId, clientSecret, redirectUri } = {}) {
    const current = loadStored();
    const prev = current.google || {};
    const nextClientId =
      clientId !== undefined ? sanitizeCredentialString(clientId, 'Google Client ID') : prev.clientId || '';
    const nextClientSecret =
      clientSecret !== undefined && String(clientSecret).trim() !== ''
        ? sanitizeCredentialString(clientSecret, 'Google Client Secret')
        : prev.clientSecret || '';
    const nextRedirectUri =
      redirectUri !== undefined
        ? validateHttpUrl(redirectUri, 'Google Redirect URI')
        : prev.redirectUri || '';

    if (!nextClientId) {
      throw new IntegrationConfigError('Google OAuth Client ID is required', 400);
    }
    if (!nextClientSecret) {
      throw new IntegrationConfigError('Google OAuth Client Secret is required', 400);
    }

    const next = {
      ...current,
      google: {
        clientId: nextClientId,
        clientSecret: nextClientSecret,
        ...(nextRedirectUri ? { redirectUri: nextRedirectUri } : {}),
      },
    };
    saveStored(next);
    return getGoogleConfig();
  }

  function updateGemini({ apiKey } = {}) {
    const current = loadStored();
    const cleaned = sanitizeCredentialString(apiKey, 'Gemini API key');
    if (!cleaned || cleaned.length < 10) {
      throw new IntegrationConfigError('Please enter a valid Gemini API key', 400);
    }
    const next = {
      ...current,
      gemini: { apiKey: cleaned },
    };
    saveStored(next);
    return getGeminiConfig();
  }

  function clearService(serviceName) {
    if (!ALLOWED_SERVICES.has(serviceName)) {
      throw new IntegrationConfigError(`Unknown integration: ${serviceName}`, 400);
    }
    const current = { ...loadStored() };
    delete current[serviceName];
    saveStored(current);
    return true;
  }

  function getPublicStatus() {
    const sonos = getSonosConfig();
    const spotify = getSpotifyConfig();
    const tapo = getTapoConfig();
    const google = getGoogleConfig();
    const gemini = getGeminiConfig();

    return {
      sonos: {
        seedIps: sonos.seedIps,
        source: sonos.source,
      },
      spotify: {
        credentialsConfigured: spotify.configured,
        clientIdMasked: maskClientId(spotify.clientId),
        hasClientSecret: Boolean(spotify.clientSecret),
        redirectUri: spotify.redirectUri,
        source: spotify.source,
      },
      tapo: {
        configured: tapo.configured,
        usernameMasked: maskEmailOrUser(tapo.username),
        hasPassword: Boolean(tapo.password),
        extraHosts: tapo.extraHosts,
        source: tapo.source,
      },
      google: {
        credentialsConfigured: google.configured,
        clientIdMasked: maskClientId(google.clientId),
        hasClientSecret: Boolean(google.clientSecret),
        redirectUri: google.redirectUri,
        source: google.source,
      },
      gemini: {
        configured: gemini.configured,
        hasApiKey: Boolean(gemini.apiKey),
        source: gemini.source,
      },
    };
  }

  return {
    filePath,
    getSonosConfig,
    getSpotifyConfig,
    getTapoConfig,
    getGoogleConfig,
    getGeminiConfig,
    updateSonos,
    updateSpotify,
    updateTapo,
    updateGoogle,
    updateGemini,
    clearService,
    getPublicStatus,
  };
}

export default createIntegrationsConfig;
