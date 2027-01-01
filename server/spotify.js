import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './db.js';
import {
  loadOrCreateMasterSecret,
  readEncryptedOrLegacyJson,
  writeEncryptedJsonAtomic,
} from './security.js';

const SPOTIFY_TOKEN_ENC_PURPOSE = 'family-hub-spotify-tokens-v1';

const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_ACCOUNTS_BASE = 'https://accounts.spotify.com';
const SPOTIFY_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
  'user-read-recently-played',
].join(' ');

const API_TIMEOUT_MS = 8_000;
const ART_TIMEOUT_MS = 8_000;
const MAX_ART_BYTES = 3 * 1024 * 1024; // 3 MB
const MAX_ALLOWED_ART_URLS = 500;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 20;

const ALLOWED_ART_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const IMAGE_CDN_HOST_RE = /^(?:[a-z0-9-]+\.)?(?:scdn\.co|spotifycdn\.com)$/i;
const SPOTIFY_ITEM_URI_RE = /^spotify:(track|album|playlist):[A-Za-z0-9]{1,64}$/;
const SPOTIFY_SHARE_URL_RE =
  /https?:\/\/open\.spotify\.com\/(?:intl-[a-z0-9-]+\/)?(track|album|playlist)\/([A-Za-z0-9]{10,64})/i;
const SPOTIFY_URI_EXTRACT_RE = /\bspotify:(track|album|playlist):([A-Za-z0-9]{10,64})\b/i;

function parseSpotifyUrlOrUri(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const urlMatch = SPOTIFY_SHARE_URL_RE.exec(s);
  if (urlMatch) {
    return { type: urlMatch[1].toLowerCase(), id: urlMatch[2] };
  }
  const uriMatch = SPOTIFY_URI_EXTRACT_RE.exec(s);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }
  return null;
}
const SEARCH_CACHE_TTL_MS = 60_000;
const PREVIEW_CACHE_TTL_MS = 10 * 60_000;
const PREVIEW_TIMEOUT_MS = 1_800;

export class SpotifyError extends Error {
  constructor(message, statusCode = 500, code = 'SPOTIFY_ERROR') {
    super(message);
    this.name = 'SpotifyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isBlockedExternalIpv4(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedExternalIp(address) {
  if (typeof address !== 'string' || address.length === 0) return true;
  const ip = address.toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) {
    return isBlockedExternalIpv4(ip);
  }
  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) return isBlockedExternalIpv4(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo)) {
          return isBlockedExternalIpv4(
            `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`,
          );
        }
      }
      return true;
    }
    const firstHextet = Number.parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // link-local
    if ((firstHextet & 0xff00) === 0xff00) return true; // multicast
    if (firstHextet === 0x0100) return true; // discard prefix
    return false;
  }
  return true;
}

export function isAllowedSpotifyArtHost(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) return false;
  const lower = hostname.toLowerCase();
  if (lower === 'scdn.co' || lower === 'spotifycdn.com') return false;
  return IMAGE_CDN_HOST_RE.test(lower);
}

export function validateSpotifyArtUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (!isAllowedSpotifyArtHost(parsed.hostname)) return null;
  return parsed;
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function base64UrlEncode(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function pickBestImageUrl(images) {
  if (!Array.isArray(images) || images.length === 0) return null;
  const valid = images.filter((img) => img && typeof img.url === 'string' && img.url.trim());
  if (valid.length === 0) return null;
  const medium = valid.find((img) => Number(img.width) >= 200 && Number(img.width) <= 400);
  return (medium || valid[0]).url;
}

function normalizeTokenData(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accessToken =
    typeof raw.access_token === 'string'
      ? raw.access_token
      : typeof raw.accessToken === 'string'
        ? raw.accessToken
        : '';
  const refreshToken =
    typeof raw.refresh_token === 'string'
      ? raw.refresh_token
      : typeof raw.refreshToken === 'string'
        ? raw.refreshToken
        : '';

  if (!accessToken && !refreshToken) return null;

  let expiresAt = 0;
  const rawExpires = raw.expires_at ?? raw.expiresAt;
  if (typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0) {
    // Support both epoch seconds and epoch milliseconds
    expiresAt = rawExpires < 1e12 ? rawExpires * 1000 : rawExpires;
  } else if (typeof rawExpires === 'string') {
    const parsed = Date.parse(rawExpires);
    if (Number.isFinite(parsed)) expiresAt = parsed;
  }

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: typeof raw.token_type === 'string' ? raw.token_type : 'Bearer',
    scope: typeof raw.scope === 'string' ? raw.scope : '',
    expires_at: expiresAt,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
  };
}

