import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { DATA_DIR, PROJECT_ROOT, ensureDataDir, withTransaction } from './db.js';

const SESSION_COOKIE_NAME = 'fh_session';
const PREAUTH_CSRF_COOKIE_NAME = 'fh_csrf';
const PARENT_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (auto-renewed sliding window while active)
const KIOSK_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (auto-renewed sliding window while active)
const SESSION_RENEW_THRESHOLD_MS = 85 * 24 * 60 * 60 * 1000; // renew whenever < 85 days left (every ~5 days)
const KIOSK_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function computeBuildId() {
  try {
    const stat = fs.statSync(path.join(PROJECT_ROOT, 'dist', 'index.html'));
    return String(Math.floor(stat.mtimeMs));
  } catch {
    return 'dev';
  }
}

function loadOrCreateSessionSecret() {
  const envSecret = process.env.SESSION_SECRET;
  if (typeof envSecret === 'string' && envSecret.trim().length >= 32) {
    return envSecret.trim();
  }

  ensureDataDir();
  const secretPath = path.join(DATA_DIR, '.session_secret');

  try {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
      try {
        fs.chmodSync(secretPath, 0o600);
      } catch {
        // Best effort.
      }
      return existing;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err;
    }
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(secretPath, `${generated}\n`, { mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(secretPath, 0o600);
    } catch {
      // Best effort.
    }
    return generated;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) {
        return existing;
      }
    }
    throw err;
  }
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, saltHex, expectedHex] = parts;
  if (!/^[0-9a-f]{32}$/i.test(saltHex) || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return false;
  }
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const result = Object.create(null);
  if (typeof header !== 'string' || header.length === 0) {
    return result;
  }
  const pairs = header.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function isSecureRequest(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (req.secure) return true;
  const proto = req.get('x-forwarded-proto');
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

function appendSetCookie(res, cookieStr) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieStr]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieStr]);
  }
}

function formatCookie(name, value, { maxAgeSeconds, secure }) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (typeof maxAgeSeconds === 'number') {
    const clamped = Math.max(0, Math.floor(maxAgeSeconds));
    parts.push(`Max-Age=${clamped}`);
    const expiresDate = clamped === 0 ? new Date(0) : new Date(Date.now() + clamped * 1000);
    parts.push(`Expires=${expiresDate.toUTCString()}`);
  }
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function generatePairingCode() {
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += PAIRING_ALPHABET[crypto.randomInt(0, PAIRING_ALPHABET.length)];
  }
  return code;
}

