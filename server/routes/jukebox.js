import { Router } from 'express';
import { JUKEBOX_SKINS, getSettingsMap, withTransaction } from '../db.js';
import { SonosError } from '../sonos.js';

const SPOTIFY_URI_RE = /^spotify:(album|playlist|track):([A-Za-z0-9]{1,64})$/;
const ALLOWED_TYPES = new Set(['album', 'playlist', 'track']);
const MAX_JUKEBOX_ITEMS = 60;

function extractRawSpotifyArtUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  const trimmed = input.trim();
  if (trimmed.startsWith('/api/spotify/art?')) {
    try {
      const parsed = new URL(`http://local${trimmed}`);
      const inner = parsed.searchParams.get('url') || '';
      return inner.startsWith('https://') ? inner : '';
    } catch {
      return '';
    }
  }
  if (trimmed.startsWith('https://')) {
    return trimmed.slice(0, 1024);
  }
  return '';
}

function safeJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string').slice(0, 6) : [];
  } catch {
    return [];
  }
}

export function createJukeboxRouter(db, sonosService, spotifyService, options = {}) {
  const router = Router();
  const deviceService = options.deviceService || null;
  const onPrewarmArt = typeof options.onPrewarmArt === 'function' ? options.onPrewarmArt : null;
  const requireParent =
    typeof options.requireParent === 'function'
      ? options.requireParent
      : (req, res, next) => {
          if (!req.session) return res.status(401).json({ error: 'Authentication required' });
          if (req.session.role !== 'parent') return res.status(403).json({ error: 'Parent role required' });
          return next();
        };

  const stmtList = db.prepare(
    'SELECT id, title, artist, uri, item_type, art_url, track_count, preview_tracks_json, member_id, sort_order, created_at FROM jukebox_items ORDER BY sort_order ASC, id DESC'
  );
  const stmtGetById = db.prepare(
    'SELECT id, title, artist, uri, item_type, art_url, track_count, preview_tracks_json, member_id, sort_order, created_at FROM jukebox_items WHERE id = ?'
  );
  const stmtCount = db.prepare('SELECT COUNT(*) AS count FROM jukebox_items');
  const stmtDefaultFamilyMember = db.prepare(
    "SELECT id FROM members WHERE role = 'family' ORDER BY id ASC LIMIT 1"
  );
  const stmtCheckMember = db.prepare('SELECT id FROM members WHERE id = ?');
  const stmtUpsert = db.prepare(
    `INSERT INTO jukebox_items (title, artist, uri, item_type, art_url, track_count, preview_tracks_json, member_id, sort_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(uri, member_id) DO UPDATE SET
       title = excluded.title,
       artist = excluded.artist,
       item_type = excluded.item_type,
       art_url = CASE WHEN excluded.art_url != '' THEN excluded.art_url ELSE jukebox_items.art_url END,
       track_count = COALESCE(excluded.track_count, jukebox_items.track_count),
       preview_tracks_json = CASE WHEN excluded.preview_tracks_json != '[]' THEN excluded.preview_tracks_json ELSE jukebox_items.preview_tracks_json END`
  );
  const stmtUpdateMember = db.prepare('UPDATE jukebox_items SET member_id = ? WHERE id = ?');
  const stmtUpdateSortOrder = db.prepare('UPDATE jukebox_items SET sort_order = ? WHERE id = ?');
  const stmtDelete = db.prepare('DELETE FROM jukebox_items WHERE id = ?');

  let activeSession = null;
  let sessionSeq = 0;
  let shelfVersion = 1;

  // Pre-pin every persisted Jukebox shelf cover on startup so tablets never see 403 broken art after a Pi restart
  if (spotifyService && typeof spotifyService._registerArtUrl === 'function') {
    try {
      for (const row of stmtList.all()) {
        if (row.art_url) {
          spotifyService._registerArtUrl(row.art_url, { pin: true });
        }
      }
    } catch {
      // Ignore startup pre-pin errors
    }
  }

  function formatRow(row) {
    const rawArt = row.art_url || '';
    const artProxyUrl =
      rawArt && spotifyService && typeof spotifyService._registerArtUrl === 'function'
        ? spotifyService._registerArtUrl(rawArt, { pin: true })
        : null;
    return {
      id: Number(row.id),
      title: row.title,
      artist: row.artist || '',
      uri: row.uri,
      itemType: row.item_type || 'album',
      artProxyUrl,
      trackCount: row.track_count === null || row.track_count === undefined ? null : Number(row.track_count),
      previewTracks: safeJsonArray(row.preview_tracks_json),
      memberId: row.member_id === null || row.member_id === undefined ? null : Number(row.member_id),
      sortOrder: Number(row.sort_order || 0),
      createdAt: row.created_at,
    };
  }

  function resolveMemberId(raw) {
    if (raw !== undefined && raw !== null && raw !== '') {
      const parsed = Number.parseInt(String(raw), 10);
      if (Number.isInteger(parsed) && parsed > 0 && stmtCheckMember.get(parsed)) {
        return parsed;
      }
    }
    const fam = stmtDefaultFamilyMember.get();
    return fam ? Number(fam.id) : null;
  }

  // GET /api/jukebox — list all CDs on the Jukebox shelf
  router.get('/', (_req, res) => {
    const items = stmtList.all().map(formatRow);
    return res.json({ items, activeSession });
  });

  // POST /api/jukebox — add a Spotify album/playlist/track CD to any member's shelf (tablet & phone)
  router.post('/', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let uri = typeof body.uri === 'string' ? body.uri.trim() : '';
    let uriMatch = SPOTIFY_URI_RE.exec(uri);
    let title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : '';
    let artist = typeof body.artist === 'string' ? body.artist.trim().slice(0, 140) : '';
    let rawType = typeof body.itemType === 'string' ? body.itemType.trim().toLowerCase() : '';
    let rawArtUrl = extractRawSpotifyArtUrl(body.artProxyUrl || body.artUrl || '');
    let trackCount =
      Number.isInteger(Number(body.trackCount)) && Number(body.trackCount) > 0
        ? Math.min(5000, Number(body.trackCount))
        : null;
    let previewTracks = Array.isArray(body.previewTracks)
      ? body.previewTracks
          .filter((t) => typeof t === 'string' && t.trim())
          .map((t) => t.trim().slice(0, 100))
          .slice(0, 6)
      : [];

    // Fallback: if called from Sonos Now Playing without a Spotify URI or cover art, resolve cleanly via Spotify search
    if ((!uriMatch || !rawArtUrl) && spotifyService && (body.searchQuery || title || body.album)) {
      try {
        const preferAlbum = Boolean(body.preferAlbum && body.album);
        const query =
          typeof body.searchQuery === 'string' && body.searchQuery.trim()
            ? body.searchQuery.trim()
            : preferAlbum
              ? `${String(body.album || '').trim()} ${artist}`.trim()
              : `${title} ${artist}`.trim();
        if (query) {
          const found = await spotifyService.search(query, 5);
          const pick = preferAlbum
            ? found.albums?.[0] || found.tracks?.[0]
            : uriMatch?.[1] === 'album'
              ? found.albums?.[0]
              : found.tracks?.[0] || found.albums?.[0] || found.playlists?.[0];
          if (pick) {
            if (!uriMatch && pick.uri) {
              uri = pick.uri;
              uriMatch = SPOTIFY_URI_RE.exec(uri);
            }
            if (!title && pick.name) title = String(pick.name).slice(0, 140);
            if (!artist && (pick.artist || pick.owner)) artist = String(pick.artist || pick.owner).slice(0, 140);
            if (!rawArtUrl && pick.artProxyUrl) rawArtUrl = extractRawSpotifyArtUrl(pick.artProxyUrl);
            if (!trackCount && pick.trackCount) trackCount = Number(pick.trackCount) || null;
            if (previewTracks.length === 0 && Array.isArray(pick.previewTracks)) {
              previewTracks = pick.previewTracks.slice(0, 6);
            }
            if (!rawType && uriMatch) rawType = uriMatch[1];
          }
        }
      } catch {
        // Continue with any fields already provided
      }
    }

    if (!uriMatch) {
      return res.status(400).json({ error: 'Could not match a playable Spotify track, album, or playlist' });
    }
    if (!title) {
      return res.status(400).json({ error: 'CD title is required' });
    }

    const existingCount = Number(stmtCount.get()?.count || 0);
    if (existingCount >= MAX_JUKEBOX_ITEMS) {
      return res.status(400).json({ error: `Jukebox shelf limit reached (${MAX_JUKEBOX_ITEMS} CDs)` });
    }

    const itemType = ALLOWED_TYPES.has(rawType) ? rawType : uriMatch[1];
    const memberId = resolveMemberId(body.memberId);

    stmtUpsert.run(
      title,
      artist,
      uri,
      itemType,
      rawArtUrl,
      trackCount,
      JSON.stringify(previewTracks),
      memberId,
      existingCount,
      new Date().toISOString()
    );

    const items = stmtList.all().map(formatRow);
    shelfVersion += 1;
    return res.status(201).json({ items });
  });

  // POST /api/jukebox/reorder — reorder CDs on a shelf (tablet & phone)
  router.post('/reorder', (req, res) => {
    const rawIds = req.body?.orderedIds;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > MAX_JUKEBOX_ITEMS) {
      return res.status(400).json({ error: 'orderedIds must be a non-empty array of CD ids' });
    }
    const cleanIds = [];
    const seen = new Set();
    for (const raw of rawIds) {
      const id = Number.parseInt(String(raw), 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid CD id in orderedIds' });
      }
      if (!seen.has(id)) {
        seen.add(id);
        cleanIds.push(id);
      }
    }
    withTransaction(db, () => {
      cleanIds.forEach((id, idx) => {
        stmtUpdateSortOrder.run(idx, id);
      });
    });
    const items = stmtList.all().map(formatRow);
    shelfVersion += 1;
    return res.json({ ok: true, items });
  });

  // PATCH /api/jukebox/:id — move a CD to another family member's shelf (tablet & phone)
  router.patch('/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid CD id' });
    }
    const existing = stmtGetById.get(id);
    if (!existing) {
      return res.status(404).json({ error: 'CD not found' });
    }
    const nextMemberId = resolveMemberId(req.body?.memberId);
    try {
      stmtUpdateMember.run(nextMemberId, id);
    } catch {
      return res.status(409).json({ error: 'That CD is already on that family member’s shelf' });
    }
    const items = stmtList.all().map(formatRow);
    shelfVersion += 1;
    return res.json({ ok: true, items });
  });

  // DELETE /api/jukebox/:id — remove a CD from the shelf (tablet & phone)
  router.delete('/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid CD id' });
    }
    const info = stmtDelete.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'CD not found' });
    }
    const items = stmtList.all().map(formatRow);
    shelfVersion += 1;
    return res.json({ ok: true, items });
  });

  // POST /api/jukebox/skin — persist active Jukebox design/skin per-device (Fire tablet / phone)
  router.post('/skin', (req, res) => {
    const rawSkin = typeof req.body?.skin === 'string' ? req.body.skin.trim().toLowerCase() : '';
    if (!JUKEBOX_SKINS.includes(rawSkin)) {
      return res.status(400).json({ error: `skin must be one of: ${JUKEBOX_SKINS.join(', ')}` });
    }
    if (deviceService && req.session?.id) {
      deviceService.ensureWebDevice(req.session, req);
      deviceService.setDeviceJukeboxSkin(req.session.id, rawSkin);
      return res.json({ ok: true, jukeboxSkin: rawSkin, scope: 'device' });
    }
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('jukeboxSkin', rawSkin);
    return res.json({ ok: true, jukeboxSkin: rawSkin, scope: 'global' });
  });

  // POST /api/jukebox/:id/play — play a CD on Sonos (available on both tablet & phone)
  router.post('/:id/play', async (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid CD id' });
    }
    const row = stmtGetById.get(id);
    if (!row) {
      return res.status(404).json({ error: 'CD not found' });
    }
    if (!sonosService) {
      return res.status(503).json({ error: 'Sonos service unavailable' });
    }

    try {
      const settings = getSettingsMap(db);
      let roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
      if (!roomId) {
        const st = await sonosService.getSonosState(settings.defaultSonosRoom);
        const rooms = st.rooms || [];
        const defName = String(settings.defaultSonosRoom || 'Dining Room').toLowerCase();
        const match =
          rooms.find((r) => r.name.toLowerCase() === defName) || rooms[0];
        if (!match) {
          return res.status(503).json({ error: 'No Sonos speakers found' });
        }
        roomId = match.id;
      }

      const item = formatRow(row);
      // Eagerly pre-warm the AMOLED 256px circular cover in parallel with Sonos queueing
      if (onPrewarmArt && item.artProxyUrl) {
        onPrewarmArt(item.artProxyUrl, roomId);
      }
      const result = await sonosService.playSpotifyUri(roomId, item.uri, {
        title: item.title,
        artist: item.artist,
      });

      const resolvedRoomId = result.roomId || roomId;
      sessionSeq += 1;
      activeSession = {
        seq: sessionSeq,
        roomId: resolvedRoomId,
        item,
        startedAt: Date.now(),
      };

      return res.json({
        ok: true,
        roomId: resolvedRoomId,
        item,
        activeSession,
      });
    } catch (err) {
      if (err instanceof SonosError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(502).json({ error: err?.message || 'Unable to start CD playback on Sonos' });
    }
  });

  router.getActiveSession = () => activeSession;
  router.getShelfVersion = () => shelfVersion;
  router.setActiveRadioSession = (roomId) => {
    sessionSeq += 1;
    activeSession = {
      seq: sessionSeq,
      roomId: roomId || '',
      item: null,
      isRadio: true,
      startedAt: Date.now(),
    };
    return activeSession;
  };
  router.clearActiveSession = () => {
    activeSession = null;
  };

  return router;
}

export default createJukeboxRouter;
