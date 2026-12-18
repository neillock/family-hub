import express, { Router } from 'express';
import { createPhotosService, PhotosError, PhotosService } from '../photos.js';

function defaultRequireParent(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.session.role !== 'parent') {
    return res.status(403).json({ error: 'Parent role required' });
  }
  return next();
}

function sendError(res, err, fallbackMessage = 'Photos request failed') {
  if (err instanceof PhotosError && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  const status = err instanceof PhotosError && err.statusCode >= 500 ? err.statusCode : 502;
  return res.status(status).json({ error: fallbackMessage });
}

export function createPhotosRouter(photosServiceOrDb, options = {}) {
  const service =
    photosServiceOrDb instanceof PhotosService
      ? photosServiceOrDb
      : createPhotosService(photosServiceOrDb, options);

  const requireParent =
    typeof options.requireParent === 'function' ? options.requireParent : defaultRequireParent;

  const router = Router();
  const uploadJsonParser = express.json({ limit: '10mb', strict: true });

  router.get('/list', async (_req, res) => {
    try {
      const data = await service.listPhotos({ autoSync: true });
      return res.json(data);
    } catch (err) {
      return sendError(res, err, 'Unable to load photos');
    }
  });

  router.post('/sync', requireParent, async (_req, res) => {
    try {
      const data = await service.syncGoogleAlbum(true);
      return res.json(data);
    } catch (err) {
      return sendError(res, err, 'Unable to sync Google Photos album');
    }
  });

  router.post('/album', requireParent, async (req, res) => {
    try {
      const albumUrl = req.body?.albumUrl;
      if (typeof albumUrl !== 'string') {
        return res.status(400).json({ error: 'albumUrl must be a string' });
      }
      const data = await service.setAlbumUrl(albumUrl);
      return res.json(data);
    } catch (err) {
      return sendError(res, err, 'Unable to update Google Photos album');
    }
  });

  router.get('/google/:index', async (req, res) => {
    try {
      const photo = await service.fetchGooglePhoto(req.params.index);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', photo.contentType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).send(photo.buffer);
    } catch (err) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (err instanceof PhotosError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(404).json({ error: 'Photo unavailable' });
    }
  });

  router.post('/upload', requireParent, uploadJsonParser, (req, res) => {
    try {
      const photo = service.uploadLocalPhoto({
        filename: typeof req.body?.filename === 'string' ? req.body.filename : undefined,
        dataUrl: typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : undefined,
        mimeType: typeof req.body?.mimeType === 'string' ? req.body.mimeType : undefined,
        dataBase64: typeof req.body?.dataBase64 === 'string' ? req.body.dataBase64 : undefined,
      });
      const localCount = service.listLocalPhotos().length;
      return res.status(201).json({ ok: true, photo, localCount });
    } catch (err) {
      return sendError(res, err, 'Unable to upload photo');
    }
  });

  router.get('/local/:id', (req, res) => {
    try {
      const photo = service.readLocalPhoto(req.params.id);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', photo.contentType);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.status(200).send(photo.buffer);
    } catch (err) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (err instanceof PhotosError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(404).json({ error: 'Photo unavailable' });
    }
  });

  router.delete('/local/:id', requireParent, (req, res) => {
    try {
      const result = service.deleteLocalPhoto(req.params.id);
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Unable to delete photo');
    }
  });

  return router;
}

export default createPhotosRouter;
