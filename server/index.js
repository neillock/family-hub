import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { DATA_DIR, PROJECT_ROOT, getSettingsMap, initDatabase } from './db.js';
import { createAuth } from './auth.js';
import { createFamilyRouter } from './routes/family.js';
import { createWeatherRouter } from './routes/weather.js';
import { createSonosService } from './sonos.js';
import { createSonosRouter } from './routes/sonos.js';
import { createTapoService } from './tapo.js';
import { createTapoRouter } from './routes/tapo.js';
import { createSpotifyService } from './spotify.js';
import { createSpotifyRouter } from './routes/spotify.js';
import { createPhotosService } from './photos.js';
import { createPhotosRouter } from './routes/photos.js';
import { createGoogleCalendarService } from './googleCalendar.js';
import { createGoogleCalendarRouter } from './routes/googleCalendar.js';
import { createGeminiService } from './gemini.js';
import { createGeminiRouter } from './routes/gemini.js';
import { createJukeboxRouter } from './routes/jukebox.js';
import { createRadioRouter } from './routes/radio.js';
import { createAmoledRouter } from './routes/amoled.js';
import { createDeviceService } from './devices.js';
import { createDevicesRouter } from './routes/devices.js';
import { createIntegrationsConfig } from './integrationsConfig.js';
import { createIntegrationsRouter } from './routes/integrations.js';
import { createDropRouter } from './routes/drop.js';
import { createLanOnlyMiddleware } from './security.js';

const envPath = path.join(PROJECT_ROOT, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // Ignore malformed optional .env file; explicit environment variables still work.
  }
}

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS']);

