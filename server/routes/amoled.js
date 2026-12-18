import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { DATA_DIR, PROJECT_ROOT, ensureDataDir } from '../db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ART_SCRIPT = path.resolve(__dirname, '..', 'amoled_art.py');
const TOKEN_FILE = path.join(DATA_DIR, '.amoled_token');
const OTA_DIR = path.join(DATA_DIR, 'amoled_ota');
const OTA_BIN_FILE = path.join(OTA_DIR, 'firmware.bin');
const MAX_ART_CACHE = 48;
const DEFAULT_ART_SIZE = 256;
const ESP_APP_DESC_OFFSET = 32;
const ESP_APP_DESC_MAGIC = 0xabcd5432;

function readOtaFirmwareInfo() {
  try {
    const stat = fs.statSync(OTA_BIN_FILE);
    if (!stat.isFile() || stat.size < 256) {
      return { available: false, elfSha256: '', size: 0, project: '', updatedAt: 0 };
    }
    const fd = fs.openSync(OTA_BIN_FILE, 'r');
    const hdr = Buffer.alloc(256);
    try {
      fs.readSync(fd, hdr, 0, 256, 0);
    } finally {
      fs.closeSync(fd);
    }
    const magic = hdr.readUInt32LE(ESP_APP_DESC_OFFSET);
    if (magic !== ESP_APP_DESC_MAGIC) {
      return { available: false, elfSha256: '', size: 0, project: '', updatedAt: 0 };
    }
    const projectRaw = hdr.subarray(ESP_APP_DESC_OFFSET + 48, ESP_APP_DESC_OFFSET + 80);
    const nulIdx = projectRaw.indexOf(0);
    const project = (nulIdx >= 0 ? projectRaw.subarray(0, nulIdx) : projectRaw).toString('utf8');
    if (project !== 'amoled_175c_app') {
      return { available: false, elfSha256: '', size: 0, project: '', updatedAt: 0 };
    }
    const elfSha256 = hdr.subarray(ESP_APP_DESC_OFFSET + 144, ESP_APP_DESC_OFFSET + 176).toString('hex');
    return {
      available: true,
      elfSha256,
      size: stat.size,
      project,
      updatedAt: Math.round(stat.mtimeMs),
    };
  } catch {
    return { available: false, elfSha256: '', size: 0, project: '', updatedAt: 0 };
  }
}

function loadOrCreateAmoledToken() {
  ensureDataDir();
  try {
    const existing = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    // Generate below
  }
  const token = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(TOKEN_FILE, 0o600);
  } catch {
    // Best effort
  }
  return token;
}

function parseHmsToSec(raw) {
  if (typeof raw !== 'string') return 0;
  const parts = raw.trim().split(':').map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Persistent warm Python/Pillow/NumPy worker so circular RGB565 conversion
 * takes ~20-30ms instead of ~800ms spawning Python per album cover.
 */
class CircularArtWorker {
  constructor() {
    this.child = null;
    this.buf = Buffer.alloc(0);
    this.queue = [];
    this.inFlight = null;
  }

  _resolvePythonBin() {
    if (this._pythonBin) return this._pythonBin;
    const candidates = [
      path.join(PROJECT_ROOT, '.venv', 'bin', 'python3'),
      '/usr/bin/python3',
      'python3',
    ];
    for (const bin of candidates) {
      if (bin.startsWith('/') && !fs.existsSync(bin)) continue;
      try {
        execFileSync(bin, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 3000 });
        this._pythonBin = bin;
        return bin;
      } catch {
        // Try next candidate
      }
    }
    this._pythonBin = 'python3';
    return this._pythonBin;
  }

  _ensureChild() {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const pythonBin = this._resolvePythonBin();
    const child = spawn(pythonBin, [ART_SCRIPT, '--worker'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    this.child = child;
    this.buf = Buffer.alloc(0);

    child.stdout.on('data', (chunk) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this._drainStdout();
    });
    child.on('error', (err) => this._failAll(err));
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      this._failAll(new Error('amoled_art worker exited'));
    });
    return child;
  }

  _failAll(err) {
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight.reject(err);
      this.inFlight = null;
    }
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item.reject(err);
    }
  }

  _drainStdout() {
    while (this.inFlight) {
      if (this.buf.length < 4) return;
      const outLen = this.buf.readUInt32LE(0);
      if (this.buf.length < 4 + outLen) return;
      const payload = outLen > 0 ? Buffer.from(this.buf.subarray(4, 4 + outLen)) : null;
      this.buf = this.buf.subarray(4 + outLen);
      const cur = this.inFlight;
      this.inFlight = null;
      clearTimeout(cur.timer);
      if (!payload || payload.length !== cur.expectedBytes) {
        cur.reject(new Error('Invalid RGB565 output from art worker'));
      } else {
        cur.resolve(payload);
      }
      this._pump();
    }
  }

  _pump() {
    if (this.inFlight || this.queue.length === 0) return;
    const job = this.queue.shift();
    let child;
    try {
      child = this._ensureChild();
    } catch (err) {
      job.reject(err);
      this._pump();
      return;
    }
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32LE(job.size, 0);
    hdr.writeUInt32LE(job.imageBuffer.length, 4);
    job.timer = setTimeout(() => {
      if (this.inFlight === job) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 6000);
    this.inFlight = job;
    try {
      child.stdin.write(hdr);
      child.stdin.write(job.imageBuffer);
    } catch (err) {
      this._failAll(err);
    }
  }

  convert(imageBuffer, size = DEFAULT_ART_SIZE) {
    return new Promise((resolve, reject) => {
      this.queue.push({
        imageBuffer,
        size,
        expectedBytes: size * size * 2,
        resolve,
        reject,
        timer: null,
      });
      this._pump();
    });
  }
}

