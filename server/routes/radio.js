import { Router } from 'express';

// Curated UK radio stations using verified Sonos Radio / TuneIn IDs + public stream fallbacks
const CURATED_UK_STATIONS = [
  {
    key: 'heart-london',
    name: 'Heart London',
    subtitle: '106.2 FM · Turn Up The Feel Good',
    tuneinId: 's2846',
    streamUrl: 'https://media-ssl.musicradio.com/HeartLondonMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s2846/images/logoq.png',
  },
  {
    key: 'heart-80s',
    name: 'Heart 80s',
    subtitle: 'DAB · Feel Good 80s',
    tuneinId: 's287414',
    streamUrl: 'https://media-ssl.musicradio.com/Heart80sMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s287414/images/logoq.png',
  },
  {
    key: 'heart-90s',
    name: 'Heart 90s',
    subtitle: 'DAB · Feel Good 90s',
    tuneinId: 's307978',
    streamUrl: 'https://media-ssl.musicradio.com/Heart90sMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s307978/images/logoq.png',
  },
  {
    key: 'heart-dance',
    name: 'Heart Dance',
    subtitle: 'DAB · Non-Stop Club Classics',
    tuneinId: 's307645',
    streamUrl: 'https://media-ssl.musicradio.com/HeartDanceMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s307645/images/logoq.png',
  },
  {
    key: 'absolute-radio',
    name: 'Absolute Radio',
    subtitle: '105.8 FM · Real Music Matters',
    tuneinId: 's16679',
    streamUrl: 'https://stream-al.planetradio.co.uk/absoluteradio.mp3',
    artUrl: 'https://cdn-profiles.tunein.com/s16679/images/logoq.png',
  },
  {
    key: 'capital-london',
    name: 'Capital London',
    subtitle: '95.8 FM · UK Hit Music',
    tuneinId: 's16608',
    streamUrl: 'https://media-ssl.musicradio.com/CapitalMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s16608/images/logoq.png',
  },
  {
    key: 'smooth-london',
    name: 'Smooth Radio London',
    subtitle: '102.2 FM · Always the Best Music',
    tuneinId: 's50459',
    streamUrl: 'https://media-ssl.musicradio.com/SmoothLondonMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s50459/images/logoq.png',
  },
  {
    key: 'classic-fm',
    name: 'Classic FM',
    subtitle: '100.9 FM · Classical Music',
    tuneinId: 's8439',
    streamUrl: 'https://media-ssl.musicradio.com/ClassicFMMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s8439/images/logoq.png',
  },
  {
    key: 'lbc-london',
    name: 'LBC London',
    subtitle: '97.3 FM · Leading Britain’s Conversation',
    tuneinId: 's42828',
    streamUrl: 'https://media-ssl.musicradio.com/LBCLondonMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s42828/images/logoq.png',
  },
  {
    key: 'radio-x-uk',
    name: 'Radio X UK',
    subtitle: '104.9 FM · Indie & Rock',
    tuneinId: 's17739',
    streamUrl: 'https://media-ssl.musicradio.com/RadioXUKMP3',
    artUrl: 'https://cdn-profiles.tunein.com/s17739/images/logoq.png',
  },
  {
    key: 'magic-radio',
    name: 'Magic Radio',
    subtitle: '105.4 FM · More of the Songs You Love',
    tuneinId: 's16604',
    streamUrl: 'https://stream-al.planetradio.co.uk/magic1054.mp3',
    artUrl: 'https://cdn-profiles.tunein.com/s16604/images/logoq.png',
  },
  {
    key: 'kiss-uk',
    name: 'KISS FM UK',
    subtitle: '100 FM · Non-Stop Beats',
    tuneinId: 's16605',
    streamUrl: 'https://stream-al.planetradio.co.uk/kissnational.mp3',
    artUrl: 'https://cdn-profiles.tunein.com/s16605/images/logoq.png',
  },
  {
    key: 'virgin-radio-uk',
    name: 'Virgin Radio UK',
    subtitle: 'DAB · Live Radio',
    tuneinId: 's268362',
    streamUrl: 'https://radio.virginradio.co.uk/stream',
    artUrl: 'https://cdn-profiles.tunein.com/s268362/images/logoq.png',
  },
];

function isRadioFavorite(fav) {
  const uri = String(fav?.uri || '').toLowerCase();
  const meta = String(fav?.metadata || '').toLowerCase();
  return (
    uri.startsWith('x-sonosapi-stream:') ||
    uri.startsWith('x-sonosapi-radio:') ||
    uri.startsWith('x-rincon-mp3radio:') ||
    uri.startsWith('hls-radio:') ||
    meta.includes('audiobroadcast')
  );
}

