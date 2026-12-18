import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './db.js';

const ALBUM_SETTING_KEY = 'googlePhotosAlbumUrl';
const GOOGLE_CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes
const ALBUM_FETCH_TIMEOUT_MS = 10_000; // 10 seconds
const IMAGE_FETCH_TIMEOUT_MS = 10_000; // 10 seconds
const MAX_ALBUM_HTML_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_ALBUM_REDIRECTS = 2;
const MAX_GOOGLE_PHOTOS = 200;
const MAX_GOOGLE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_LOCAL_IMAGE_BYTES = 6 * 1024 * 1024; // 6 MB decoded
const MAX_LOCAL_BASE64_CHARS = 8_500_000;
const MAX_LOCAL_PHOTOS = 60;

const ALLOWED_ALBUM_HOSTS = new Set(['photos.app.goo.gl', 'photos.google.com']);
const GOOGLE_IMAGE_HOST = 'lh3.googleusercontent.com';
const GOOGLE_PHOTO_BASE_RE = /^https:\/\/lh3\.googleusercontent\.com\/pw\/[A-Za-z0-9_-]{8,256}$/;
const LOCAL_PHOTO_ID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|png|webp|gif)$/;

const EXT_TO_MIME = Object.freeze({
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
});

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export class PhotosError extends Error {
  constructor(message, statusCode = 500, code = 'PHOTOS_ERROR') {
    super(message);
    this.name = 'PhotosError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isPrivateIpv4(ip) {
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
    return isPrivateIpv4(ip);
  }
  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIpv4(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo)) {
          return isPrivateIpv4(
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
    if (firstHextet === 0x0100) return true; // discard
    return false;
  }
  return true;
}

export function validateGooglePhotosAlbumUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new PhotosError('Album URL must be a string', 400, 'INVALID_ALBUM_URL');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed.length > 2048) {
    throw new PhotosError('Album URL is too long', 400, 'INVALID_ALBUM_URL');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PhotosError('Album URL is not a valid URL', 400, 'INVALID_ALBUM_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new PhotosError('Album URL must use https://', 400, 'INVALID_ALBUM_URL');
  }
  if (parsed.username || parsed.password) {
    throw new PhotosError('Album URL must not contain credentials', 400, 'INVALID_ALBUM_URL');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new PhotosError('Only standard HTTPS port 443 is allowed', 400, 'INVALID_ALBUM_URL');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_ALBUM_HOSTS.has(host)) {
    throw new PhotosError(
      'Album URL must be a Google Photos shared link (photos.app.goo.gl or photos.google.com/share/...)',
      400,
      'INVALID_ALBUM_HOST',
    );
  }

  if (host === 'photos.app.goo.gl') {
    if (!/^\/[A-Za-z0-9_-]{4,128}\/?$/.test(parsed.pathname)) {
      throw new PhotosError('Invalid photos.app.goo.gl album link', 400, 'INVALID_ALBUM_PATH');
    }
  } else if (host === 'photos.google.com') {
    if (!/^\/share\/[A-Za-z0-9_/-]{4,512}$/.test(parsed.pathname)) {
      throw new PhotosError(
        'Google Photos link must start with https://photos.google.com/share/...',
        400,
        'INVALID_ALBUM_PATH',
      );
    }
  }

  return parsed.toString();
}

export function extractGooglePhotosUrls(html, maxPhotos = MAX_GOOGLE_PHOTOS) {
  if (typeof html !== 'string' || html.length === 0) {
    return [];
  }
  const cap = Number.isInteger(maxPhotos) && maxPhotos > 0 ? Math.min(maxPhotos, MAX_GOOGLE_PHOTOS) : MAX_GOOGLE_PHOTOS;
  const seen = new Set();
  const urls = [];

  // Match both standard and JSON-escaped slashes (https:// or https:\/\/)
  const re =
    /https:(?:\\\/\\\/|\/\/)lh3\.googleusercontent\.com(?:\\\/|\/)pw(?:\\\/|\/)([A-Za-z0-9_-]{8,256})/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    const token = match[1];
    const baseUrl = `https://lh3.googleusercontent.com/pw/${token}`;
    if (!seen.has(baseUrl)) {
      seen.add(baseUrl);
      urls.push(baseUrl);
      if (urls.length >= cap) {
        break;
      }
    }
  }

  return urls;
}

export function detectImageMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // GIF: GIF87a or GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

export function isValidLocalPhotoId(id) {
  return typeof id === 'string' && LOCAL_PHOTO_ID_RE.test(id);
}

function shortHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 10);
}

async function resolvePublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isBlockedExternalIp(hostname)) {
      throw new PhotosError('Blocked destination IP address', 403, 'BLOCKED_HOST');
    }
    return { address: hostname, family: net.isIP(hostname) };
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new PhotosError('Unable to resolve remote host', 502, 'DNS_FAILED');
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new PhotosError('Unable to resolve remote host', 502, 'DNS_FAILED');
  }

  for (const rec of records) {
    if (isBlockedExternalIp(rec.address)) {
      throw new PhotosError('Remote host resolves to a restricted address', 403, 'BLOCKED_HOST');
    }
  }

  return records[0];
}

function httpsGetPinned(urlObj, resolved, { timeoutMs, maxBytes, accept, allowRedirects = false }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = https.request(
      {
        host: resolved.address,
        family: resolved.family,
        port: 443,
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'GET',
        servername: urlObj.hostname,
        timeout: Math.max(1000, timeoutMs),
        headers: {
          Host: urlObj.host,
          'User-Agent': 'Mozilla/5.0 (compatible; FamilyHub/1.0)',
          Accept: accept,
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode || 0;

        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (allowRedirects) {
            finish(null, { redirect: res.headers.location, status });
          } else {
            finish(new PhotosError('Unexpected redirect while fetching photo', 502, 'UNEXPECTED_REDIRECT'));
          }
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          finish(new PhotosError(`Remote server returned HTTP ${status}`, 502, 'UPSTREAM_HTTP_ERROR'));
          return;
        }

        const contentLength = Number.parseInt(res.headers['content-length'] || '', 10);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          res.destroy();
          finish(new PhotosError('Remote payload exceeds maximum size limit', 413, 'PAYLOAD_TOO_LARGE'));
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            finish(new PhotosError('Remote payload exceeds maximum size limit', 413, 'PAYLOAD_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          finish(null, {
            status,
            contentType: String(res.headers['content-type'] || '')
              .split(';')[0]
              .trim()
              .toLowerCase(),
            buffer: Buffer.concat(chunks),
          });
        });

        res.on('error', () => {
          finish(new PhotosError('Failed reading remote response', 502, 'UPSTREAM_READ_ERROR'));
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new PhotosError('Remote request timed out', 504, 'UPSTREAM_TIMEOUT'));
    });

    req.on('error', (err) => {
      if (err instanceof PhotosError) {
        finish(err);
      } else {
        finish(new PhotosError('Unable to reach remote server', 502, 'UPSTREAM_NETWORK_ERROR'));
      }
    });

    req.end();
  });
}

async function fetchGoogleAlbumHtmlDefault(rawAlbumUrl) {
  const deadline = Date.now() + ALBUM_FETCH_TIMEOUT_MS;
  let currentUrl = new URL(validateGooglePhotosAlbumUrl(rawAlbumUrl));

  for (let hop = 0; hop <= MAX_ALBUM_REDIRECTS; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new PhotosError('Google Photos album request timed out', 504, 'ALBUM_TIMEOUT');
    }

    const resolved = await resolvePublicHost(currentUrl.hostname);
    const result = await httpsGetPinned(currentUrl, resolved, {
      timeoutMs: remaining,
      maxBytes: MAX_ALBUM_HTML_BYTES,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      allowRedirects: true,
    });

    if (result.redirect) {
      if (hop === MAX_ALBUM_REDIRECTS) {
        throw new PhotosError('Too many redirects while loading Google Photos album', 502, 'TOO_MANY_REDIRECTS');
      }
      let nextUrl;
      try {
        nextUrl = new URL(result.redirect, currentUrl);
      } catch {
        throw new PhotosError('Invalid redirect from Google Photos', 502, 'INVALID_REDIRECT');
      }

      const nextHost = nextUrl.hostname.toLowerCase();
      if (
        nextUrl.protocol !== 'https:' ||
        nextUrl.username ||
        nextUrl.password ||
        (nextUrl.port && nextUrl.port !== '443') ||
        !ALLOWED_ALBUM_HOSTS.has(nextHost) ||
        (nextHost === 'photos.google.com' && !nextUrl.pathname.startsWith('/share/'))
      ) {
        throw new PhotosError(
          'Google Photos album redirected to an unsupported destination; make sure link sharing is enabled',
          502,
          'BLOCKED_REDIRECT_HOST',
        );
      }

      currentUrl = nextUrl;
      continue;
    }

    return result.buffer.toString('utf8');
  }

  throw new PhotosError('Unable to load Google Photos album', 502, 'ALBUM_FETCH_FAILED');
}