export function createAuth(db) {
  const sessionSecret = loadOrCreateSessionSecret();

  const stmtHasAuth = db.prepare('SELECT id, password_hash FROM auth_config WHERE id = 1');
  const stmtInsertAuth = db.prepare(
    'INSERT INTO auth_config (id, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?)'
  );
  const stmtInsertSession = db.prepare(
    'INSERT INTO sessions (id, role, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  );
  const stmtGetSession = db.prepare(
    'SELECT id, role, csrf_token, created_at, expires_at FROM sessions WHERE id = ?'
  );
  const stmtDeleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
  const stmtExtendSession = db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?');
  const stmtRevokeKioskSessions = db.prepare("DELETE FROM sessions WHERE role = 'kiosk'");
  const stmtCountActiveKiosks = db.prepare(
    "SELECT COUNT(*) AS count FROM sessions WHERE role = 'kiosk' AND expires_at > ?"
  );
  const stmtPruneSessions = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  let cachedBuildId = computeBuildId();
  let cachedBuildAt = Date.now();
  function getBuildId() {
    const nowMs = Date.now();
    if (nowMs - cachedBuildAt > 2000) {
      cachedBuildId = computeBuildId();
      cachedBuildAt = nowMs;
    }
    return cachedBuildId;
  }
  const kioskCommands = {
    reloadSeq: 0,
    screensaverSeq: 0,
    nightSeq: 0,
    wakeSeq: 0,
    updatedAt: 0
  };
  const ALLOWED_KIOSK_ACTIONS = new Set(['reload', 'screensaver', 'night', 'wake']);
  const stmtInsertKioskCode = db.prepare(
    'INSERT INTO kiosk_codes (code_hash, created_at, expires_at, used) VALUES (?, ?, ?, 0)'
  );
  const stmtConsumeKioskCode = db.prepare(
    'UPDATE kiosk_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?'
  );
  const stmtPruneKioskCodes = db.prepare(
    'DELETE FROM kiosk_codes WHERE expires_at <= ? OR used = 1'
  );

  function signValue(payload) {
    const sig = crypto
      .createHmac('sha256', sessionSecret)
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  function verifySignedValue(signed) {
    if (typeof signed !== 'string') return null;
    const dotIdx = signed.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === signed.length - 1) return null;
    const payload = signed.slice(0, dotIdx);
    const sig = signed.slice(dotIdx + 1);
    if (!/^[0-9a-f]{64}$/i.test(sig)) return null;
    const expectedSig = crypto
      .createHmac('sha256', sessionSecret)
      .update(payload)
      .digest('hex');
    if (!safeEqualStrings(sig, expectedSig)) return null;
    return payload;
  }

  function isInitialized() {
    return Boolean(stmtHasAuth.get());
  }

  function issueSession(req, res, role) {
    const now = Date.now();
    stmtPruneSessions.run(now);

    const rawToken = crypto.randomBytes(32).toString('hex');
    const sessionId = sha256Hex(rawToken);
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const ttlMs = role === 'kiosk' ? KIOSK_SESSION_TTL_MS : PARENT_SESSION_TTL_MS;
    const expiresAt = now + ttlMs;

    stmtInsertSession.run(sessionId, role, csrfToken, now, expiresAt);

    const secure = isSecureRequest(req);
    appendSetCookie(
      res,
      formatCookie(SESSION_COOKIE_NAME, signValue(rawToken), {
        maxAgeSeconds: ttlMs / 1000,
        secure
      })
    );
    // Clear any stale pre-auth CSRF cookie once authenticated.
    appendSetCookie(
      res,
      formatCookie(PREAUTH_CSRF_COOKIE_NAME, '', { maxAgeSeconds: 0, secure })
    );

    return { role, csrfToken, expiresAt };
  }

  function clearSessionCookie(req, res) {
    const secure = isSecureRequest(req);
    appendSetCookie(
      res,
      formatCookie(SESSION_COOKIE_NAME, '', { maxAgeSeconds: 0, secure })
    );
  }

  function getOrIssuePreAuthCsrf(req, res) {
    const cookies = parseCookies(req);
    const existing = verifySignedValue(cookies[PREAUTH_CSRF_COOKIE_NAME]);
    if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
      return existing;
    }
    const token = crypto.randomBytes(32).toString('hex');
    appendSetCookie(
      res,
      formatCookie(PREAUTH_CSRF_COOKIE_NAME, signValue(token), {
        maxAgeSeconds: 3600,
        secure: isSecureRequest(req)
      })
    );
    return token;
  }

  function attachSession(req, res, next) {
    req.session = null;
    const cookies = parseCookies(req);
    const rawToken = verifySignedValue(cookies[SESSION_COOKIE_NAME]);
    if (!rawToken || !/^[0-9a-f]{64}$/i.test(rawToken)) {
      return next();
    }
    const sessionId = sha256Hex(rawToken);
    const row = stmtGetSession.get(sessionId);
    const now = Date.now();
    if (!row || Number(row.expires_at) <= now) {
      if (row) {
        stmtDeleteSession.run(sessionId);
      }
      return next();
    }

    let expiresAt = Number(row.expires_at);
    // Sliding 90-day renewal for active paired tablets and parent phones so neither logs out unexpectedly
    if (expiresAt - now < SESSION_RENEW_THRESHOLD_MS) {
      const ttlMs = row.role === 'kiosk' ? KIOSK_SESSION_TTL_MS : PARENT_SESSION_TTL_MS;
      expiresAt = now + ttlMs;
      stmtExtendSession.run(expiresAt, sessionId);
      appendSetCookie(
        res,
        formatCookie(SESSION_COOKIE_NAME, signValue(rawToken), {
          maxAgeSeconds: ttlMs / 1000,
          secure: isSecureRequest(req)
        })
      );
    }

    req.session = {
      id: row.id,
      role: row.role,
      csrfToken: row.csrf_token,
      expiresAt
    };
    return next();
  }

  function requireAuth(req, res, next) {
    if (!req.session) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    return next();
  }

  function requireParent(req, res, next) {
    if (!req.session) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.session.role !== 'parent') {
      return res.status(403).json({ error: 'Parent role required' });
    }
    return next();
  }

  function requireCsrf(req, res, next) {
    if (SAFE_HTTP_METHODS.has(req.method)) {
      return next();
    }
    const headerToken = req.get('x-csrf-token');
    if (typeof headerToken !== 'string' || headerToken.length === 0) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token' });
    }

    if (req.session) {
      if (!safeEqualStrings(headerToken, req.session.csrfToken)) {
        return res.status(403).json({ error: 'Invalid or missing CSRF token' });
      }
      return next();
    }

    const cookies = parseCookies(req);
    const preAuthToken = verifySignedValue(cookies[PREAUTH_CSRF_COOKIE_NAME]);
    if (!preAuthToken || !safeEqualStrings(headerToken, preAuthToken)) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token' });
    }
    return next();
  }

  function createAuthRouter(routerOptions = {}) {
    const router = express.Router();
    const getActiveJukebox =
      typeof routerOptions.getActiveJukebox === 'function' ? routerOptions.getActiveJukebox : null;
    const getJukeboxVersion =
      typeof routerOptions.getJukeboxVersion === 'function' ? routerOptions.getJukeboxVersion : null;
    const getLatestDrop =
      typeof routerOptions.getLatestDrop === 'function' ? routerOptions.getLatestDrop : null;
    const deviceService = routerOptions.deviceService || null;

    router.get('/status', (req, res) => {
      const initialized = isInitialized();
      const buildId = getBuildId();
      if (req.session) {
        const screenState = typeof req.query?.state === 'string' ? req.query.state : undefined;
        const device = deviceService
          ? deviceService.getWebDeviceStatusPayload(req.session, req, { screenState })
          : null;
        const payload = {
          initialized,
          authenticated: true,
          role: req.session.role,
          csrfToken: req.session.csrfToken,
          buildId,
          kioskCommands: { ...kioskCommands },
          device,
          activeJukebox: getActiveJukebox ? getActiveJukebox() : null,
          jukeboxVersion: getJukeboxVersion ? getJukeboxVersion() : 1,
          latestDrop: getLatestDrop ? getLatestDrop() : null
        };
        if (req.session.role === 'parent') {
          const row = stmtCountActiveKiosks.get(Date.now());
          payload.activeKiosks = Number(row?.count || 0);
        }
        return res.json(payload);
      }
      const csrfToken = getOrIssuePreAuthCsrf(req, res);
      return res.json({
        initialized,
        authenticated: false,
        role: null,
        csrfToken,
        buildId
      });
    });

    const COMMON_WEAK_PASSWORDS = new Set([
      'password123',
      'password1234',
      '1234567890',
      '123456789012',
      'qwerty1234',
      'qwertyuiop',
      'familyhub1',
      'familyhub123',
      'letmein123',
      'admin12345',
    ]);

    router.post('/setup', requireCsrf, (req, res) => {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (password.length < 10 || password.length > 128) {
        return res.status(400).json({ error: 'Parent password must be between 10 and 128 characters' });
      }
      if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase()) || /^(.)\1+$/.test(password)) {
        return res.status(400).json({ error: 'Please choose a stronger, less predictable Parent password' });
      }

      const nowIso = new Date().toISOString();
      const hashed = hashPassword(password);

      try {
        const created = withTransaction(db, () => {
          if (stmtHasAuth.get()) {
            return false;
          }
          stmtInsertAuth.run(hashed, nowIso, nowIso);
          return true;
        });
        if (!created) {
          return res.status(409).json({ error: 'Hub is already initialized' });
        }
      } catch {
        return res.status(409).json({ error: 'Hub is already initialized' });
      }

      const session = issueSession(req, res, 'parent');
      return res.status(201).json({
        initialized: true,
        authenticated: true,
        role: session.role,
        csrfToken: session.csrfToken
      });
    });

    router.post('/login', requireCsrf, (req, res) => {
      const authRow = stmtHasAuth.get();
      if (!authRow) {
        return res.status(409).json({ error: 'Hub has not been set up yet' });
      }
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (password.length === 0 || password.length > 128) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      if (!verifyPassword(password, authRow.password_hash)) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      const session = issueSession(req, res, 'parent');
      return res.json({
        initialized: true,
        authenticated: true,
        role: session.role,
        csrfToken: session.csrfToken
      });
    });

    router.post('/kiosk-code', requireAuth, requireParent, requireCsrf, (_req, res) => {
      const now = Date.now();
      stmtPruneKioskCodes.run(now);

      const code = generatePairingCode();
      const codeHash = sha256Hex(code);
      const expiresAt = now + KIOSK_CODE_TTL_MS;

      stmtInsertKioskCode.run(codeHash, now, expiresAt);

      return res.status(201).json({
        code,
        expiresAt: new Date(expiresAt).toISOString(),
        expiresInSeconds: Math.floor(KIOSK_CODE_TTL_MS / 1000)
      });
    });

    router.post('/pair', requireCsrf, (req, res) => {
      if (!isInitialized()) {
        return res.status(409).json({ error: 'Hub has not been set up yet' });
      }
      const rawCode = typeof req.body?.code === 'string' ? req.body.code : '';
      const normalized = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (normalized.length !== 6) {
        return res.status(401).json({ error: 'Invalid or expired pairing code' });
      }

      const now = Date.now();
      const codeHash = sha256Hex(normalized);
      const result = stmtConsumeKioskCode.run(codeHash, now);
      if (Number(result.changes) !== 1) {
        return res.status(401).json({ error: 'Invalid or expired pairing code' });
      }

      const session = issueSession(req, res, 'kiosk');
      return res.json({
        initialized: true,
        authenticated: true,
        role: session.role,
        csrfToken: session.csrfToken
      });
    });

    router.post('/logout', requireAuth, requireCsrf, (req, res) => {
      stmtDeleteSession.run(req.session.id);
      if (deviceService) deviceService.onSessionRevoked(req.session.id);
      clearSessionCookie(req, res);
      return res.json({ ok: true });
    });

    router.post('/revoke-kiosks', requireParent, requireCsrf, (_req, res) => {
      const info = stmtRevokeKioskSessions.run();
      if (deviceService) deviceService.onAllKiosksRevoked();
      return res.json({ ok: true, revoked: Number(info.changes || 0) });
    });

    router.post('/kiosk-command', requireAuth, requireParent, requireCsrf, (req, res) => {
      const action = typeof req.body?.action === 'string' ? req.body.action.trim().toLowerCase() : '';
      if (!ALLOWED_KIOSK_ACTIONS.has(action)) {
        return res.status(400).json({ error: 'Invalid kiosk command action' });
      }
      if (action === 'reload') {
        kioskCommands.reloadSeq += 1;
      } else if (action === 'screensaver') {
        kioskCommands.screensaverSeq += 1;
      } else if (action === 'night') {
        kioskCommands.nightSeq += 1;
      } else if (action === 'wake') {
        kioskCommands.wakeSeq += 1;
      }
      kioskCommands.updatedAt = Date.now();
      return res.json({
        ok: true,
        action,
        kioskCommands: { ...kioskCommands }
      });
    });

    return router;
  }

  return {
    attachSession,
    requireAuth,
    requireParent,
    requireCsrf,
    createAuthRouter
  };
}
