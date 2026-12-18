import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './db.js';

function isAllowedClientIpv4(ip, { allowTailscale = true } = {}) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (allowTailscale && a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
  return false;
}

/**
 * Returns true ONLY if the TCP peer IP is loopback, RFC1918 private LAN,
 * IPv6 ULA/link-local, or (optionally) Tailscale CGNAT (100.64.0.0/10).
 * Public internet IPs and cloud metadata (169.254.x.x) always return false.
 */
export function isLocalLanClientIp(rawAddress, { allowTailscale = true } = {}) {
  if (typeof rawAddress !== 'string' || !rawAddress.trim()) {
    return false;
  }
  // Strip IPv6 zone index (e.g. fe80::1%en0)
  const ip = rawAddress.trim().toLowerCase().split('%')[0];
  const family = net.isIP(ip);

  if (family === 4) {
    return isAllowedClientIpv4(ip, { allowTailscale });
  }
  if (family === 6) {
    if (ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) {
        return isAllowedClientIpv4(mapped, { allowTailscale });
      }
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo)) {
          const dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isAllowedClientIpv4(dotted, { allowTailscale });
        }
      }
      return false;
    }
    const firstHextet = Number.parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return false;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // IPv6 ULA (fc00::/7)
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // IPv6 Link-Local (fe80::/10)
    return false;
  }
  return false;
}

/**
 * Express middleware that blocks any request arriving from outside the local
 * home network (protects against accidental router port-forwarding or public VPS exposure).
 * Inspects req.socket.remoteAddress directly so X-Forwarded-For cannot spoof it.
 */
export function createLanOnlyMiddleware(options = {}) {
  const allowPublic =
    options.allowPublic !== undefined
      ? Boolean(options.allowPublic)
      : process.env.ALLOW_PUBLIC_ACCESS === 'true';
  const allowTailscale =
    options.allowTailscale !== undefined
      ? Boolean(options.allowTailscale)
      : process.env.ALLOW_TAILSCALE_SUBNET !== 'false';

  if (allowPublic) {
    console.warn(
      '[SECURITY WARNING] ALLOW_PUBLIC_ACCESS=true is set! Family Hub is designed for local home networks or VPNs (Tailscale/WireGuard), not direct public internet exposure.'
    );
  }

  return function lanOnlyGuard(req, res, next) {
    if (allowPublic) {
      return next();
    }
    const remoteIp = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
    if (isLocalLanClientIp(remoteIp, { allowTailscale })) {
      return next();
    }
    if (req.path && req.path.startsWith('/api/')) {
      return res.status(403).json({
        error: 'Access restricted to your local home network (LAN/VPN only).',
      });
    }
    return res
      .status(403)
      .type('text/plain')
      .send('403 Forbidden — Family Hub is restricted to your local home network.');
  };
}

export function loadOrCreateMasterSecret(dataDir = DATA_DIR, explicitSecret) {
  if (typeof explicitSecret === 'string' && explicitSecret.trim().length >= 32) {
    return explicitSecret.trim();
  }
  const envSecret = process.env.SESSION_SECRET;
  if (typeof envSecret === 'string' && envSecret.trim().length >= 32) {
    return envSecret.trim();
  }

  if (dataDir === DATA_DIR) {
    ensureDataDir();
  } else {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  const secretPath = path.join(dataDir, '.session_secret');
  try {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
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
      // Best effort
    }
    return generated;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    throw err;
  }
}

function deriveAesKey(masterSecret, saltBuf, purpose) {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(masterSecret, 'utf8'),
      saltBuf,
      Buffer.from(purpose, 'utf8'),
      32
    )
  );
}

export function isEncryptedEnvelope(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      obj.v === 1 &&
      obj.alg === 'aes-256-gcm' &&
      typeof obj.salt === 'string' &&
      typeof obj.iv === 'string' &&
      typeof obj.tag === 'string' &&
      typeof obj.ciphertext === 'string'
  );
}

export function encryptJsonObject(obj, masterSecret, purpose = 'family-hub-secret-v1') {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveAesKey(masterSecret, salt, purpose);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptJsonObject(envelope, masterSecret, purpose = 'family-hub-secret-v1') {
  if (!isEncryptedEnvelope(envelope)) {
    return null;
  }
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    return null;
  }
  const key = deriveAesKey(masterSecret, salt, purpose);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = JSON.parse(decrypted.toString('utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

export function writeEncryptedJsonAtomic(filePath, obj, masterSecret, purpose) {
  const dir = path.dirname(filePath);
  if (dir === DATA_DIR) {
    ensureDataDir();
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const envelope = encryptJsonObject(obj, masterSecret, purpose);
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best effort
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Reads an AES-256-GCM encrypted JSON file. If a legacy plaintext JSON file
 * is encountered (e.g. during upgrade), parses it and transparently re-writes
 * it encrypted in place so users don't lose existing OAuth sessions.
 */
export function readEncryptedOrLegacyJson(
  filePath,
  masterSecret,
  purpose,
  { migrateLegacy = true } = {}
) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (isEncryptedEnvelope(parsed)) {
    return decryptJsonObject(parsed, masterSecret, purpose);
  }
  if (migrateLegacy) {
    try {
      writeEncryptedJsonAtomic(filePath, parsed, masterSecret, purpose);
    } catch {
      // Best effort migration; still return parsed legacy data
    }
  }
  return parsed;
}
