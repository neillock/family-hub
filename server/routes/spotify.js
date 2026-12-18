import { Router } from 'express';
import { createSpotifyService, SpotifyError } from '../spotify.js';
import defaultSonosService, { SonosError, parseSpotifyUri } from '../sonos.js';

function defaultRequireParent(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.session.role !== 'parent') {
    return res.status(403).json({ error: 'Parent role required' });
  }
  return next();
}

function sendError(res, err, fallbackMessage = 'Spotify request failed') {
  if ((err instanceof SpotifyError || err instanceof SonosError) && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  const status =
    (err instanceof SpotifyError || err instanceof SonosError) && err.statusCode >= 500
      ? err.statusCode
      : 502;
  const msg =
    err instanceof SpotifyError && err.statusCode === 503 ? err.message : fallbackMessage;
  return res.status(status).json({ error: msg });
}

export function createSpotifyRouter(spotifyService, sonosService = defaultSonosService, options = {}) {
  const spotify = spotifyService || createSpotifyService();
  const sonos = sonosService || defaultSonosService;
  const requireParent =
    typeof options.requireParent === 'function' ? options.requireParent : defaultRequireParent;

  const router = Router();

  router.get('/status', (_req, res) => {
    try {
      const status = spotify.getStatus();
      return res.json(status);
    } catch (err) {
      return sendError(res, err, 'Unable to read Spotify status');
    }
  });

  router.get('/search', async (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = typeof req.query.limit === 'string' ? req.query.limit : undefined;
      const results = await spotify.search(q, limit);
      return res.json(results);
    } catch (err) {
      return sendError(res, err, 'Unable to search Spotify');
    }
  });

  router.get('/library', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const data = await spotify.getLibrary({ forceRefresh });
      return res.json(data);
    } catch (err) {
      return sendError(res, err, 'Unable to load Spotify library');
    }
  });

  router.get('/art', async (req, res) => {
    try {
      const url = typeof req.query.url === 'string' ? req.query.url : '';
      const art = await spotify.fetchArt(url);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', art.contentType);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.status(200).send(art.buffer);
    } catch (err) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (err instanceof SpotifyError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(404).json({ error: 'Artwork unavailable' });
    }
  });

  router.post('/play-on-sonos', async (req, res) => {
    try {
      const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
      const rawUri = typeof req.body?.uri === 'string' ? req.body.uri.trim() : '';
      const title =
        typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : undefined;
      const artist =
        typeof req.body?.artist === 'string' ? req.body.artist.trim().slice(0, 200) : undefined;

      if (!roomId) {
        return res.status(400).json({ error: 'roomId is required' });
      }
      if (!rawUri) {
        return res.status(400).json({ error: 'uri is required' });
      }

      // Validate Spotify URI before forwarding to Sonos
      const parsed = parseSpotifyUri(rawUri);
      const result = await sonos.playSpotifyUri(roomId, parsed.uri, { title, artist });

      return res.json({
        ok: true,
        room: result.room,
        roomId: result.roomId,
        uri: result.uri,
      });
    } catch (err) {
      return sendError(res, err, 'Unable to play Spotify item on Sonos');
    }
  });

  router.get('/auth-url', requireParent, (_req, res) => {
    try {
      const authInfo = spotify.createAuthUrl();
      return res.json(authInfo);
    } catch (err) {
      return sendError(res, err, 'Unable to generate Spotify authorization URL');
    }
  });

  router.post('/complete', requireParent, async (req, res) => {
    try {
      let rawUrl = typeof req.body?.callbackUrl === 'string' ? req.body.callbackUrl.trim() : '';
      rawUrl = rawUrl.replace(/^["'<]+|["'>]+$/g, '').trim();
      if (!rawUrl || rawUrl.length > 4096) {
        return res.status(400).json({ error: 'Paste the full Spotify redirect URL from your browser address bar' });
      }
      let params;
      if (rawUrl.startsWith('?') || rawUrl.startsWith('code=') || rawUrl.startsWith('state=')) {
        params = new URLSearchParams(rawUrl.replace(/^\?/, ''));
      } else {
        const candidate = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
        try {
          params = new URL(candidate).searchParams;
        } catch {
          return res.status(400).json({ error: 'Invalid redirect URL — paste the full address-bar URL after approving on Spotify' });
        }
      }
      if (params.get('error')) {
        return res.status(400).json({ error: 'Spotify authorization was denied or cancelled' });
      }
      const code = (params.get('code') || '').trim();
      const state = (params.get('state') || '').trim();
      if (!code || !state) {
        return res.status(400).json({
          error: 'That URL is missing ?code=...&state=... — tap Agree on Spotify first, then copy the full URL it redirects you to',
        });
      }
      const result = await spotify.handleCallback({ code, state });
      spotify._libraryCache = null;
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Unable to complete Spotify connection');
    }
  });

  router.get('/callback', requireParent, async (req, res) => {
    try {
      if (typeof req.query.error === 'string' && req.query.error) {
        return res.status(400).json({ error: 'Spotify authorization was denied or cancelled' });
      }
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const result = await spotify.handleCallback({ code, state });

      const accept = String(req.get('accept') || '').toLowerCase();
      if (accept.includes('text/html') && !accept.includes('application/json')) {
        return res.redirect(302, '/?spotify=connected');
      }
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Spotify authorization callback failed');
    }
  });

  return router;
}

export default createSpotifyRouter;