function downloadHttpsImage(urlObj) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: `${urlObj.pathname}${urlObj.search}`,
      method: 'GET',
      timeout: ART_TIMEOUT_MS,
      headers: {
        Accept: 'image/jpeg, image/png, image/webp, image/gif, image/avif',
        'User-Agent': 'FamilyHub/1.0',
        Connection: 'close',
      },
      lookup: (host, lookupOpts, cb) => {
        dns.lookup(host, { ...lookupOpts, all: true }, (err, records) => {
          if (err) return cb(err);
          if (!Array.isArray(records) || records.length === 0) {
            return cb(new SpotifyError('Artwork host resolution failed', 502, 'ART_DNS_FAILED'));
          }
          for (const rec of records) {
            if (isBlockedExternalIp(rec.address)) {
              return cb(new SpotifyError('Blocked artwork destination', 403, 'BLOCKED_ART_HOST'));
            }
          }
          if (lookupOpts && lookupOpts.all) {
            return cb(null, records);
          }
          return cb(null, records[0].address, records[0].family);
        });
      },
    };

    const req = https.request(options, (res) => {
      // Never follow redirects on proxied artwork
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new SpotifyError('Artwork unavailable', 404, 'ART_UNAVAILABLE'));
        return;
      }

      const rawContentType = String(res.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ALLOWED_ART_MIME_TYPES.has(rawContentType)) {
        res.resume();
        reject(new SpotifyError('Unsupported artwork type', 415, 'INVALID_ART_MIME'));
        return;
      }

      const declaredLength = Number.parseInt(res.headers['content-length'] || '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_ART_BYTES) {
        res.destroy();
        reject(new SpotifyError('Artwork too large', 413, 'ART_TOO_LARGE'));
        return;
      }

      const chunks = [];
      let total = 0;
      let aborted = false;

      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_ART_BYTES) {
          aborted = true;
          req.destroy();
          reject(new SpotifyError('Artwork too large', 413, 'ART_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        if (aborted) return;
        const buffer = Buffer.concat(chunks);
        const headText = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
        if (
          headText.startsWith('<svg') ||
          headText.startsWith('<?xml') ||
          headText.startsWith('<!doctype') ||
          headText.startsWith('<html') ||
          headText.startsWith('<script')
        ) {
          reject(new SpotifyError('Unsupported artwork content', 415, 'INVALID_ART_CONTENT'));
          return;
        }
        resolve({
          buffer,
          contentType: rawContentType === 'image/jpg' ? 'image/jpeg' : rawContentType,
        });
      });

      res.on('error', () => {
        if (aborted) return;
        reject(new SpotifyError('Artwork download failed', 502, 'ART_FETCH_ERROR'));
      });
    });

    req.on('timeout', () => {
      req.destroy(new SpotifyError('Artwork request timed out', 504, 'ART_TIMEOUT'));
    });

    req.on('error', (err) => {
      if (err instanceof SpotifyError) {
        reject(err);
      } else {
        reject(new SpotifyError('Artwork unavailable', 502, 'ART_FETCH_ERROR'));
      }
    });

    req.end();
  });
}

export class SpotifyService {
  constructor(options = {}) {
    this._clientId = options.clientId;
    this._clientSecret = options.clientSecret;
    this._redirectUri = options.redirectUri;
    this._integrationsConfig = options.integrationsConfig || null;
    this.tokenPath = options.tokenPath || path.join(DATA_DIR, 'spotify_tokens.json');
    this._masterSecret = loadOrCreateMasterSecret(path.dirname(this.tokenPath), options.masterSecret);
    this._fetch = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch;
    this._downloadArt =
      typeof options.downloadArt === 'function' ? options.downloadArt : downloadHttpsImage;

    this._cachedTokens = null;
    this._cachedTokenMtimeMs = -1;
    this._refreshPromise = null;
    this._clientCredToken = null;
    this._clientCredPromise = null;

    this.allowedArtUrls = new Set();
    this.pinnedArtUrls = new Set();
    this.pendingAuthStates = new Map();
    this._searchCache = new Map();
    this._previewCache = new Map();
    this._libraryCache = null;
  }

  getClientId() {
    if (this._clientId !== undefined) return typeof this._clientId === 'string' ? this._clientId.trim() : '';
    const cfg = this._integrationsConfig ? this._integrationsConfig.getSpotifyConfig() : null;
    const val = cfg?.clientId || process.env.SPOTIFY_CLIENT_ID;
    return typeof val === 'string' ? val.trim() : '';
  }