async function fetchGooglePhotoImageDefault(baseUrl) {
  if (typeof baseUrl !== 'string' || !GOOGLE_PHOTO_BASE_RE.test(baseUrl)) {
    throw new PhotosError('Invalid Google Photos image URL', 400, 'INVALID_IMAGE_URL');
  }

  const targetUrl = new URL(`${baseUrl}=w1920-h1200-no`);
  if (
    targetUrl.protocol !== 'https:' ||
    targetUrl.hostname.toLowerCase() !== GOOGLE_IMAGE_HOST ||
    targetUrl.username ||
    targetUrl.password ||
    (targetUrl.port && targetUrl.port !== '443')
  ) {
    throw new PhotosError('Invalid Google Photos image destination', 403, 'BLOCKED_IMAGE_HOST');
  }

  const resolved = await resolvePublicHost(GOOGLE_IMAGE_HOST);
  const result = await httpsGetPinned(targetUrl, resolved, {
    timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
    maxBytes: MAX_GOOGLE_IMAGE_BYTES,
    accept: 'image/jpeg, image/png, image/webp, image/gif',
    allowRedirects: false,
  });

  if (!ALLOWED_IMAGE_MIMES.has(result.contentType)) {
    throw new PhotosError('Unsupported Google Photos image type', 415, 'INVALID_IMAGE_MIME');
  }

  const detected = detectImageMagicBytes(result.buffer);
  if (!detected) {
    throw new PhotosError('Downloaded photo failed image validation', 415, 'INVALID_IMAGE_MAGIC');
  }

  return {
    buffer: result.buffer,
    contentType: detected.mimeType,
  };
}

function normalizeDeclaredMime(mime) {
  if (typeof mime !== 'string') return null;
  const lower = mime.trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(lower)) return null;
  return lower === 'image/jpg' ? 'image/jpeg' : lower;
}

export class PhotosService {
  constructor(db, options = {}) {
    if (!db || typeof db.prepare !== 'function') {
      throw new Error('PhotosService requires a valid SQLite database instance');
    }
    this.db = db;
    this.photosDir = options.photosDir || path.join(DATA_DIR, 'photos');
    this._fetchAlbumHtml =
      typeof options.fetchAlbumHtml === 'function'
        ? options.fetchAlbumHtml
        : fetchGoogleAlbumHtmlDefault;
    this._fetchGoogleImage =
      typeof options.fetchGoogleImage === 'function'
        ? options.fetchGoogleImage
        : fetchGooglePhotoImageDefault;

    this._stmtGetSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
    this._stmtSetSetting = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );

    this.googleUrls = [];
    this.googleFetchedAtMs = 0;
    this.lastSyncedAt = null;
    this.lastError = null;
    this._syncPromise = null;
  }

  _ensurePhotosDir() {
    if (path.dirname(this.photosDir) === DATA_DIR) {
      ensureDataDir();
    }
    fs.mkdirSync(this.photosDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.photosDir, 0o700);
    } catch {
      // Best effort on filesystems ignoring POSIX permissions.
    }
  }

  _resolveSafeLocalPath(id) {
    if (!isValidLocalPhotoId(id)) {
      throw new PhotosError('Invalid photo ID', 400, 'INVALID_PHOTO_ID');
    }
    const root = path.resolve(this.photosDir);
    const fullPath = path.resolve(root, id);
    if (!fullPath.startsWith(`${root}${path.sep}`)) {
      throw new PhotosError('Invalid photo path', 400, 'INVALID_PHOTO_PATH');
    }
    return fullPath;
  }

  getAlbumUrl() {
    const row = this._stmtGetSetting.get(ALBUM_SETTING_KEY);
    return typeof row?.value === 'string' ? row.value.trim() : '';
  }

  async setAlbumUrl(rawUrl) {
    const normalized = validateGooglePhotosAlbumUrl(rawUrl);
    this._stmtSetSetting.run(ALBUM_SETTING_KEY, normalized);

    this.googleUrls = [];
    this.googleFetchedAtMs = 0;
    this.lastSyncedAt = null;
    this.lastError = null;

    if (normalized) {
      await this.syncGoogleAlbum(true);
    }

    return this.listPhotos({ autoSync: false });
  }

  async syncGoogleAlbum(force = true) {
    const albumUrl = this.getAlbumUrl();
    if (!albumUrl) {
      this.googleUrls = [];
      this.googleFetchedAtMs = 0;
      this.lastSyncedAt = null;
      this.lastError = null;
      return this.listPhotos({ autoSync: false });
    }

    const now = Date.now();
    if (!force && this.googleFetchedAtMs > 0 && now - this.googleFetchedAtMs < GOOGLE_CACHE_TTL_MS) {
      return this.listPhotos({ autoSync: false });
    }

    if (this._syncPromise) {
      await this._syncPromise;
      return this.listPhotos({ autoSync: false });
    }

    this._syncPromise = (async () => {
      try {
        const html = await this._fetchAlbumHtml(albumUrl);
        const extracted = extractGooglePhotosUrls(html, MAX_GOOGLE_PHOTOS);
        this.googleUrls = extracted;
        this.googleFetchedAtMs = Date.now();
        this.lastSyncedAt = new Date(this.googleFetchedAtMs).toISOString();
        this.lastError =
          extracted.length === 0
            ? 'No photos found in this shared album; check that the link is public'
            : null;
      } catch (err) {
        this.lastError =
          err instanceof PhotosError ? err.message : 'Unable to sync Google Photos album';
        this.googleFetchedAtMs = Date.now();
      } finally {
        this._syncPromise = null;
      }
    })();

    await this._syncPromise;
    return this.listPhotos({ autoSync: false });
  }

  listLocalPhotos() {
    let entries;
    try {
      entries = fs.readdirSync(this.photosDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const root = path.resolve(this.photosDir);
    const items = [];
    for (const name of entries) {
      if (!isValidLocalPhotoId(name)) continue;
      const fullPath = path.resolve(root, name);
      if (!fullPath.startsWith(`${root}${path.sep}`)) continue;
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        items.push({
          id: name,
          url: `/api/photos/local/${encodeURIComponent(name)}`,
          source: 'local',
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Skip unreadable or vanished entries.
      }
    }

    items.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.id.localeCompare(b.id);
    });

    return items.map(({ id, url, source }) => ({ id, url, source }));
  }

  async listPhotos({ autoSync = true } = {}) {
    const albumUrl = this.getAlbumUrl();
    if (autoSync && albumUrl) {
      const isStale =
        this.googleFetchedAtMs === 0 || Date.now() - this.googleFetchedAtMs >= GOOGLE_CACHE_TTL_MS;
      if (isStale) {
        await this.syncGoogleAlbum(false);
      }
    }

    const googlePhotos = this.googleUrls.map((baseUrl, index) => ({
      id: `google-${index}`,
      url: `/api/photos/google/${index}?v=${shortHash(baseUrl)}`,
      source: 'google',
    }));

    const localPhotos = this.listLocalPhotos();

    return {
      albumUrl,
      googleCount: googlePhotos.length,
      localCount: localPhotos.length,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      photos: [...googlePhotos, ...localPhotos],
    };
  }

  async fetchGooglePhoto(rawIndex) {
    if (typeof rawIndex !== 'string' && typeof rawIndex !== 'number') {
      throw new PhotosError('Invalid photo index', 400, 'INVALID_INDEX');
    }
    const strIdx = String(rawIndex).trim();
    if (!/^\d{1,4}$/.test(strIdx)) {
      throw new PhotosError('Invalid photo index', 400, 'INVALID_INDEX');
    }
    const index = Number.parseInt(strIdx, 10);

    const albumUrl = this.getAlbumUrl();
    if (!albumUrl) {
      throw new PhotosError('No Google Photos album configured', 404, 'ALBUM_NOT_CONFIGURED');
    }

    if (
      this.googleUrls.length === 0 ||
      Date.now() - this.googleFetchedAtMs >= GOOGLE_CACHE_TTL_MS
    ) {
      await this.syncGoogleAlbum(false);
    }

    if (index < 0 || index >= this.googleUrls.length) {
      throw new PhotosError('Photo not found', 404, 'PHOTO_NOT_FOUND');
    }

    const baseUrl = this.googleUrls[index];
    return this._fetchGoogleImage(baseUrl);
  }

  uploadLocalPhoto({ dataUrl, mimeType, dataBase64 } = {}) {
    let declaredMime = null;
    let rawBase64 = null;

    if (typeof dataUrl === 'string' && dataUrl.length > 0) {
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx <= 0) {
        throw new PhotosError('Invalid image dataUrl', 400, 'INVALID_DATA_URL');
      }
      const header = dataUrl.slice(0, commaIdx);
      const headerMatch = header.match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64$/i);
      if (!headerMatch) {
        throw new PhotosError(
          'Only JPEG, PNG, WebP, and GIF images are supported',
          415,
          'UNSUPPORTED_IMAGE_TYPE',
        );
      }
      declaredMime = normalizeDeclaredMime(headerMatch[1]);
      rawBase64 = dataUrl.slice(commaIdx + 1);
    } else if (typeof mimeType === 'string' && typeof dataBase64 === 'string') {
      declaredMime = normalizeDeclaredMime(mimeType);
      if (!declaredMime) {
        throw new PhotosError(
          'Only JPEG, PNG, WebP, and GIF images are supported',
          415,
          'UNSUPPORTED_IMAGE_TYPE',
        );
      }
      rawBase64 = dataBase64;
    } else {
      throw new PhotosError('Provide dataUrl or mimeType + dataBase64', 400, 'MISSING_IMAGE_DATA');
    }

    const cleanedBase64 = rawBase64.replace(/\s+/g, '');
    if (cleanedBase64.length === 0) {
      throw new PhotosError('Image data is empty', 400, 'EMPTY_IMAGE_DATA');
    }
    if (cleanedBase64.length > MAX_LOCAL_BASE64_CHARS) {
      throw new PhotosError('Image exceeds 6MB size limit', 413, 'IMAGE_TOO_LARGE');
    }
    if (cleanedBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedBase64)) {
      throw new PhotosError('Invalid base64 image data', 400, 'INVALID_BASE64');
    }

    const buffer = Buffer.from(cleanedBase64, 'base64');
    if (buffer.length === 0) {
      throw new PhotosError('Image data is empty', 400, 'EMPTY_IMAGE_DATA');
    }
    if (buffer.length > MAX_LOCAL_IMAGE_BYTES) {
      throw new PhotosError('Image exceeds 6MB size limit', 413, 'IMAGE_TOO_LARGE');
    }

    const detected = detectImageMagicBytes(buffer);
    if (!detected) {
      throw new PhotosError(
        'File contents are not a valid JPEG, PNG, WebP, or GIF image',
        415,
        'INVALID_IMAGE_MAGIC',
      );
    }
    if (declaredMime && detected.mimeType !== declaredMime) {
      throw new PhotosError(
        'Image file contents do not match declared image type',
        415,
        'MIME_MAGIC_MISMATCH',
      );
    }

    this._ensurePhotosDir();
    const existing = this.listLocalPhotos();
    if (existing.length >= MAX_LOCAL_PHOTOS) {
      throw new PhotosError(
        `Maximum of ${MAX_LOCAL_PHOTOS} uploaded photos reached`,
        400,
        'MAX_LOCAL_PHOTOS',
      );
    }

    const id = `${crypto.randomUUID()}.${detected.ext}`;
    const targetPath = this._resolveSafeLocalPath(id);
    const tmpPath = path.join(path.resolve(this.photosDir), `.upload-${crypto.randomBytes(8).toString('hex')}.tmp`);

    try {
      fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort.
      }
      fs.renameSync(tmpPath, targetPath);
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // Best effort.
      }
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }

    return {
      id,
      url: `/api/photos/local/${encodeURIComponent(id)}`,
      source: 'local',
    };
  }

  readLocalPhoto(id) {
    const fullPath = this._resolveSafeLocalPath(id);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new PhotosError('Photo not found', 404, 'PHOTO_NOT_FOUND');
      }
      throw err;
    }
    if (!stat.isFile()) {
      throw new PhotosError('Photo not found', 404, 'PHOTO_NOT_FOUND');
    }
    if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
      throw new PhotosError('Photo exceeds size limit', 413, 'IMAGE_TOO_LARGE');
    }

    const ext = id.slice(id.lastIndexOf('.') + 1);
    const contentType = EXT_TO_MIME[ext];
    if (!contentType) {
      throw new PhotosError('Unsupported photo type', 415, 'UNSUPPORTED_IMAGE_TYPE');
    }

    const buffer = fs.readFileSync(fullPath);
    return { buffer, contentType };
  }

  deleteLocalPhoto(id) {
    const fullPath = this._resolveSafeLocalPath(id);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new PhotosError('Photo not found', 404, 'PHOTO_NOT_FOUND');
      }
      throw err;
    }
    if (!stat.isFile()) {
      throw new PhotosError('Photo not found', 404, 'PHOTO_NOT_FOUND');
    }
    fs.unlinkSync(fullPath);
    return { ok: true, deleted: id };
  }
}

export function createPhotosService(db, options = {}) {
  return new PhotosService(db, options);
}

export default createPhotosService;
