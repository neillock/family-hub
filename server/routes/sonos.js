import { Router } from 'express';
import defaultSonosService, { SonosError } from '../sonos.js';

const TRANSPORT_ACTIONS = new Set(['play', 'pause', 'toggle', 'next', 'previous']);

function sendError(res, err, fallbackMessage = 'Sonos request failed') {
  if (err instanceof SonosError && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  const status = err instanceof SonosError && err.statusCode >= 500 ? err.statusCode : 502;
  return res.status(status).json({ error: fallbackMessage });
}

export function createSonosRouter(sonosService = defaultSonosService, options = {}) {
  const service = sonosService || defaultSonosService;
  const router = Router();
  const requireParent =
    typeof options.requireParent === 'function'
      ? options.requireParent
      : (req, res, next) => {
          if (!req.session || req.session.role !== 'parent') {
            return res.status(403).json({ error: 'Parent role required' });
          }
          return next();
        };

  const getDefaultRoom = () => {
    if (typeof options.getDefaultRoom === 'function') {
      return options.getDefaultRoom();
    }
    return undefined;
  };

  router.get('/state', async (_req, res) => {
    try {
      const state = await service.getSonosState(getDefaultRoom());
      res.json(state);
    } catch (err) {
      sendError(res, err, 'Unable to read Sonos state');
    }
  });

  router.post('/refresh', async (_req, res) => {
    try {
      const state = await service.refresh(getDefaultRoom());
      res.json(state);
    } catch (err) {
      sendError(res, err, 'Unable to refresh Sonos speakers');
    }
  });

  router.post('/default-room', async (req, res) => {
    try {
      if (typeof options.setDefaultRoom !== 'function') {
        return res.status(501).json({ error: 'Setting default Sonos room is not enabled' });
      }
      const rawName = req.body?.roomName;
      if (typeof rawName !== 'string' || !rawName.trim() || rawName.trim().length > 80) {
        return res.status(400).json({ error: 'roomName must be a non-empty string (max 80 chars)' });
      }
      const roomName = rawName.trim();
      options.setDefaultRoom(roomName);
      return res.json({ ok: true, defaultSonosRoom: roomName });
    } catch (err) {
      return sendError(res, err, 'Unable to save favourite Sonos speaker');
    }
  });

  router.post('/rooms/:id/transport', async (req, res) => {
    try {
      const action = req.body?.action;
      if (typeof action !== 'string' || !TRANSPORT_ACTIONS.has(action)) {
        return res.status(400).json({ error: 'Invalid transport action' });
      }
      const result = await service.controlTransport(req.params.id, action);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to control Sonos playback');
    }
  });

  router.post('/rooms/:id/seek', async (req, res) => {
    try {
      const positionSeconds = req.body?.positionSeconds;
      if (
        typeof positionSeconds !== 'number' ||
        !Number.isFinite(positionSeconds) ||
        positionSeconds < 0 ||
        positionSeconds > 86400
      ) {
        return res.status(400).json({ error: 'positionSeconds must be a number between 0 and 86400' });
      }
      const result = await service.seek(req.params.id, Math.floor(positionSeconds));
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to seek Sonos playback');
    }
  });

  router.post('/rooms/:id/play-mode', async (req, res) => {
    try {
      const { shuffle, repeat } = req.body || {};
      if (shuffle !== undefined && typeof shuffle !== 'boolean') {
        return res.status(400).json({ error: 'shuffle must be a boolean' });
      }
      if (repeat !== undefined && repeat !== 'off' && repeat !== 'all' && repeat !== 'one') {
        return res.status(400).json({ error: 'repeat must be off, all, or one' });
      }
      if (shuffle === undefined && repeat === undefined) {
        return res.status(400).json({ error: 'shuffle or repeat is required' });
      }
      const result = await service.setPlayMode(req.params.id, { shuffle, repeat });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to update shuffle/repeat mode');
    }
  });

  router.get('/rooms/:id/queue', async (req, res) => {
    try {
      const start = req.query.start !== undefined ? Number.parseInt(String(req.query.start), 10) : undefined;
      const count = req.query.count !== undefined ? Number.parseInt(String(req.query.count), 10) : 60;
      const result = await service.getQueue(req.params.id, { start, count });
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Unable to load Sonos queue');
    }
  });

  router.post('/rooms/:id/queue/play', async (req, res) => {
    try {
      const trackNumber = req.body?.trackNumber;
      if (typeof trackNumber !== 'number' || !Number.isInteger(trackNumber) || trackNumber < 1 || trackNumber > 10000) {
        return res.status(400).json({ error: 'trackNumber must be an integer between 1 and 10000' });
      }
      const result = await service.playQueueTrack(req.params.id, trackNumber);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to jump to queued track');
    }
  });

  router.post('/rooms/:id/volume', async (req, res) => {
    try {
      const { volume, delta } = req.body || {};

      if (volume !== undefined && delta !== undefined) {
        return res.status(400).json({ error: 'Provide either volume or delta, not both' });
      }

      if (volume !== undefined) {
        if (typeof volume !== 'number' || !Number.isInteger(volume) || volume < 0 || volume > 100) {
          return res.status(400).json({ error: 'volume must be an integer between 0 and 100' });
        }
        const clamped = Math.max(0, Math.min(100, volume));
        const result = await service.setVolume(req.params.id, { volume: clamped });
        return res.json({ ok: true, ...result });
      }

      if (delta !== undefined) {
        if (typeof delta !== 'number' || !Number.isInteger(delta) || delta < -20 || delta > 20) {
          return res.status(400).json({ error: 'delta must be an integer between -20 and 20' });
        }
        const result = await service.setVolume(req.params.id, { delta });
        return res.json({ ok: true, ...result });
      }

      return res.status(400).json({ error: 'volume or delta is required' });
    } catch (err) {
      return sendError(res, err, 'Unable to change Sonos volume');
    }
  });

  router.post('/rooms/:id/mute', async (req, res) => {
    try {
      const muted = req.body?.muted;
      if (typeof muted !== 'boolean') {
        return res.status(400).json({ error: 'muted must be a boolean' });
      }
      const result = await service.setMute(req.params.id, muted);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to change Sonos mute state');
    }
  });

  router.post('/rooms/:id/favorite', async (req, res) => {
    try {
      const favoriteId = req.body?.favoriteId;
      if (typeof favoriteId !== 'string' || !favoriteId.trim() || favoriteId.length > 128) {
        return res.status(400).json({ error: 'Invalid favoriteId' });
      }
      const result = await service.playFavorite(req.params.id, favoriteId.trim());
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to play Sonos favorite');
    }
  });

  router.post('/favorites/remove', requireParent, async (req, res) => {
    try {
      const favoriteId = req.body?.favoriteId;
      if (typeof favoriteId !== 'string' || !favoriteId.trim() || favoriteId.length > 128) {
        return res.status(400).json({ error: 'Invalid favoriteId' });
      }
      const result = await service.deleteFavorite(favoriteId.trim());
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to remove Sonos favourite');
    }
  });

  router.post('/rooms/:id/spotify', async (req, res) => {
    try {
      const uri = req.body?.uri;
      if (typeof uri !== 'string' || !uri.trim() || uri.length > 512) {
        return res.status(400).json({ error: 'Invalid Spotify URI' });
      }
      const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : undefined;
      const artist = typeof req.body?.artist === 'string' ? req.body.artist.trim().slice(0, 200) : undefined;
      const result = await service.playSpotifyUri(req.params.id, uri.trim(), { title, artist });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to play Spotify item on Sonos');
    }
  });

  router.post('/rooms/:id/group', async (req, res) => {
    try {
      const action = req.body?.action;
      const targetRoomId = req.body?.targetRoomId;
      if (action !== 'join' && action !== 'leave') {
        return res.status(400).json({ error: 'action must be join or leave' });
      }
      if (action === 'join' && (typeof targetRoomId !== 'string' || !targetRoomId.trim())) {
        return res.status(400).json({ error: 'targetRoomId is required when joining a group' });
      }
      const result = await service.setGroup(req.params.id, {
        action,
        targetRoomId: typeof targetRoomId === 'string' ? targetRoomId.trim() : undefined,
      });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err, 'Unable to update Sonos group');
    }
  });

  router.get('/art', async (req, res) => {
    try {
      const roomId = typeof req.query.roomId === 'string' ? req.query.roomId : undefined;
      const artPath = typeof req.query.path === 'string' ? req.query.path : undefined;
      const url = typeof req.query.url === 'string' ? req.query.url : undefined;

      const art = await service.fetchArt({ roomId, path: artPath, url });

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', art.contentType);
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(art.buffer);
    } catch (err) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (err instanceof SonosError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(404).json({ error: 'Artwork unavailable' });
    }
  });

  return router;
}

export default createSonosRouter;