function deduplicateCoordinators(rooms) {
  const seen = new Set();
  const list = [];
  for (const r of rooms || []) {
    const coordId = r.coordinatorId || r.id;
    if (seen.has(coordId)) continue;
    seen.add(coordId);
    const coord = (rooms || []).find((x) => x.id === coordId) || r;
    const label =
      Array.isArray(coord.memberNames) && coord.memberNames.length > 1
        ? coord.memberNames.join(' + ')
        : coord.name;
    list.push({
      coord,
      id: coord.id,
      name: label,
      playing: coord.transportState === 'PLAYING' || coord.transportState === 'TRANSITIONING',
    });
  }
  return list;
}

export function createAmoledRouter(sonosService, options = {}) {
  const router = Router();
  const deviceToken = loadOrCreateAmoledToken();
  const deviceService = options.deviceService || null;
  const spotifyService = options.spotifyService || null;
  const artCache = new Map();
  const artInFlight = new Map();
  const recentArtByRoom = new Map();
  const artWorker = new CircularArtWorker();

  const getDefaultRoom = () =>
    typeof options.getDefaultRoom === 'function' ? options.getDefaultRoom() : 'Dining Room';

  async function getOrBuildCircularArt(artProxyUrl, size = DEFAULT_ART_SIZE) {
    const cacheKey = `${artProxyUrl}::${size}`;
    const cached = artCache.get(cacheKey);
    if (cached) return cached;

    if (artInFlight.has(cacheKey)) {
      return artInFlight.get(cacheKey);
    }

    const promise = (async () => {
      const parsed = new URL(artProxyUrl, 'http://localhost');
      let art;
      if (parsed.pathname === '/api/spotify/art' && spotifyService?.fetchArt) {
        art = await spotifyService.fetchArt(parsed.searchParams.get('url') || '');
      } else {
        const roomIdParam = parsed.searchParams.get('roomId') || undefined;
        const artPathParam = parsed.searchParams.get('path') || undefined;
        const artUrlParam = parsed.searchParams.get('url') || undefined;

        art = await sonosService.fetchArt({
          roomId: roomIdParam,
          path: artPathParam,
          url: artUrlParam,
        });
      }

      const rgb565 = await artWorker.convert(art.buffer, size);

      artCache.set(cacheKey, rgb565);
      if (artCache.size > MAX_ART_CACHE) {
        const oldestKey = artCache.keys().next().value;
        if (oldestKey) artCache.delete(oldestKey);
      }
      return rgb565;
    })().finally(() => {
      artInFlight.delete(cacheKey);
    });

    artInFlight.set(cacheKey, promise);
    return promise;
  }

  // Require paired X-Device-Token on every AMOLED companion endpoint
  router.use((req, res, next) => {
    const supplied = String(req.get('x-device-token') || '').trim();
    if (!safeTokenEqual(supplied, deviceToken)) {
      return res.status(401).json({ error: 'Invalid or missing device token' });
    }
    if (deviceService) {
      const screenParam = typeof req.query?.screen === 'string' ? req.query.screen : undefined;
      const devRow = deviceService.touchAmoledDevice(req, { screenState: screenParam });
      req.amoledDevice = devRow;
      if (devRow && devRow.terminated) {
        return res.status(403).json({
          error: 'Device disconnected by admin',
          terminated: true,
          device: deviceService.getAmoledRuntimeControl(devRow),
        });
      }
    }
    return next();
  });

  router.get('/state', async (req, res) => {
    try {
      const deviceCtrl =
        deviceService && req.amoledDevice
          ? deviceService.getAmoledRuntimeControl(req.amoledDevice)
          : { paused: false, terminated: false, sleepNow: false, idleSleepMin: 0, cmdSeq: 0, cmd: '' };

      // Fast low-power sleep heartbeat: skips Sonos polling and art conversion
      if (req.query.lite === '1') {
        return res.json({
          ok: true,
          lite: true,
          device: deviceCtrl,
        });
      }

      const requestedRoomId =
        typeof req.query.roomId === 'string' ? req.query.roomId.trim() : '';
      const rawArtSize = Number.parseInt(String(req.query.artSize || DEFAULT_ART_SIZE), 10);
      const artSize = Number.isInteger(rawArtSize)
        ? Math.max(120, Math.min(340, rawArtSize))
        : DEFAULT_ART_SIZE;

      const state = await sonosService.getSonosState(getDefaultRoom());
      const coords = deduplicateCoordinators(state.rooms || []);
      const isMusicCoordPlaying = (c) =>
        c.playing &&
        String(c.coord?.track?.source || '').toUpperCase() !== 'TV' &&
        String(c.coord?.track?.title || '').toLowerCase() !== 'tv audio';
      const anyMusicPlaying = coords.some(isMusicCoordPlaying);

      if (coords.length === 0) {
        return res.json({
          roomId: '',
          roomName: 'No Sonos',
          roomIndex: 0,
          roomCount: 0,
          playing: false,
          anyPlaying: false,
          title: 'No speakers found',
          artist: '',
          album: '',
          positionSec: 0,
          durationSec: 0,
          volume: 0,
          artId: '',
          hasArt: false,
          rooms: [],
          device: deviceCtrl,
        });
      }

      let activeIdx = -1;
      if (requestedRoomId) {
        activeIdx = coords.findIndex(
          (c) =>
            c.id === requestedRoomId ||
            c.coord.coordinatorId === requestedRoomId ||
            c.name.toLowerCase() === requestedRoomId.toLowerCase()
        );
      }
      if (activeIdx < 0) {
        // Prefer an actively playing MUSIC speaker (skip TV Audio / Line-In inputs)
        activeIdx = coords.findIndex(isMusicCoordPlaying);
      }
      if (activeIdx < 0) {
        const defName = String(getDefaultRoom() || '').toLowerCase();
        activeIdx = coords.findIndex((c) => c.name.toLowerCase().includes(defName));
      }
      if (activeIdx < 0) {
        activeIdx = coords.findIndex((c) => c.playing);
      }
      if (activeIdx < 0) activeIdx = 0;

      const active = coords[activeIdx];
      const r = active.coord;
      const artProxyUrl = r.track?.artProxyUrl || '';
      const artId = artProxyUrl
        ? crypto.createHash('sha1').update(`${artProxyUrl}:noborder`).digest('hex').slice(0, 12)
        : '';

      // Record latest art URL per room and pre-warm 256px RGB565 conversion in parallel
      const nowMs = Date.now();
      for (const c of coords) {
        const u = c.coord?.track?.artProxyUrl || '';
        if (u) {
          recentArtByRoom.set(c.id, { artProxyUrl: u, at: nowMs });
          if (c.playing && !artCache.has(`${u}::${artSize}`)) {
            getOrBuildCircularArt(u, artSize).catch(() => {});
          }
        }
      }
      if (artProxyUrl && !artCache.has(`${artProxyUrl}::${artSize}`)) {
        getOrBuildCircularArt(artProxyUrl, artSize).catch(() => {});
      }

      return res.json({
        roomId: active.id,
        roomName: active.name,
        roomIndex: activeIdx,
        roomCount: coords.length,
        playing: r.transportState === 'PLAYING' || r.transportState === 'TRANSITIONING',
        anyPlaying: anyMusicPlaying,
        title: String(r.track?.title || 'Ready to play').slice(0, 96),
        artist: String(r.track?.artist || r.track?.source || '').slice(0, 96),
        album: String(r.track?.album || '').slice(0, 96),
        positionSec: parseHmsToSec(r.track?.position),
        durationSec: parseHmsToSec(r.track?.duration),
        volume: Number.isFinite(Number(r.volume)) ? Number(r.volume) : 0,
        artId,
        hasArt: Boolean(artProxyUrl),
        rooms: coords.map((c) => ({
          id: c.id,
          name: c.name.slice(0, 40),
          playing: c.playing,
        })),
        device: deviceCtrl,
      });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Unable to read Sonos state' });
    }
  });

  router.get('/art', async (req, res) => {
    try {
      const requestedRoomId =
        typeof req.query.roomId === 'string' ? req.query.roomId.trim() : '';
      const rawSize = Number.parseInt(String(req.query.size || DEFAULT_ART_SIZE), 10);
      const size = Number.isInteger(rawSize)
        ? Math.max(120, Math.min(340, rawSize))
        : DEFAULT_ART_SIZE;

      let artProxyUrl = '';
      const recent = requestedRoomId ? recentArtByRoom.get(requestedRoomId) : null;
      if (recent && Date.now() - recent.at < 12000) {
        artProxyUrl = recent.artProxyUrl;
      }

      if (!artProxyUrl) {
        const state = await sonosService.getSonosState(getDefaultRoom());
        const coords = deduplicateCoordinators(state.rooms || []);
        const target =
          coords.find((c) => c.id === requestedRoomId) ||
          coords.find((c) => c.playing) ||
          coords[0];
        artProxyUrl = target?.coord?.track?.artProxyUrl || '';
        if (target && artProxyUrl) {
          recentArtByRoom.set(target.id, { artProxyUrl, at: Date.now() });
        }
      }

      if (!artProxyUrl) {
        return res.status(404).json({ error: 'No artwork for room' });
      }

      const rgb565 = await getOrBuildCircularArt(artProxyUrl, size);

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Art-Size', String(size));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(rgb565);
    } catch {
      return res.status(404).json({ error: 'Artwork unavailable' });
    }
  });

  router.post('/command', async (req, res) => {
    try {
      if (req.amoledDevice && req.amoledDevice.paused) {
        return res.status(423).json({ error: 'Device is paused by admin', paused: true });
      }
      const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId.trim() : '';
      const action = typeof req.body?.action === 'string' ? req.body.action.trim().toLowerCase() : '';
      if (!roomId) {
        return res.status(400).json({ error: 'roomId is required' });
      }
      if (action === 'toggle' || action === 'play' || action === 'pause' || action === 'next' || action === 'previous') {
        const result = await sonosService.controlTransport(roomId, action);
        console.log(`[amoled] command ${action} -> ${result?.action || action} on ${roomId}`);
        if (action === 'next' || action === 'previous') {
          recentArtByRoom.delete(roomId);
          // Eagerly pre-warm the skipped track's 256px RGB565 cover in background
          setTimeout(() => {
            sonosService
              .getSonosState(getDefaultRoom())
              .then((st) => {
                const coords = deduplicateCoordinators(st.rooms || []);
                const match = coords.find((c) => c.id === roomId) || coords.find((c) => c.playing);
                const u = match?.coord?.track?.artProxyUrl || '';
                if (match && u) {
                  recentArtByRoom.set(match.id, { artProxyUrl: u, at: Date.now() });
                  if (!artCache.has(`${u}::${DEFAULT_ART_SIZE}`)) {
                    getOrBuildCircularArt(u, DEFAULT_ART_SIZE).catch(() => {});
                  }
                }
              })
              .catch(() => {});
          }, 260);
        }
        return res.json({ ok: true, action: result?.action || action });
      }
      if (action === 'vol_up' || action === 'vol_down') {
        await sonosService.setVolume(roomId, { delta: action === 'vol_up' ? 3 : -3 });
        return res.json({ ok: true, action });
      }
      return res.status(400).json({ error: 'Invalid command action' });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Unable to execute Sonos command' });
    }
  });

  router.get('/ota/info', (_req, res) => {
    return res.json(readOtaFirmwareInfo());
  });

  router.get('/ota/firmware.bin', (_req, res) => {
    const info = readOtaFirmwareInfo();
    if (!info.available) {
      return res.status(404).json({ error: 'No AMOLED OTA firmware available' });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(info.size));
    res.setHeader('X-Firmware-Elf-Sha256', info.elfSha256);
    res.setHeader('Cache-Control', 'no-store');
    const stream = fs.createReadStream(OTA_BIN_FILE);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  });

  router.prewarmArt = (artProxyUrl, roomId = '', size = DEFAULT_ART_SIZE) => {
    if (!artProxyUrl || typeof artProxyUrl !== 'string') return;
    if (roomId) {
      recentArtByRoom.set(roomId, { artProxyUrl, at: Date.now() });
    }
    if (!artCache.has(`${artProxyUrl}::${size}`)) {
      getOrBuildCircularArt(artProxyUrl, size).catch(() => {});
    }
  };

  return router;
}

export default createAmoledRouter;