function extractTuneInId(uri) {
  const m = String(uri || '').match(/^x-sonosapi-stream:(s\d+)\b/i);
  return m ? m[1].toLowerCase() : '';
}

function isSafePublicHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (
      !h ||
      h === 'localhost' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h === '::1' ||
      h.startsWith('fe80:') ||
      h.startsWith('fc') ||
      h.startsWith('fd')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function searchRadioBrowser(query) {
  const mirrors = [
    'https://de1.api.radio-browser.info',
    'https://nl1.api.radio-browser.info',
  ];
  for (const base of mirrors) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const url = `${base}/json/stations/search?name=${encodeURIComponent(
        query
      )}&limit=16&hidebroken=true&order=clickcount&reverse=true`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'FamilyHubRadio/1.0' },
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const rows = await res.json();
      if (!Array.isArray(rows)) continue;
      const seen = new Set();
      const out = [];
      for (const r of rows) {
        const stream = String(r.url_resolved || r.url || '').trim();
        const name = String(r.name || '').trim();
        if (!name || !isSafePublicHttpUrl(stream)) continue;
        const dedupKey = `${name.toLowerCase()}::${stream}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const parts = [r.countrycode || r.country || '', r.bitrate ? `${r.bitrate} kbps` : ''].filter(Boolean);
        out.push({
          key: `rb:${r.stationuuid || out.length}`,
          name: name.slice(0, 80),
          subtitle: parts.join(' · ').slice(0, 80) || 'Internet Radio',
          streamUrl: stream,
          tuneinId: '',
          artUrl: isSafePublicHttpUrl(r.favicon) ? r.favicon : '',
          source: 'directory',
        });
        if (out.length >= 12) break;
      }
      return out;
    } catch {
      // Try next mirror
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

export function createRadioRouter(db, sonosService, options = {}) {
  const router = Router();
  const onRadioStarted = typeof options.onRadioStarted === 'function' ? options.onRadioStarted : null;

  const stmtListPresets = db.prepare(
    'SELECT id, name, subtitle, stream_url, tunein_id, art_url, sort_order, created_at FROM radio_presets ORDER BY sort_order ASC, id ASC'
  );
  const stmtInsertPreset = db.prepare(
    'INSERT INTO radio_presets (name, subtitle, stream_url, tunein_id, art_url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtDeletePreset = db.prepare('DELETE FROM radio_presets WHERE id = ?');
  const stmtNextSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM radio_presets');

  function listSavedPresets() {
    return stmtListPresets.all().map((r) => ({
      id: `preset:${r.id}`,
      presetId: r.id,
      name: r.name,
      subtitle: r.subtitle || 'Saved Station',
      streamUrl: r.stream_url || '',
      tuneinId: r.tunein_id || '',
      artUrl: r.art_url || '',
      source: 'preset',
      removable: true,
    }));
  }

  router.get('/stations', async (_req, res) => {
    try {
      let sonosFavorites = [];
      try {
        const allFavs = await sonosService.getFavorites(false);
        sonosFavorites = (allFavs || [])
          .filter(isRadioFavorite)
          .map((f) => ({
            id: `fav:${f.id}`,
            favoriteId: f.id,
            name: f.title,
            subtitle: 'Sonos Radio Favourite',
            uri: f.uri || '',
            tuneinId: extractTuneInId(f.uri),
            artProxyUrl: f.artProxyUrl || '',
            source: 'sonos',
            removable: false,
          }));
      } catch {
        sonosFavorites = [];
      }

      // Pin Heart London first if it exists among Sonos favourites
      sonosFavorites.sort((a, b) => {
        const aHeart = /heart\s*london/i.test(a.name) ? 0 : 1;
        const bHeart = /heart\s*london/i.test(b.name) ? 0 : 1;
        if (aHeart !== bHeart) return aHeart - bHeart;
        return a.name.localeCompare(b.name);
      });

      const savedPresets = listSavedPresets();
      const seenKeys = new Set();
      const stations = [];

      for (const st of [...sonosFavorites, ...savedPresets]) {
        const k = st.tuneinId
          ? `ti:${st.tuneinId}`
          : st.streamUrl
            ? `url:${st.streamUrl}`
            : `name:${st.name.toLowerCase()}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        stations.push(st);
      }

      // Always ensure Heart London is available at the top even if removed from Sonos Favourites
      if (!stations.some((s) => /heart\s*london/i.test(s.name) || s.tuneinId === 's2846')) {
        stations.unshift({
          id: 'curated:heart-london',
          ...CURATED_UK_STATIONS[0],
          source: 'curated',
          removable: false,
        });
      }

      return res.json({
        stations,
        suggested: CURATED_UK_STATIONS,
      });
    } catch (err) {
      return res.status(500).json({ error: err?.message || 'Could not load radio stations' });
    }
  });

  router.get('/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      return res.json({ results: CURATED_UK_STATIONS });
    }
    const lower = q.toLowerCase();
    const curatedMatches = CURATED_UK_STATIONS.filter(
      (s) => s.name.toLowerCase().includes(lower) || s.subtitle.toLowerCase().includes(lower)
    ).map((s) => ({ ...s, source: 'curated' }));

    const directoryMatches = await searchRadioBrowser(q);
    const seenNames = new Set(curatedMatches.map((s) => s.name.toLowerCase()));
    const merged = [
      ...curatedMatches,
      ...directoryMatches.filter((d) => !seenNames.has(d.name.toLowerCase())),
    ];
    return res.json({ results: merged.slice(0, 16) });
  });

  router.post('/play', async (req, res) => {
    try {
      const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
      const favoriteId = typeof req.body?.favoriteId === 'string' ? req.body.favoriteId.trim() : '';
      const tuneinId = typeof req.body?.tuneinId === 'string' ? req.body.tuneinId.trim() : '';
      const streamUrl = typeof req.body?.streamUrl === 'string' ? req.body.streamUrl.trim() : '';
      const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 100) : 'Live Radio';
      const artUrl = typeof req.body?.artUrl === 'string' ? req.body.artUrl.trim() : '';

      if (!roomId) {
        return res.status(400).json({ error: 'roomId is required' });
      }

      if (favoriteId) {
        const result = await sonosService.playFavorite(roomId, favoriteId);
        if (onRadioStarted) onRadioStarted({ roomId: result.roomId || roomId, name: result.title || name });
        return res.json({ ok: true, ...result });
      }

      // Prefer Sonos Radio / TuneIn when tuneinId is provided, fallback to direct streamUrl if Sonos rejects
      if (tuneinId && /^s\d{1,12}$/i.test(tuneinId)) {
        try {
          const result = await sonosService.playRadioStream(roomId, { title: name, tuneinId, artUrl });
          if (onRadioStarted) onRadioStarted({ roomId: result.roomId || roomId, name });
          return res.json({ ok: true, ...result });
        } catch (err) {
          if (!streamUrl) throw err;
        }
      }

      const result = await sonosService.playRadioStream(roomId, { title: name, streamUrl, artUrl });
      if (onRadioStarted) onRadioStarted({ roomId: result.roomId || roomId, name });
      return res.json({ ok: true, ...result });
    } catch (err) {
      const status = err?.statusCode || 502;
      return res.status(status).json({ error: err?.message || 'Could not start radio station' });
    }
  });

  router.post('/presets', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const subtitle = String(req.body?.subtitle || '').trim().slice(0, 90);
    const tuneinId = String(req.body?.tuneinId || '').trim();
    const streamUrl = String(req.body?.streamUrl || '').trim();
    const artUrl = String(req.body?.artUrl || '').trim();

    if (!name) {
      return res.status(400).json({ error: 'Station name is required' });
    }
    const validTuneIn = /^s\d{1,12}$/i.test(tuneinId) ? tuneinId.toLowerCase() : '';
    const validStream = isSafePublicHttpUrl(streamUrl) ? streamUrl : '';
    const validArt = isSafePublicHttpUrl(artUrl) ? artUrl : '';
    if (!validTuneIn && !validStream) {
      return res.status(400).json({ error: 'A valid TuneIn station ID or public stream URL is required' });
    }

    const nextSort = Number(stmtNextSort.get()?.next_sort || 1);
    const info = stmtInsertPreset.run(
      name,
      subtitle || 'Saved Station',
      validStream,
      validTuneIn,
      validArt,
      nextSort,
      Date.now()
    );
    return res.status(201).json({
      id: `preset:${info.lastInsertRowid}`,
      presetId: Number(info.lastInsertRowid),
      name,
      subtitle: subtitle || 'Saved Station',
      streamUrl: validStream,
      tuneinId: validTuneIn,
      artUrl: validArt,
    });
  });

  router.delete('/presets/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id || ''), 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid preset id' });
    }
    stmtDeletePreset.run(id);
    return res.json({ ok: true });
  });

  return router;
}
