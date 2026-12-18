import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { DATA_DIR, ensureDataDir } from '../db.js';
import { PhotosError } from '../photos.js';

const TOKEN_FILE = path.join(DATA_DIR, '.drop_token');
const DROP_TTL_MS = 3 * 60 * 1000; // 3 minutes live popup window
const MAX_RECENT_DROPS = 10;

const SPOTIFY_URL_RE =
  /https?:\/\/open\.spotify\.com\/(?:intl-[a-z0-9-]+\/)?(track|album|playlist)\/([A-Za-z0-9]{10,64})(?:[^\s]*)?/i;
const SPOTIFY_URI_RE = /\bspotify:(track|album|playlist):([A-Za-z0-9]{10,64})\b/i;
const HTTP_URL_RE = /https?:\/\/[^\s<>"'`]+/i;

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function loadOrCreateDropToken(tokenPath = TOKEN_FILE) {
  if (path.dirname(tokenPath) === DATA_DIR) {
    ensureDataDir();
  } else {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  }
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    // Generate below
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    // Best effort
  }
  return token;
}

function writeNewDropToken(tokenPath = TOKEN_FILE) {
  if (path.dirname(tokenPath) === DATA_DIR) {
    ensureDataDir();
  } else {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  }
  const token = crypto.randomBytes(24).toString('hex');
  const tmpPath = `${tokenPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${token}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, tokenPath);
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    // Best effort
  }
  return token;
}

function cleanStr(val, maxLen = 200) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function parseSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const match = HTTP_URL_RE.exec(raw.trim());
  if (!match) return null;
  // Strip trailing sentence punctuation
  const candidate = match[0].replace(/[),.;!?]+$/, '');
  if (candidate.length > 1024) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return {
    url: parsed.toString(),
    host: parsed.hostname.replace(/^www\./i, ''),
  };
}

function extractSpotifyMatch(raw) {
  if (typeof raw !== 'string') return null;
  const urlMatch = SPOTIFY_URL_RE.exec(raw);
  if (urlMatch) {
    return {
      raw: urlMatch[0],
      itemType: urlMatch[1].toLowerCase(),
      id: urlMatch[2],
      uri: `spotify:${urlMatch[1].toLowerCase()}:${urlMatch[2]}`,
    };
  }
  const uriMatch = SPOTIFY_URI_RE.exec(raw);
  if (uriMatch) {
    return {
      raw: uriMatch[0],
      itemType: uriMatch[1].toLowerCase(),
      id: uriMatch[2],
      uri: `spotify:${uriMatch[1].toLowerCase()}:${uriMatch[2]}`,
    };
  }
  return null;
}

export function createDropRouter({
  spotifyService,
  photosService,
  deviceService,
  requireAuth,
  requireParent,
  requireCsrf,
  tokenPath = TOKEN_FILE,
} = {}) {
  const router = express.Router();
  const dropJsonParser = express.json({ limit: '10mb', strict: true });

  let dropToken = loadOrCreateDropToken(tokenPath);
  let dropSeq = 0;
  let latestDrop = null;
  const recentDrops = [];

  function recordDrop(payload) {
    dropSeq += 1;
    const now = Date.now();
    const drop = {
      seq: dropSeq,
      ...payload,
      createdAt: now,
      expiresAt: now + DROP_TTL_MS,
    };
    latestDrop = drop;
    recentDrops.unshift({
      seq: drop.seq,
      type: drop.type,
      title: drop.title || drop.text || drop.host || 'Shared item',
      sender: drop.sender,
      target: drop.target,
      createdAt: drop.createdAt,
    });
    if (recentDrops.length > MAX_RECENT_DROPS) {
      recentDrops.length = MAX_RECENT_DROPS;
    }
    return drop;
  }

  function getLatestDrop() {
    if (!latestDrop) return null;
    if (Date.now() > latestDrop.expiresAt) return null;
    return latestDrop;
  }

  function hasValidDropToken(req) {
    const provided = req.get('x-drop-token') || '';
    return safeTokenEqual(provided.trim(), dropToken);
  }

  // POST /api/drop — Accept NFC Shortcut drop (X-Drop-Token) OR in-app session+CSRF drop
  router.post('/', dropJsonParser, async (req, res) => {
    const tokenOk = hasValidDropToken(req);
    if (!tokenOk) {
      if (!req.session) {
        return res.status(401).json({ error: 'Valid X-Drop-Token or Hub login required' });
      }
      // Verify CSRF when called from a browser session
      let csrfPassed = false;
      requireCsrf(req, res, () => {
        csrfPassed = true;
      });
      if (!csrfPassed) return;
    }

    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const sender = cleanStr(body.sender, 40) || 'iPhone';
      const target = cleanStr(body.target || body.device, 64) || 'all';
      const rawContent = typeof body.content === 'string' ? body.content.trim() : '';
      const rawCaption = cleanStr(body.title || body.caption, 120);

      // 1. Photo Drop (base64 dataUrl, photoBase64, or data:image/... inside content)
      const photoDataUrl =
        typeof body.photoDataUrl === 'string' && body.photoDataUrl.trim()
          ? body.photoDataUrl.trim()
          : typeof body.imageDataUrl === 'string' && body.imageDataUrl.trim()
            ? body.imageDataUrl.trim()
            : rawContent.startsWith('data:image/')
              ? rawContent
              : '';
      const photoBase64 =
        typeof body.photoBase64 === 'string' && body.photoBase64.trim()
          ? body.photoBase64.trim()
          : typeof body.imageBase64 === 'string' && body.imageBase64.trim()
            ? body.imageBase64.trim()
            : '';

      if (photoDataUrl || photoBase64) {
        if (!photosService || typeof photosService.uploadLocalPhoto !== 'function') {
          return res.status(503).json({ error: 'Photos service unavailable' });
        }
        const saved = photosService.uploadLocalPhoto({
          dataUrl: photoDataUrl || undefined,
          dataBase64: photoBase64 || undefined,
          mimeType: typeof body.mimeType === 'string' ? body.mimeType.trim() : undefined,
        });
        const drop = recordDrop({
          type: 'photo',
          photoId: saved.id,
          photoUrl: saved.url || `/api/photos/local/${saved.id}`,
          title: rawCaption || 'New Screensaver Photo',
          sender,
          target,
        });
        return res.status(201).json({ ok: true, drop });
      }

      if (!rawContent) {
        return res.status(400).json({
          error: 'Nothing to share — copy a Spotify link, web URL, note, or select a photo first.',
        });
      }

      // 2. Spotify Link / URI Drop
      const spMatch = extractSpotifyMatch(rawContent);
      if (spMatch) {
        let title =
          rawCaption ||
          (spMatch.itemType === 'album'
            ? 'Spotify Album'
            : spMatch.itemType === 'playlist'
              ? 'Spotify Playlist'
              : 'Spotify Track');
        let artist = '';
        let artProxyUrl = '';
        let trackCount = null;

        if (spotifyService && typeof spotifyService.search === 'function') {
          try {
            const found = await spotifyService.search(spMatch.raw, 1);
            const bucket =
              spMatch.itemType === 'album'
                ? found.albums?.[0]
                : spMatch.itemType === 'playlist'
                  ? found.playlists?.[0]
                  : found.tracks?.[0];
            if (bucket) {
              title = bucket.name || bucket.title || title;
              artist = bucket.artist || bucket.owner || '';
              artProxyUrl = bucket.artProxyUrl || '';
              trackCount = bucket.trackCount ?? null;
            }
          } catch {
            // Fall back cleanly to canonical URI + generic title
          }
        }

        const drop = recordDrop({
          type: 'spotify',
          uri: spMatch.uri,
          itemType: spMatch.itemType,
          title: cleanStr(title, 140),
          artist: cleanStr(artist, 120),
          artProxyUrl,
          trackCount,
          sender,
          target,
        });
        return res.status(201).json({ ok: true, drop });
      }

      // 3. Web Link Drop (strict http/https only)
      const safeLink = parseSafeHttpUrl(rawContent);
      if (safeLink) {
        const extraText = cleanStr(rawContent.replace(HTTP_URL_RE, '').trim(), 140);
        const drop = recordDrop({
          type: 'link',
          url: safeLink.url,
          host: safeLink.host,
          title: rawCaption || extraText || safeLink.host,
          sender,
          target,
        });
        return res.status(201).json({ ok: true, drop });
      }

      // 4. Plain Text Note / List Item Drop
      const noteText = cleanStr(rawContent, 500);
      if (!noteText) {
        return res.status(400).json({ error: 'Content cannot be empty' });
      }
      const drop = recordDrop({
        type: 'note',
        text: noteText,
        title: rawCaption || noteText.slice(0, 60),
        sender,
        target,
      });
      return res.status(201).json({ ok: true, drop });
    } catch (err) {
      if (err instanceof PhotosError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(500).json({ error: err?.message || 'Unable to process Quick Drop' });
    }
  });

  // GET /api/drop/latest — Latest active drop for authenticated clients
  router.get('/latest', requireAuth, (_req, res) => {
    return res.json({ drop: getLatestDrop() });
  });

  // GET /api/drop/targets — Non-sensitive list of wall tablets for Target Tablet dropdown
  router.get('/targets', requireAuth, (_req, res) => {
    const all = deviceService && typeof deviceService.listDevices === 'function'
      ? deviceService.listDevices()
      : [];
    const targets = all
      .filter((d) => !d.terminated && (d.deviceType === 'fire_tablet' || d.role === 'kiosk'))
      .map((d) => ({
        id: d.id,
        name: d.name,
        model: d.model || '',
      }));
    return res.json({ targets });
  });

  // GET /api/drop/config — Parent-only token + recent history for NFC / Shortcuts setup card
  router.get('/config', requireAuth, requireParent, (_req, res) => {
    return res.json({
      token: dropToken,
      recentDrops,
    });
  });

  // POST /api/drop/rotate-token — Parent-only token rotation
  router.post('/rotate-token', requireAuth, requireParent, requireCsrf, (_req, res) => {
    dropToken = writeNewDropToken(tokenPath);
    return res.json({
      ok: true,
      token: dropToken,
    });
  });

  router.getLatestDrop = getLatestDrop;
  return router;
}

export default createDropRouter;