export function createApp({ dbPath, dataDir } = {}) {
  const db = initDatabase(dbPath);
  const auth = createAuth(db);
  const deviceService = createDeviceService(db);
  const integrationsConfig = createIntegrationsConfig({ dataDir });
  const weather = createWeatherRouter(db);

  const getDefaultRoom = () => {
    try {
      return getSettingsMap(db).defaultSonosRoom || process.env.DEFAULT_SONOS_ROOM || 'Living Room';
    } catch {
      return process.env.DEFAULT_SONOS_ROOM || 'Living Room';
    }
  };

  const setDefaultRoom = (roomName) => {
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('defaultSonosRoom', roomName);
    return roomName;
  };

  const sonosService = createSonosService({
    getDefaultRoom,
    getSeedIps: () => integrationsConfig.getSonosConfig().seedIps,
  });
  const sonosRouter = createSonosRouter(sonosService, {
    getDefaultRoom,
    setDefaultRoom,
    requireParent: auth.requireParent,
  });
  const tapoService = createTapoService({ integrationsConfig });
  const tapoRouter = createTapoRouter(tapoService, { db, requireParent: auth.requireParent });
  const spotifyService = createSpotifyService({ integrationsConfig });
  const spotifyRouter = createSpotifyRouter(spotifyService, sonosService, {
    requireParent: auth.requireParent
  });
  const photosService = createPhotosService(db);
  const photosRouter = createPhotosRouter(photosService, { requireParent: auth.requireParent });
  const googleCalendarService = createGoogleCalendarService(db, { integrationsConfig });
  const googleCalendarRouter = createGoogleCalendarRouter(googleCalendarService, {
    requireParent: auth.requireParent
  });
  const geminiService = createGeminiService(db, {
    googleCalendarService,
    tapoService,
    sonosService,
    spotifyService,
    integrationsConfig,
  });
  const geminiRouter = createGeminiRouter(geminiService, {
    requireParent: auth.requireParent
  });
  const amoledRouter = createAmoledRouter(sonosService, {
    getDefaultRoom,
    deviceService,
    spotifyService,
  });
  const jukeboxRouter = createJukeboxRouter(db, sonosService, spotifyService, {
    requireParent: auth.requireParent,
    deviceService,
    onPrewarmArt: (artProxyUrl, roomId) => amoledRouter.prewarmArt(artProxyUrl, roomId),
  });
  const radioRouter = createRadioRouter(db, sonosService, {
    onRadioStarted: ({ roomId }) => jukeboxRouter.setActiveRadioSession(roomId),
  });
  const devicesRouter = createDevicesRouter(deviceService);
  const dropRouter = createDropRouter({
    spotifyService,
    photosService,
    deviceService,
    requireAuth: auth.requireAuth,
    requireParent: auth.requireParent,
    requireCsrf: auth.requireCsrf,
  });
  const integrationsRouter = createIntegrationsRouter({
    integrationsConfig,
    sonosService,
    spotifyService,
    tapoService,
    googleCalendarService,
    geminiService,
    getDefaultRoom,
    setDefaultRoom,
  });

  const app = express();
  app.disable('x-powered-by');
  // Never trust X-Forwarded-For by default so LAN-only IP guard cannot be spoofed
  app.set('trust proxy', false);

  // Default LAN-only network guard (blocks accidental router port-forwarding / public exposure)
  app.use(createLanOnlyMiddleware());

  // Strict HTTP method allow-list
  app.use((req, res, next) => {
    if (!ALLOWED_METHODS.has(req.method)) {
      res.setHeader('Allow', 'GET, POST, PATCH, DELETE, OPTIONS');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Allow', 'GET, POST, PATCH, DELETE, OPTIONS');
      return res.status(204).end();
    }
    return next();
  });

  // Security headers via helmet + explicit Permissions-Policy
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"]
        }
      },
      frameguard: { action: 'deny' },
      noSniff: true,
      referrerPolicy: { policy: 'same-origin' },
      hsts: process.env.COOKIE_SECURE === 'true' ? undefined : false,
      crossOriginOpenerPolicy: false
    })
  );

  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(self), geolocation=(), payment=(), usb=()'
    );
    next();
  });

  // Bounded JSON parsing (skip 100kb cap on routes that use dedicated larger parsers)
  const standardJsonParser = express.json({ limit: '100kb', strict: true });
  app.use((req, res, next) => {
    if (
      req.path === '/api/photos/upload' ||
      req.path === '/api/gemini/voice' ||
      req.path === '/api/drop'
    ) {
      return next();
    }
    return standardJsonParser(req, res, next);
  });

  // Rate limiters
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many failed authentication attempts, please try again in 15 minutes' }
  });

  const setupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many setup attempts, please try again shortly' }
  });

  const amoledAuthFailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many invalid companion token attempts' }
  });

  const dropAuthFailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many invalid Quick Drop token attempts' }
  });

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 1200,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded, please slow down' }
  });

  const geminiLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many Gemini messages — please wait a few seconds' }
  });

  app.use('/api', apiLimiter);
  app.use('/api/gemini/chat', geminiLimiter);
  app.use('/api/gemini/voice', geminiLimiter);
  app.use('/api/auth/setup', setupLimiter);
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/pair', authLimiter);
  app.use('/api/auth/kiosk-code', authLimiter);
  app.use('/api/amoled', amoledAuthFailLimiter);
  app.use('/api/drop', dropAuthFailLimiter);

  // Attach verified session to req.session
  app.use('/api', auth.attachSession);

  // Public local CA certificate download (for trusting local HTTPS on phones & Fire tablet)
  app.get('/api/auth/ca-cert', (_req, res) => {
    const caPath = path.join(DATA_DIR, 'certs', 'ca.crt');
    if (!fs.existsSync(caPath)) {
      return res.status(404).json({ error: 'Local CA certificate not generated yet' });
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="family-hub-ca.crt"');
    return res.sendFile(caPath);
  });

  // Auth routes (status/setup/login/pair handle pre-auth CSRF internally)
  app.use(
    '/api/auth',
    auth.createAuthRouter({
      getActiveJukebox: () => jukeboxRouter.getActiveSession(),
      getJukeboxVersion: () => jukeboxRouter.getShelfVersion(),
      getLatestDrop: () => dropRouter.getLatestDrop(),
      deviceService
    })
  );

  // Tap-to-Share / NFC Quick Drop endpoint (token-auth OR session+CSRF)
  app.use('/api/drop', dropRouter);

  // Parent-only Connected Devices management (tablets, phones, AMOLED)
  app.use('/api/devices', auth.requireAuth, auth.requireParent, auth.requireCsrf, devicesRouter);

  // Parent-only Guided Integrations configuration (Sonos, Spotify, Tapo, Govee, Google, Gemini)
  app.use('/api/integrations', auth.requireAuth, auth.requireParent, auth.requireCsrf, integrationsRouter);

  // Protected API routes (all require valid session + CSRF on state-changing methods)
  app.use(
    '/api/family',
    auth.requireAuth,
    auth.requireCsrf,
    createFamilyRouter(db, {
      requireParent: auth.requireParent,
      googleCalendarService,
      onSettingsUpdated: () => weather.invalidateCache()
    })
  );

  app.use('/api/weather', auth.requireAuth, weather.router);

  app.use('/api/sonos', auth.requireAuth, auth.requireCsrf, sonosRouter);
  app.use('/api/tapo', auth.requireAuth, auth.requireCsrf, tapoRouter);
  app.use('/api/spotify', auth.requireAuth, auth.requireCsrf, spotifyRouter);
  app.use('/api/photos', auth.requireAuth, auth.requireCsrf, photosRouter);
  app.use('/api/google', auth.requireAuth, auth.requireCsrf, googleCalendarRouter);
  app.use('/api/gemini', auth.requireAuth, auth.requireCsrf, geminiRouter);
  app.use('/api/jukebox', auth.requireAuth, auth.requireCsrf, jukeboxRouter);
  app.use('/api/radio', auth.requireAuth, auth.requireCsrf, radioRouter);
  app.use('/api/amoled', amoledRouter);

  // Explicit 404 for unknown API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Serve built Vite static frontend when present
  // CRITICAL: index.html MUST never be cached (maxAge: 0 / no-store), otherwise
  // Fire tablet WebViews reload stale index.html pointing at deleted hashed JS/CSS chunks!
  const distDir = path.join(PROJECT_ROOT, 'dist');
  const indexHtml = path.join(distDir, 'index.html');
  app.use((req, res, next) => {
    if (!fs.existsSync(distDir)) {
      return next();
    }
    return express.static(distDir, {
      dotfiles: 'ignore',
      index: 'index.html',
      maxAge: '1h',
      setHeaders: (resObj, filePath) => {
        if (filePath.endsWith('index.html') || filePath.endsWith('manifest.json')) {
          resObj.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          resObj.setHeader('Pragma', 'no-cache');
          resObj.setHeader('Expires', '0');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          resObj.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        }
      }
    })(req, res, next);
  });

  app.use((req, res, next) => {
    if (
      req.method === 'GET' &&
      !req.path.startsWith('/api/') &&
      !req.path.startsWith('/assets/') &&
      !/\.[a-z0-9]{1,8}$/i.test(req.path) &&
      fs.existsSync(indexHtml)
    ) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      return res.sendFile(indexHtml);
    }
    return next();
  });

  // Final 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Generic error handler — never expose internal stack traces or raw DB errors
  app.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON request body' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload too large' });
    }
    return res.status(500).json({ error: 'Internal server error' });
  });

  return {
    app,
    db,
    integrationsConfig,
    sonosService,
    tapoService,
    spotifyService,
    photosService,
    googleCalendarService
  };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.PORT || '3456', 10);
  const { app, db, tapoService, googleCalendarService } = createApp();
  tapoService.startScheduler();
  googleCalendarService.startScheduler();

  const server = app.listen(port, host, () => {
    console.log(`Family Hub HTTP server listening on http://${host}:${port}`);
  });

  // Optional local HTTPS listener (enables microphone access for Gemini voice on Fire tablet & phones)
  const httpsPort = Number.parseInt(process.env.HTTPS_PORT || '3443', 10);
  const keyPath = path.join(DATA_DIR, 'certs', 'server.key');
  const certPath = path.join(DATA_DIR, 'certs', 'server.crt');
  let httpsServer = null;
  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && httpsPort > 0) {
    try {
      httpsServer = https.createServer(
        {
          key: fs.readFileSync(keyPath),
          cert: fs.readFileSync(certPath),
        },
        app
      );
      httpsServer.listen(httpsPort, host, () => {
        console.log(`Family Hub HTTPS server listening on https://${host}:${httpsPort}`);
      });
    } catch (err) {
      console.error('Could not start optional HTTPS server:', err?.message || err);
    }
  }

  const shutdown = () => {
    tapoService.stopScheduler();
    googleCalendarService.stopScheduler();
    if (httpsServer) {
      try {
        httpsServer.close();
      } catch {
        // Ignore close errors.
      }
    }
    server.close(() => {
      try {
        db.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