  getClientSecret() {
    if (this._clientSecret !== undefined) {
      return typeof this._clientSecret === 'string' ? this._clientSecret.trim() : '';
    }
    const cfg = this._integrationsConfig ? this._integrationsConfig.getSpotifyConfig() : null;
    const val = cfg?.clientSecret || process.env.SPOTIFY_CLIENT_SECRET;
    return typeof val === 'string' ? val.trim() : '';
  }

  getRedirectUri() {
    if (this._redirectUri !== undefined && String(this._redirectUri).trim()) {
      return String(this._redirectUri).trim();
    }
    const cfg = this._integrationsConfig ? this._integrationsConfig.getSpotifyConfig() : null;
    if (cfg?.redirectUri) {
      return cfg.redirectUri;
    }
    const val = process.env.SPOTIFY_REDIRECT_URI;
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
    const port = process.env.PORT || '3456';
    return `http://127.0.0.1:${port}/api/spotify/callback`;
  }

  _loadTokens() {
    try {
      const stat = fs.statSync(this.tokenPath);
      if (this._cachedTokens && stat.mtimeMs === this._cachedTokenMtimeMs) {
        return this._cachedTokens;
      }
      const rawObj = readEncryptedOrLegacyJson(
        this.tokenPath,
        this._masterSecret,
        SPOTIFY_TOKEN_ENC_PURPOSE,
        { migrateLegacy: true }
      );
      const parsed = normalizeTokenData(rawObj);
      this._cachedTokens = parsed;
      try {
        this._cachedTokenMtimeMs = fs.statSync(this.tokenPath).mtimeMs;
      } catch {
        this._cachedTokenMtimeMs = stat.mtimeMs;
      }
      return parsed;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._cachedTokens = null;
        this._cachedTokenMtimeMs = -1;
        return null;
      }
      return this._cachedTokens;
    }
  }

  _saveTokens(tokens) {
    const payload = {
      access_token: tokens.access_token || '',
      refresh_token: tokens.refresh_token || '',
      token_type: tokens.token_type || 'Bearer',
      scope: tokens.scope || '',
      expires_at: Number(tokens.expires_at) || 0,
      updated_at: new Date().toISOString(),
    };

    writeEncryptedJsonAtomic(
      this.tokenPath,
      payload,
      this._masterSecret,
      SPOTIFY_TOKEN_ENC_PURPOSE
    );

    this._cachedTokens = payload;
    try {
      this._cachedTokenMtimeMs = fs.statSync(this.tokenPath).mtimeMs;
    } catch {
      this._cachedTokenMtimeMs = Date.now();
    }
    return payload;
  }

  getStatus() {
    const configured = Boolean(this.getClientId());
    const tokens = this._loadTokens();
    const hasValidAccess = Boolean(
      tokens?.access_token && (!tokens.expires_at || tokens.expires_at > Date.now()),
    );
    const authenticated = Boolean(tokens?.refresh_token || hasValidAccess);
    const scopeSet = new Set(
      String(tokens?.scope || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const hasLibraryScope =
      authenticated &&
      scopeSet.has('playlist-read-private') &&
      scopeSet.has('user-library-read');
    return { configured, authenticated, hasLibraryScope };
  }

  _rememberAllowedArtUrl(canonicalUrl) {
    if (this.allowedArtUrls.has(canonicalUrl)) {
      this.allowedArtUrls.delete(canonicalUrl);
      this.allowedArtUrls.add(canonicalUrl);
      return;
    }
    this.allowedArtUrls.add(canonicalUrl);
    if (this.allowedArtUrls.size > MAX_ALLOWED_ART_URLS) {
      const oldest = this.allowedArtUrls.values().next().value;
      if (oldest) this.allowedArtUrls.delete(oldest);
    }
  }

  _registerArtUrl(rawUrl, { pin = false } = {}) {
    const parsed = validateSpotifyArtUrl(rawUrl);
    if (!parsed) return null;
    const canonical = parsed.toString();
    if (pin) {
      this.pinnedArtUrls.add(canonical);
    } else {
      this._rememberAllowedArtUrl(canonical);
    }
    return `/api/spotify/art?url=${encodeURIComponent(canonical)}`;
  }

  async _refreshAccessToken(refreshToken) {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId) {
      throw new SpotifyError('Spotify is not configured', 503, 'SPOTIFY_NOT_CONFIGURED');
    }
    if (!refreshToken) {
      throw new SpotifyError('Spotify is not authenticated', 401, 'SPOTIFY_NOT_AUTHENTICATED');
    }

    this._refreshPromise = (async () => {
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });

      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      };

      if (clientSecret) {
        const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
        headers.Authorization = `Basic ${basic}`;
      } else {
        form.set('client_id', clientId);
      }

      let response;
      try {
        response = await this._fetch(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
          method: 'POST',
          headers,
          body: form.toString(),
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
      } catch {
        throw new SpotifyError('Unable to reach Spotify token service', 502, 'SPOTIFY_NETWORK_ERROR');
      }

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (!response.ok || !data?.access_token) {
        const status = response.status === 400 || response.status === 401 ? 401 : 502;
        throw new SpotifyError(
          'Spotify session expired; please reconnect Spotify',
          status,
          'SPOTIFY_REFRESH_FAILED',
        );
      }

      const existing = this._loadTokens() || {};
      const expiresInSec = Number(data.expires_in) || 3600;
      const updated = this._saveTokens({
        access_token: data.access_token,
        refresh_token: data.refresh_token || refreshToken || existing.refresh_token || '',
        token_type: data.token_type || existing.token_type || 'Bearer',
        scope: data.scope || existing.scope || '',
        expires_at: Date.now() + expiresInSec * 1000,
      });

      return updated.access_token;
    })();

    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  async _getValidAccessToken(forceRefresh = false) {
    const tokens = this._loadTokens();
    if (!tokens) {
      throw new SpotifyError('Spotify is not authenticated', 401, 'SPOTIFY_NOT_AUTHENTICATED');
    }

    const now = Date.now();
    const isExpired =
      !tokens.access_token ||
      (tokens.expires_at > 0 && now >= tokens.expires_at - TOKEN_EXPIRY_SKEW_MS);

    if (!forceRefresh && !isExpired) {
      return tokens.access_token;
    }

    if (!tokens.refresh_token) {
      throw new SpotifyError(
        'Spotify access token expired and no refresh token is available',
        401,
        'SPOTIFY_NOT_AUTHENTICATED',
      );
    }

    return this._refreshAccessToken(tokens.refresh_token);
  }

  async _getClientCredentialsToken(forceRefresh = false) {
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) return null;

    const now = Date.now();
    if (
      !forceRefresh &&
      this._clientCredToken &&
      this._clientCredToken.accessToken &&
      now < this._clientCredToken.expiresAt - TOKEN_EXPIRY_SKEW_MS
    ) {
      return this._clientCredToken.accessToken;
    }

    if (this._clientCredPromise) {
      return this._clientCredPromise;
    }

    this._clientCredPromise = (async () => {
      const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
      let response;
      try {
        response = await this._fetch(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: 'grant_type=client_credentials',
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
      } catch {
        return null;
      }

      if (!response.ok) return null;
      let data = null;
      try {
        data = await response.json();
      } catch {
        return null;
      }
      if (!data?.access_token) return null;

      const expiresInSec = Number(data.expires_in) || 3600;
      this._clientCredToken = {
        accessToken: data.access_token,
        expiresAt: Date.now() + expiresInSec * 1000,
      };
      return data.access_token;
    })();

    try {
      return await this._clientCredPromise;
    } finally {
      this._clientCredPromise = null;
    }
  }

  async _fetchPreviewTracks(kind, id, token) {
    const cacheKey = `${kind}:${id}`;
    const now = Date.now();
    const cached = this._previewCache.get(cacheKey);
    if (cached && now - cached.at < PREVIEW_CACHE_TTL_MS) {
      return cached.tracks;
    }

    const endpoint =
      kind === 'playlist'
        ? `${SPOTIFY_API_BASE}/playlists/${encodeURIComponent(id)}/items?limit=4`
        : `${SPOTIFY_API_BASE}/albums/${encodeURIComponent(id)}/tracks?limit=4`;

    try {
      const res = await this._fetch(endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      });
      if (!res.ok) return [];
      const data = await res.json();
      const items = Array.isArray(data?.items) ? data.items : [];
      const titles = items
        .map((entry) =>
          kind === 'playlist' ? entry?.item?.name || entry?.track?.name : entry?.name,
        )
        .filter((name) => typeof name === 'string' && name.trim().length > 0)
        .map((name) => name.trim())
        .slice(0, 4);

      this._previewCache.set(cacheKey, { at: now, tracks: titles });
      if (this._previewCache.size > 300) {
        const oldest = this._previewCache.keys().next().value;
        if (oldest) this._previewCache.delete(oldest);
      }
      return titles;
    } catch {
      return [];
    }
  }

  async search(rawQuery, rawLimit = 10) {
    if (typeof rawQuery !== 'string') {
      throw new SpotifyError('Search query is required', 400, 'INVALID_QUERY');
    }
    const query = rawQuery.trim();
    if (query.length < 1 || query.length > 320) {
      throw new SpotifyError('Search query must be between 1 and 320 characters', 400, 'INVALID_QUERY');
    }

    let limit = 10;
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 15) {
        throw new SpotifyError('limit must be an integer between 1 and 15', 400, 'INVALID_LIMIT');
      }
      limit = parsedLimit;
    }

    const searchCacheKey = `${query.toLowerCase()}::${limit}`;
    const cachedSearch = this._searchCache.get(searchCacheKey);
    if (cachedSearch && Date.now() - cachedSearch.at < SEARCH_CACHE_TTL_MS) {
      return cachedSearch.result;
    }

    // Direct Spotify share link or URI (works even for official Spotify editorial playlists!)
    const directLink = parseSpotifyUrlOrUri(query);
    if (directLink) {
      const canonicalUrl = `https://open.spotify.com/${directLink.type}/${directLink.id}`;
      const canonicalUri = `spotify:${directLink.type}:${directLink.id}`;
      let oembed = null;
      try {
        const oRes = await this._fetch(
          `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          }
        );
        if (oRes.ok) {
          oembed = await oRes.json();
        }
      } catch {
        oembed = null;
      }

      if (!oembed || typeof oembed.title !== 'string' || !oembed.title.trim()) {
        throw new SpotifyError('Could not load that Spotify link — check the URL and try again', 404, 'SPOTIFY_LINK_NOT_FOUND');
      }

      const artProxyUrl = this._registerArtUrl(
        typeof oembed.thumbnail_url === 'string' ? oembed.thumbnail_url : ''
      );
      let previewTracks = [];
      try {
        let tok = null;
        try {
          tok = await this._getValidAccessToken(false);
        } catch {
          tok = await this._getClientCredentialsToken(false);
        }
        if (tok && (directLink.type === 'playlist' || directLink.type === 'album')) {
          previewTracks = await this._fetchPreviewTracks(directLink.type, directLink.id, tok);
        }
      } catch {
        previewTracks = [];
      }

      const entry =
        directLink.type === 'playlist'
          ? {
              id: directLink.id,
              uri: canonicalUri,
              name: oembed.title.trim(),
              owner: 'Spotify Playlist',
              trackCount: null,
              previewTracks,
              artProxyUrl,
            }
          : directLink.type === 'album'
            ? {
                id: directLink.id,
                uri: canonicalUri,
                name: oembed.title.trim(),
                artist: 'Spotify Album',
                trackCount: null,
                previewTracks,
                artProxyUrl,
              }
            : {
                uri: canonicalUri,
                name: oembed.title.trim(),
                artist: 'Spotify Track',
                album: '',
                durationMs: 0,
                artProxyUrl,
              };

      const directResult = {
        query,
        tracks: directLink.type === 'track' ? [entry] : [],
        albums: directLink.type === 'album' ? [entry] : [],
        playlists: directLink.type === 'playlist' ? [entry] : [],
      };
      this._searchCache.set(searchCacheKey, { at: Date.now(), result: directResult });
      return directResult;
    }

    const executeSearch = async (token, typeStr, reqLimit, reqOffset = 0) => {
      const params = new URLSearchParams({
        q: query,
        type: typeStr,
        limit: String(Math.min(10, reqLimit)),
      });
      if (reqOffset > 0) {
        params.set('offset', String(reqOffset));
      }
      let res;
      try {
        res = await this._fetch(`${SPOTIFY_API_BASE}/search?${params.toString()}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
      } catch {
        throw new SpotifyError('Unable to reach Spotify API', 502, 'SPOTIFY_NETWORK_ERROR');
      }
      return res;
    };

    let token = null;
    let usingClientCredentials = false;
    try {
      token = await this._getValidAccessToken(false);
    } catch (authErr) {
      const ccToken = await this._getClientCredentialsToken(false);
      if (ccToken) {
        token = ccToken;
        usingClientCredentials = true;
      } else {
        throw authErr;
      }
    }

    // Fetch tracks, albums & page 1 of playlists + page 2 of playlists (offset=10, limit=10) in parallel
    // so Spotify nulling editorial playlists still leaves plenty of real playlists
    let [response, playlistPage2Res] = await Promise.all([
      executeSearch(token, 'track,album,playlist', limit, 0),
      executeSearch(token, 'playlist', 10, 10).catch(() => null),
    ]);

    if (response.status === 401 && !usingClientCredentials) {
      const tokens = this._loadTokens();
      if (tokens?.refresh_token) {
        try {
          token = await this._getValidAccessToken(true);
          [response, playlistPage2Res] = await Promise.all([
            executeSearch(token, 'track,album,playlist', limit, 0),
            executeSearch(token, 'playlist', 10, 10).catch(() => null),
          ]);
        } catch {
          // Fall through to client credentials fallback below
        }
      }
    }

    // If user OAuth token is rejected with 403 (e.g. Spotify Developer Dashboard user allowlist)
    // or 401, fall back to Client Credentials for public catalogue search
    if (!usingClientCredentials && (response.status === 403 || response.status === 401)) {
      const ccToken = await this._getClientCredentialsToken(false);
      if (ccToken) {
        token = ccToken;
        usingClientCredentials = true;
        [response, playlistPage2Res] = await Promise.all([
          executeSearch(token, 'track,album,playlist', limit, 0),
          executeSearch(token, 'playlist', 10, 10).catch(() => null),
        ]);
      }
    } else if (usingClientCredentials && response.status === 401) {
      const ccToken = await this._getClientCredentialsToken(true);
      if (ccToken) {
        token = ccToken;
        [response, playlistPage2Res] = await Promise.all([
          executeSearch(token, 'track,album,playlist', limit, 0),
          executeSearch(token, 'playlist', 10, 10).catch(() => null),
        ]);
      }
    }

    if (response.status === 401) {
      throw new SpotifyError('Spotify authentication expired', 401, 'SPOTIFY_UNAUTHORIZED');
    }
    if (response.status === 403) {
      throw new SpotifyError(
        'Spotify denied search access (403): check your Spotify Developer Dashboard User Management',
        403,
        'SPOTIFY_FORBIDDEN',
      );
    }
    if (response.status === 429) {
      throw new SpotifyError('Spotify rate limit reached, please wait a moment', 429, 'SPOTIFY_RATE_LIMIT');
    }
    if (!response.ok) {
      throw new SpotifyError(`Spotify search failed (HTTP ${response.status})`, 502, 'SPOTIFY_SEARCH_FAILED');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new SpotifyError('Invalid response from Spotify API', 502, 'SPOTIFY_INVALID_RESPONSE');
    }

    let playlistPage2Data = null;
    if (playlistPage2Res && playlistPage2Res.ok) {
      try {
        playlistPage2Data = await playlistPage2Res.json();
      } catch {
        playlistPage2Data = null;
      }
    }

    const tracks = (Array.isArray(data?.tracks?.items) ? data.tracks.items : [])
      .filter((item) => item && typeof item.uri === 'string' && SPOTIFY_ITEM_URI_RE.test(item.uri))
      .map((item) => ({
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        artist: Array.isArray(item.artists)
          ? item.artists
              .map((a) => (typeof a?.name === 'string' ? a.name : ''))
              .filter(Boolean)
              .join(', ')
          : '',
        album: typeof item.album?.name === 'string' ? item.album.name : '',
        durationMs: Number.isFinite(Number(item.duration_ms)) ? Number(item.duration_ms) : 0,
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.album?.images)),
      }));

    const albums = (Array.isArray(data?.albums?.items) ? data.albums.items : [])
      .filter((item) => item && typeof item.uri === 'string' && SPOTIFY_ITEM_URI_RE.test(item.uri))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : item.uri.split(':')[2] || '',
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        artist: Array.isArray(item.artists)
          ? item.artists
              .map((a) => (typeof a?.name === 'string' ? a.name : ''))
              .filter(Boolean)
              .join(', ')
          : '',
        trackCount: Number.isFinite(Number(item.total_tracks)) ? Number(item.total_tracks) : null,
        previewTracks: [],
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.images)),
      }));

    const rawPlaylistItems = [
      ...(Array.isArray(data?.playlists?.items) ? data.playlists.items : []),
      ...(Array.isArray(playlistPage2Data?.playlists?.items) ? playlistPage2Data.playlists.items : []),
    ];
    const seenPlaylistUris = new Set();
    const playlists = rawPlaylistItems
      .filter((item) => {
        if (!item || typeof item.uri !== 'string' || !SPOTIFY_ITEM_URI_RE.test(item.uri)) return false;
        if (seenPlaylistUris.has(item.uri)) return false;
        seenPlaylistUris.add(item.uri);
        return true;
      })
      .slice(0, Math.max(limit, 12))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : item.uri.split(':')[2] || '',
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        owner:
          typeof item.owner?.display_name === 'string'
            ? item.owner.display_name
            : typeof item.owner?.id === 'string'
              ? item.owner.id
              : '',
        trackCount: Number.isFinite(Number(item.items?.total ?? item.tracks?.total))
          ? Number(item.items?.total ?? item.tracks?.total)
          : null,
        previewTracks: [],
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.images)),
      }));

    // Hydrate top playlist & album track previews in parallel (bounded 1.8s timeout, cached 10m)
    await Promise.all([
      ...playlists.slice(0, 6).map(async (pl) => {
        if (pl.id) {
          pl.previewTracks = await this._fetchPreviewTracks('playlist', pl.id, token);
        }
      }),
      ...albums.slice(0, 6).map(async (al) => {
        if (al.id) {
          al.previewTracks = await this._fetchPreviewTracks('album', al.id, token);
        }
      }),
    ]);

    const result = {
      query,
      tracks,
      albums,
      playlists,
    };

    this._searchCache.set(searchCacheKey, { at: Date.now(), result });
    if (this._searchCache.size > 60) {
      const oldest = this._searchCache.keys().next().value;
      if (oldest) this._searchCache.delete(oldest);
    }

    return result;
  }

  async getLibrary({ forceRefresh = false } = {}) {
    const status = this.getStatus();
    if (!status.authenticated) {
      return {
        authenticated: false,
        hasLibraryScope: false,
        playlists: [],
        albums: [],
        recent: [],
      };
    }
    if (!status.hasLibraryScope) {
      return {
        authenticated: true,
        hasLibraryScope: false,
        playlists: [],
        albums: [],
        recent: [],
      };
    }

    if (!forceRefresh && this._libraryCache && Date.now() - this._libraryCache.at < 120_000) {
      return this._libraryCache.data;
    }

    const fetchJson = async (token, endpoint) => {
      const res = await this._fetch(`${SPOTIFY_API_BASE}${endpoint}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (res.status === 401) {
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!res.ok) return null;
      try {
        return await res.json();
      } catch {
        return null;
      }
    };

    let token = await this._getValidAccessToken(false);
    let plData = null;
    let alData = null;
    let recData = null;

    const runAll = async (tok) =>
      Promise.all([
        fetchJson(tok, '/me/playlists?limit=30').catch((e) => {
          if (e?.status === 401) throw e;
          return null;
        }),
        fetchJson(tok, '/me/albums?limit=30').catch((e) => {
          if (e?.status === 401) throw e;
          return null;
        }),
        fetchJson(tok, '/me/player/recently-played?limit=20').catch((e) => {
          if (e?.status === 401) throw e;
          return null;
        }),
      ]);

    try {
      [plData, alData, recData] = await runAll(token);
    } catch (e) {
      if (e?.status === 401) {
        token = await this._getValidAccessToken(true);
        [plData, alData, recData] = await runAll(token);
      } else {
        throw new SpotifyError('Unable to load Spotify library', 502, 'SPOTIFY_LIBRARY_ERROR');
      }
    }

    const playlists = (Array.isArray(plData?.items) ? plData.items : [])
      .filter((item) => item && typeof item.uri === 'string' && SPOTIFY_ITEM_URI_RE.test(item.uri))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : item.uri.split(':')[2] || '',
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        owner:
          typeof item.owner?.display_name === 'string'
            ? item.owner.display_name
            : typeof item.owner?.id === 'string'
              ? item.owner.id
              : '',
        trackCount: Number.isFinite(Number(item.items?.total ?? item.tracks?.total))
          ? Number(item.items?.total ?? item.tracks?.total)
          : null,
        previewTracks: [],
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.images)),
      }));

    const albums = (Array.isArray(alData?.items) ? alData.items : [])
      .map((wrap) => wrap?.album)
      .filter((item) => item && typeof item.uri === 'string' && SPOTIFY_ITEM_URI_RE.test(item.uri))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : item.uri.split(':')[2] || '',
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        artist: Array.isArray(item.artists)
          ? item.artists
              .map((a) => (typeof a?.name === 'string' ? a.name : ''))
              .filter(Boolean)
              .join(', ')
          : '',
        trackCount: Number.isFinite(Number(item.total_tracks)) ? Number(item.total_tracks) : null,
        previewTracks: [],
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.images)),
      }));

    const seenRecent = new Set();
    const recent = [];
    for (const wrap of Array.isArray(recData?.items) ? recData.items : []) {
      const item = wrap?.track;
      if (!item || typeof item.uri !== 'string' || !SPOTIFY_ITEM_URI_RE.test(item.uri)) continue;
      if (seenRecent.has(item.uri)) continue;
      seenRecent.add(item.uri);
      recent.push({
        uri: item.uri,
        name: typeof item.name === 'string' ? item.name : '',
        artist: Array.isArray(item.artists)
          ? item.artists
              .map((a) => (typeof a?.name === 'string' ? a.name : ''))
              .filter(Boolean)
              .join(', ')
          : '',
        album: typeof item.album?.name === 'string' ? item.album.name : '',
        durationMs: Number.isFinite(Number(item.duration_ms)) ? Number(item.duration_ms) : 0,
        artProxyUrl: this._registerArtUrl(pickBestImageUrl(item.album?.images)),
      });
    }

    const result = {
      authenticated: true,
      hasLibraryScope: true,
      playlists,
      albums,
      recent,
    };
    this._libraryCache = { at: Date.now(), data: result };
    return result;
  }

  async fetchArt(rawUrl) {
    const parsed = validateSpotifyArtUrl(rawUrl);
    if (!parsed) {
      throw new SpotifyError('Artwork URL not allowed', 403, 'ART_URL_NOT_ALLOWED');
    }
    const canonical = parsed.toString();
    if (!this.pinnedArtUrls.has(canonical) && !this.allowedArtUrls.has(canonical)) {
      throw new SpotifyError('Artwork URL not allowed', 403, 'ART_URL_NOT_ALLOWED');
    }
    return this._downloadArt(parsed);
  }

  _prunePendingStates() {
    const now = Date.now();
    for (const [key, entry] of this.pendingAuthStates.entries()) {
      if (now - entry.createdAt > OAUTH_STATE_TTL_MS) {
        this.pendingAuthStates.delete(key);
      }
    }
    while (this.pendingAuthStates.size >= MAX_PENDING_STATES) {
      const oldestKey = this.pendingAuthStates.keys().next().value;
      if (!oldestKey) break;
      this.pendingAuthStates.delete(oldestKey);
    }
  }

  createAuthUrl() {
    const clientId = this.getClientId();
    if (!clientId) {
      throw new SpotifyError('SPOTIFY_CLIENT_ID is not configured', 503, 'SPOTIFY_NOT_CONFIGURED');
    }
    const redirectUri = this.getRedirectUri();
    this._prunePendingStates();

    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
    const codeChallenge = base64UrlEncode(
      crypto.createHash('sha256').update(codeVerifier).digest(),
    );

    this.pendingAuthStates.set(state, {
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    });

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: SPOTIFY_SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
    });

    return {
      url: `${SPOTIFY_ACCOUNTS_BASE}/authorize?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  async handleCallback({ code, state } = {}) {
    if (typeof code !== 'string' || code.trim().length === 0 || code.length > 2048) {
      throw new SpotifyError('Missing or invalid authorization code', 400, 'INVALID_OAUTH_CODE');
    }
    if (typeof state !== 'string' || !/^[0-9a-f]{48}$/i.test(state)) {
      throw new SpotifyError('Invalid OAuth state', 400, 'INVALID_OAUTH_STATE');
    }

    this._prunePendingStates();

    let matchedKey = null;
    for (const candidate of this.pendingAuthStates.keys()) {
      if (safeEqualStrings(candidate, state)) {
        matchedKey = candidate;
        break;
      }
    }

    if (!matchedKey) {
      throw new SpotifyError('OAuth state expired or unknown', 400, 'INVALID_OAUTH_STATE');
    }

    const pending = this.pendingAuthStates.get(matchedKey);
    this.pendingAuthStates.delete(matchedKey);

    if (Date.now() - pending.createdAt > OAUTH_STATE_TTL_MS) {
      throw new SpotifyError('OAuth state expired', 400, 'EXPIRED_OAUTH_STATE');
    }

    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId) {
      throw new SpotifyError('Spotify is not configured', 503, 'SPOTIFY_NOT_CONFIGURED');
    }

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: code.trim(),
      redirect_uri: pending.redirectUri,
      client_id: clientId,
      code_verifier: pending.codeVerifier,
    });

    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    if (clientSecret) {
      const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${basic}`;
    }

    let response;
    try {
      response = await this._fetch(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw new SpotifyError('Unable to reach Spotify token service', 502, 'SPOTIFY_NETWORK_ERROR');
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok || !data?.access_token) {
      throw new SpotifyError('Spotify token exchange failed', 502, 'SPOTIFY_TOKEN_EXCHANGE_FAILED');
    }

    const expiresInSec = Number(data.expires_in) || 3600;
    const existing = this._loadTokens() || {};
    this._saveTokens({
      access_token: data.access_token,
      refresh_token: data.refresh_token || existing.refresh_token || '',
      token_type: data.token_type || 'Bearer',
      scope: data.scope || SPOTIFY_SCOPES,
      expires_at: Date.now() + expiresInSec * 1000,
    });

    return { ok: true, authenticated: true };
  }
}

export function createSpotifyService(options = {}) {
  return new SpotifyService(options);
}

export default createSpotifyService;
