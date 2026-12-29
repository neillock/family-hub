import { JUKEBOX_SKINS, getSettingsMap } from './db.js';

const CLOCK_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const VALID_SCREEN_STATES = new Set([
  'awake',
  'jukebox',
  'screensaver',
  'sleeping',
  'paused',
  'asleep',
  'home',
  'terminated',
]);
const VALID_SLEEP_STYLES = new Set(['dim-clock', 'pitch-black']);
const VALID_DEVICE_ACTIONS = new Set([
  'pause',
  'resume',
  'sleep',
  'wake',
  'screensaver',
  'reload',
  'ota',
  'terminate',
  'restore',
  'remove',
]);
const VALID_BULK_ACTIONS = new Set([
  'pause_all',
  'resume_all',
  'sleep_all',
  'wake_all',
  'terminate_all',
]);

const ONLINE_THRESHOLD_MS = 90 * 1000;
const TOUCH_THROTTLE_MS = 15 * 1000;

function parseHHMMToMinutes(str, fallbackMinutes) {
  const m = CLOCK_HHMM_RE.exec(String(str || '').trim());
  if (!m) return fallbackMinutes;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinSleepWindow(dateObj, startStr, endStr) {
  const startMin = parseHHMMToMinutes(startStr, 22 * 60);
  const endMin = parseHHMMToMinutes(endStr, 7 * 60);
  if (startMin === endMin) return false;
  const cur = dateObj.getHours() * 60 + dateObj.getMinutes();
  if (startMin < endMin) {
    return cur >= startMin && cur < endMin;
  }
  return cur >= startMin || cur < endMin;
}

export function normalizeIp(req) {
  const raw = String(req?.socket?.remoteAddress || req?.ip || '').trim();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  if (raw === '::1') return '127.0.0.1';
  return raw.slice(0, 64);
}

export function sanitizeScreenState(raw, fallback = 'awake') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'asleep') return 'sleeping';
  return VALID_SCREEN_STATES.has(s) ? s : fallback;
}

export function sanitizeAmoledDeviceId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  if (!cleaned || !cleaned.startsWith('amoled')) {
    return 'amoled-175c';
  }
  return cleaned.slice(0, 32);
}

function detectWebDeviceMeta(uaRaw, role) {
  const ua = String(uaRaw || '').slice(0, 300);
  if (/KFMAWI/i.test(ua)) {
    return { deviceType: 'fire_tablet', model: 'Fire HD 10 (KFMAWI)', defaultName: 'Fire HD 10' };
  }
  if (/KFONWI/i.test(ua)) {
    return { deviceType: 'fire_tablet', model: 'Fire HD 8 (KFONWI)', defaultName: 'Fire HD 8' };
  }
  if (/KF[A-Z0-9]{4,}/i.test(ua)) {
    const match = /KF[A-Z0-9]{4,}/i.exec(ua);
    const code = match ? match[0].toUpperCase() : 'Fire';
    return { deviceType: 'fire_tablet', model: `Fire Tablet (${code})`, defaultName: `Fire Tablet (${code})` };
  }
  if (/Silk\//i.test(ua) || /FamilyHub/i.test(ua)) {
    return { deviceType: 'fire_tablet', model: 'Amazon Fire Tablet', defaultName: 'Fire Tablet' };
  }
  if (/iPhone/i.test(ua)) {
    return { deviceType: 'phone', model: 'iPhone', defaultName: 'iPhone' };
  }
  if (/iPad/i.test(ua)) {
    return {
      deviceType: role === 'kiosk' ? 'fire_tablet' : 'phone',
      model: 'iPad',
      defaultName: 'iPad',
    };
  }
  if (/Android/i.test(ua)) {
    if (role === 'kiosk') {
      return { deviceType: 'fire_tablet', model: 'Android / Fire Tablet', defaultName: 'Wall Tablet' };
    }
    return { deviceType: 'phone', model: 'Android Phone', defaultName: 'Android Phone' };
  }
  if (/Macintosh/i.test(ua)) {
    return { deviceType: 'desktop', model: 'Mac Browser', defaultName: 'Mac Browser' };
  }
  if (/Windows/i.test(ua)) {
    return { deviceType: 'desktop', model: 'Windows Browser', defaultName: 'Windows Browser' };
  }
  return {
    deviceType: role === 'kiosk' ? 'fire_tablet' : 'desktop',
    model: role === 'kiosk' ? 'Display Tablet' : 'Web Browser',
    defaultName: role === 'kiosk' ? 'Wall Tablet' : 'Admin Browser',
  };
}

export function createDeviceService(db) {
  const stmtGetDevice = db.prepare('SELECT * FROM hub_devices WHERE id = ?');
  const stmtListDevices = db.prepare('SELECT * FROM hub_devices ORDER BY created_at ASC');
  const stmtInsertDevice = db.prepare(`
    INSERT INTO hub_devices (
      id, device_type, role, name, model, ip_address, user_agent, firmware_version,
      screen_state, paused, terminated, use_custom_sleep, sleep_enabled,
      sleep_start, sleep_end, sleep_style, screensaver_minutes,
      cmd_seq, last_cmd, reload_seq, screensaver_seq, night_seq, wake_seq,
      created_at, last_seen_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, 0, 0, ?, ?,
      ?, ?, ?, ?,
      0, '', 0, 0, 0, 0,
      ?, ?
    )
  `);
  const stmtTouchDevice = db.prepare(`
    UPDATE hub_devices
    SET ip_address = ?, user_agent = ?, firmware_version = ?, screen_state = ?, last_seen_at = ?
    WHERE id = ?
  `);
  const stmtUpdateMeta = db.prepare(`
    UPDATE hub_devices
    SET model = CASE WHEN model = '' THEN ? ELSE model END,
        device_type = ?
    WHERE id = ?
  `);
  const stmtUpdateConfig = db.prepare(`
    UPDATE hub_devices
    SET name = ?, use_custom_sleep = ?, sleep_enabled = ?, sleep_start = ?,
        sleep_end = ?, sleep_style = ?, screensaver_minutes = ?
    WHERE id = ?
  `);
  const stmtUpdateJukeboxSkin = db.prepare(`
    UPDATE hub_devices SET jukebox_skin = ? WHERE id = ?
  `);
  const stmtUpdateAllowedLights = db.prepare(`
    UPDATE hub_devices SET allowed_lights_json = ? WHERE id = ?
  `);

  function parseAllowedLights(raw) {
    if (!raw) return [];
    let arr = raw;
    if (typeof raw === 'string') {
      try {
        arr = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 80) continue;
      // Accept either 'group:<id>' or a device host identifier (IPv4 / govee id)
      if (!/^(group:[A-Za-z0-9._:-]{1,64}|[A-Za-z0-9._:-]{1,64})$/.test(trimmed)) continue;
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
      if (out.length >= 40) break;
    }
    return out;
  }
  const stmtSetPaused = db.prepare(`
    UPDATE hub_devices
    SET paused = ?, cmd_seq = cmd_seq + 1, last_cmd = ?,
        night_seq = night_seq + ?, wake_seq = wake_seq + ?
    WHERE id = ?
  `);
  const stmtBumpCommand = db.prepare(`
    UPDATE hub_devices
    SET cmd_seq = cmd_seq + 1, last_cmd = ?,
        reload_seq = reload_seq + ?,
        screensaver_seq = screensaver_seq + ?,
        night_seq = night_seq + ?,
        wake_seq = wake_seq + ?,
        paused = CASE WHEN ? = 1 THEN 0 ELSE paused END
    WHERE id = ?
  `);
  const stmtSetTerminated = db.prepare(`
    UPDATE hub_devices
    SET terminated = ?, paused = ?, screen_state = CASE WHEN ? = 1 THEN 'terminated' ELSE screen_state END,
        cmd_seq = cmd_seq + 1, last_cmd = ?
    WHERE id = ?
  `);
  const stmtDeleteDevice = db.prepare('DELETE FROM hub_devices WHERE id = ?');
  const stmtDeleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
  const stmtGetSession = db.prepare('SELECT id, role, created_at, expires_at FROM sessions WHERE id = ?');
  const stmtListActiveSessions = db.prepare(
    'SELECT id, role, created_at, expires_at FROM sessions WHERE expires_at > ?'
  );
  const stmtCountSameName = db.prepare(
    'SELECT COUNT(*) AS count FROM hub_devices WHERE name LIKE ? AND terminated = 0'
  );

  // In-memory write throttle: deviceId -> { at, ip, screenState, fw }
  const touchCache = new Map();

  function pickUniqueName(baseName) {
    const row = stmtCountSameName.get(`${baseName}%`);
    const count = Number(row?.count || 0);
    if (count <= 0) return baseName;
    return `${baseName} #${count + 1}`;
  }

  function resolveEffectiveSleep(row, globalSettings) {
    const useCustom = Boolean(row.use_custom_sleep) || row.role === 'amoled';
    if (useCustom) {
      return {
        sleepEnabled: Boolean(row.sleep_enabled),
        sleepStart: CLOCK_HHMM_RE.test(row.sleep_start || '') ? row.sleep_start : '22:00',
        sleepEnd: CLOCK_HHMM_RE.test(row.sleep_end || '') ? row.sleep_end : '07:00',
        sleepStyle: VALID_SLEEP_STYLES.has(row.sleep_style) ? row.sleep_style : 'dim-clock',
        screensaverMinutes: Math.max(0, Math.min(120, Number(row.screensaver_minutes) || 0)),
      };
    }
    return {
      sleepEnabled: globalSettings.nightModeEnabled !== false,
      sleepStart: globalSettings.nightModeStart || '22:00',
      sleepEnd: globalSettings.nightModeEnd || '07:00',
      sleepStyle: globalSettings.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
      screensaverMinutes: Math.max(0, Number(globalSettings.screensaverMinutes) || 0),
    };
  }

  function ensureWebDevice(session, req, { screenState } = {}) {
    if (!session || !session.id) return null;
    const now = Date.now();
    const ip = normalizeIp(req);
    const ua = String(req?.get?.('user-agent') || '').slice(0, 300);
    const meta = detectWebDeviceMeta(ua, session.role);
    const existing = stmtGetDevice.get(session.id);

    if (!existing) {
      const gs = getSettingsMap(db);
      const name = pickUniqueName(meta.defaultName);
      const cleanState = sanitizeScreenState(screenState, 'awake');
      stmtInsertDevice.run(
        session.id,
        meta.deviceType,
        session.role,
        name,
        meta.model,
        ip,
        ua,
        '',
        cleanState,
        0,
        gs.nightModeEnabled !== false ? 1 : 0,
        gs.nightModeStart || '22:00',
        gs.nightModeEnd || '07:00',
        gs.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
        Math.max(0, Number(gs.screensaverMinutes) || 5),
        now,
        now
      );
      touchCache.set(session.id, { at: now, ip, screenState: cleanState, fw: '' });
      return stmtGetDevice.get(session.id);
    }

    // Backfill model/type if created from dormant session row before UA was seen
    if (!existing.model && meta.model) {
      stmtUpdateMeta.run(meta.model, meta.deviceType, session.id);
    }

    const cleanState = screenState
      ? sanitizeScreenState(screenState, existing.screen_state || 'awake')
      : existing.screen_state || 'awake';

    const cached = touchCache.get(session.id);
    const changed =
      !cached ||
      now - cached.at >= TOUCH_THROTTLE_MS ||
      cached.ip !== ip ||
      cached.screenState !== cleanState;

    if (changed) {
      stmtTouchDevice.run(
        ip || existing.ip_address || '',
        ua || existing.user_agent || '',
        existing.firmware_version || '',
        cleanState,
        now,
        session.id
      );
      touchCache.set(session.id, { at: now, ip, screenState: cleanState, fw: '' });
      return stmtGetDevice.get(session.id);
    }
    return existing;
  }

  function touchAmoledDevice(req, { deviceId, screenState, firmwareVersion } = {}) {
    const id = sanitizeAmoledDeviceId(deviceId || req?.get?.('x-device-id'));
    const now = Date.now();
    const ip = normalizeIp(req);
    const ua = String(req?.get?.('user-agent') || 'ESP32-S3-AMOLED').slice(0, 200);
    const fw = String(firmwareVersion || req?.get?.('x-firmware-sha') || '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .slice(0, 32);
    const existing = stmtGetDevice.get(id);

    if (!existing) {
      const gs = getSettingsMap(db);
      const name = pickUniqueName('AMOLED Jukebox (1.75C)');
      const cleanState = sanitizeScreenState(screenState, 'awake');
      stmtInsertDevice.run(
        id,
        'amoled',
        'amoled',
        name,
        'Waveshare ESP32-S3 AMOLED 1.75C',
        ip,
        ua,
        fw,
        cleanState,
        1, // AMOLED always has its own independent sleep schedule
        gs.nightModeEnabled !== false ? 1 : 0,
        gs.nightModeStart || '22:00',
        gs.nightModeEnd || '07:00',
        'pitch-black',
        15, // Auto-sleep after 15 mins idle when nothing is playing to prevent AMOLED burn-in
        now,
        now
      );
      touchCache.set(id, { at: now, ip, screenState: cleanState, fw });
      return stmtGetDevice.get(id);
    }

    const cleanState = screenState
      ? sanitizeScreenState(screenState, existing.screen_state || 'awake')
      : existing.terminated
        ? 'terminated'
        : existing.screen_state || 'awake';

    const cached = touchCache.get(id);
    const changed =
      !cached ||
      now - cached.at >= TOUCH_THROTTLE_MS ||
      cached.ip !== ip ||
      cached.screenState !== cleanState ||
      (fw && cached.fw !== fw);

    if (changed) {
      stmtTouchDevice.run(
        ip || existing.ip_address || '',
        ua || existing.user_agent || '',
        fw || existing.firmware_version || '',
        cleanState,
        now,
        id
      );
      touchCache.set(id, { at: now, ip, screenState: cleanState, fw: fw || existing.firmware_version || '' });
      return stmtGetDevice.get(id);
    }
    return existing;
  }

  function getAmoledRuntimeControl(row) {
    if (!row) {
      return {
        paused: false,
        terminated: false,
        sleepNow: false,
        idleSleepMin: 0,
        cmdSeq: 0,
        cmd: '',
      };
    }
    const gs = getSettingsMap(db);
    const eff = resolveEffectiveSleep(row, gs);
    const sleepNow = eff.sleepEnabled
      ? isWithinSleepWindow(new Date(), eff.sleepStart, eff.sleepEnd)
      : false;
    return {
      paused: Boolean(row.paused),
      terminated: Boolean(row.terminated),
      sleepNow,
      sleepEnabled: eff.sleepEnabled,
      sleepStart: eff.sleepStart,
      sleepEnd: eff.sleepEnd,
      idleSleepMin: eff.screensaverMinutes,
      cmdSeq: Number(row.cmd_seq || 0),
      cmd: String(row.last_cmd || ''),
    };
  }

  function getWebDeviceStatusPayload(session, req, { screenState } = {}) {
    const row = ensureWebDevice(session, req, { screenState });
    if (!row) return null;
    const gs = getSettingsMap(db);
    const eff = resolveEffectiveSleep(row, gs);
    return {
      id: row.id,
      name: row.name,
      deviceType: row.device_type,
      paused: Boolean(row.paused),
      jukeboxSkin: JUKEBOX_SKINS.includes(row.jukebox_skin)
        ? row.jukebox_skin
        : gs.jukeboxSkin || 'black-frame',
      allowedLights: parseAllowedLights(row.allowed_lights_json),
      useCustomSleep: Boolean(row.use_custom_sleep),
      sleepEnabled: eff.sleepEnabled,
      sleepStart: eff.sleepStart,
      sleepEnd: eff.sleepEnd,
      sleepStyle: eff.sleepStyle,
      screensaverMinutes: eff.screensaverMinutes,
      commands: {
        reloadSeq: Number(row.reload_seq || 0),
        screensaverSeq: Number(row.screensaver_seq || 0),
        nightSeq: Number(row.night_seq || 0),
        wakeSeq: Number(row.wake_seq || 0),
      },
    };
  }

  function formatDeviceRow(row, { globalSettings, currentSessionId, nowMs }) {
    const eff = resolveEffectiveSleep(row, globalSettings);
    const lastSeenMs = Number(row.last_seen_at || 0);
    const isTerminated = Boolean(row.terminated);
    const online = !isTerminated && nowMs - lastSeenMs < ONLINE_THRESHOLD_MS;
    const inScheduledSleep =
      eff.sleepEnabled && isWithinSleepWindow(new Date(nowMs), eff.sleepStart, eff.sleepEnd);

    return {
      id: row.id,
      deviceType: row.device_type,
      role: row.role,
      name: row.name,
      model: row.model || '',
      ipAddress: row.ip_address || '',
      firmwareVersion: row.firmware_version || '',
      screenState: isTerminated
        ? 'terminated'
        : row.paused
          ? 'paused'
          : row.screen_state || 'awake',
      online,
      isCurrentSession: Boolean(currentSessionId && row.id === currentSessionId),
      paused: Boolean(row.paused),
      terminated: isTerminated,
      inScheduledSleep,
      useCustomSleep: Boolean(row.use_custom_sleep) || row.role === 'amoled',
      sleepEnabled: Boolean(row.sleep_enabled),
      sleepStart: row.sleep_start || '22:00',
      sleepEnd: row.sleep_end || '07:00',
      sleepStyle: VALID_SLEEP_STYLES.has(row.sleep_style) ? row.sleep_style : 'dim-clock',
      screensaverMinutes: Math.max(0, Number(row.screensaver_minutes) || 0),
      jukeboxSkin: JUKEBOX_SKINS.includes(row.jukebox_skin)
        ? row.jukebox_skin
        : globalSettings.jukeboxSkin || 'black-frame',
      allowedLights: parseAllowedLights(row.allowed_lights_json),
      effectiveSleep: eff,
      createdAt: Number(row.created_at || 0),
      lastSeenAt: lastSeenMs,
    };
  }

  function listDevices(currentSessionId = null) {
    const nowMs = Date.now();
    const globalSettings = getSettingsMap(db);

    // Ensure every active session row has a hub_devices entry (even if not polled since server restart)
    const activeSessions = stmtListActiveSessions.all(nowMs);
    const activeSessionIds = new Set(activeSessions.map((s) => s.id));

    for (const sess of activeSessions) {
      if (!stmtGetDevice.get(sess.id)) {
        const defaultName = pickUniqueName(sess.role === 'kiosk' ? 'Paired Tablet' : 'Parent Device');
        stmtInsertDevice.run(
          sess.id,
          sess.role === 'kiosk' ? 'fire_tablet' : 'phone',
          sess.role,
          defaultName,
          '',
          '',
          '',
          '',
          'awake',
          0,
          globalSettings.nightModeEnabled !== false ? 1 : 0,
          globalSettings.nightModeStart || '22:00',
          globalSettings.nightModeEnd || '07:00',
          globalSettings.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
          Math.max(0, Number(globalSettings.screensaverMinutes) || 5),
          Number(sess.created_at || nowMs),
          Number(sess.created_at || nowMs)
        );
      }
    }

    const rows = stmtListDevices.all();
    const mapped = [];
    for (const row of rows) {
      // Mark web sessions whose session row is gone as terminated
      if (row.role !== 'amoled' && !row.terminated && !activeSessionIds.has(row.id)) {
        stmtSetTerminated.run(1, 0, 1, 'expired', row.id);
        row.terminated = 1;
        row.paused = 0;
        row.screen_state = 'terminated';
      }
      mapped.push(formatDeviceRow(row, { globalSettings, currentSessionId, nowMs }));
    }

    // Sort: active display devices first (Fire tablets, AMOLED), then Parent phones, then terminated at bottom
    const typeRank = { fire_tablet: 0, amoled: 1, phone: 2, desktop: 3 };
    mapped.sort((a, b) => {
      if (a.terminated !== b.terminated) return a.terminated ? 1 : -1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      const ra = typeRank[a.deviceType] ?? 9;
      const rb = typeRank[b.deviceType] ?? 9;
      if (ra !== rb) return ra - rb;
      return b.lastSeenAt - a.lastSeenAt;
    });

    return mapped;
  }

  function updateDevice(id, patch, currentSessionId = null) {
    const existing = stmtGetDevice.get(id);
    if (!existing) {
      const err = new Error('Device not found');
      err.status = 404;
      throw err;
    }

    let nextName = existing.name;
    if (patch.name !== undefined) {
      const cleaned = String(patch.name || '').trim().slice(0, 48);
      if (cleaned.length < 1) {
        const err = new Error('Device name cannot be empty');
        err.status = 400;
        throw err;
      }
      nextName = cleaned;
    }

    const nextUseCustom =
      existing.role === 'amoled'
        ? 1
        : patch.useCustomSleep !== undefined
          ? patch.useCustomSleep
            ? 1
            : 0
          : existing.use_custom_sleep;

    const nextSleepEnabled =
      patch.sleepEnabled !== undefined ? (patch.sleepEnabled ? 1 : 0) : existing.sleep_enabled;

    let nextSleepStart = existing.sleep_start || '22:00';
    if (patch.sleepStart !== undefined) {
      const s = String(patch.sleepStart || '').trim();
      if (!CLOCK_HHMM_RE.test(s)) {
        const err = new Error('sleepStart must be in HH:MM format');
        err.status = 400;
        throw err;
      }
      nextSleepStart = s;
    }

    let nextSleepEnd = existing.sleep_end || '07:00';
    if (patch.sleepEnd !== undefined) {
      const s = String(patch.sleepEnd || '').trim();
      if (!CLOCK_HHMM_RE.test(s)) {
        const err = new Error('sleepEnd must be in HH:MM format');
        err.status = 400;
        throw err;
      }
      nextSleepEnd = s;
    }

    let nextSleepStyle = existing.sleep_style || 'dim-clock';
    if (patch.sleepStyle !== undefined) {
      const s = String(patch.sleepStyle || '').trim();
      if (!VALID_SLEEP_STYLES.has(s)) {
        const err = new Error('Invalid sleepStyle');
        err.status = 400;
        throw err;
      }
      nextSleepStyle = s;
    }

    let nextScreensaver = Number(existing.screensaver_minutes || 0);
    if (patch.screensaverMinutes !== undefined) {
      const n = Number(patch.screensaverMinutes);
      if (!Number.isFinite(n) || n < 0 || n > 120) {
        const err = new Error('screensaverMinutes must be between 0 and 120');
        err.status = 400;
        throw err;
      }
      nextScreensaver = Math.round(n);
    }

    stmtUpdateConfig.run(
      nextName,
      nextUseCustom,
      nextSleepEnabled,
      nextSleepStart,
      nextSleepEnd,
      nextSleepStyle,
      nextScreensaver,
      id
    );

    if (patch.jukeboxSkin !== undefined) {
      const s = String(patch.jukeboxSkin || '').trim().toLowerCase();
      if (s === '' || JUKEBOX_SKINS.includes(s)) {
        stmtUpdateJukeboxSkin.run(s, id);
      }
    }

    if (patch.allowedLights !== undefined) {
      if (!Array.isArray(patch.allowedLights)) {
        const err = new Error('allowedLights must be an array');
        err.status = 400;
        throw err;
      }
      const cleaned = parseAllowedLights(patch.allowedLights);
      stmtUpdateAllowedLights.run(JSON.stringify(cleaned), id);
    }

    const updated = stmtGetDevice.get(id);
    return formatDeviceRow(updated, {
      globalSettings: getSettingsMap(db),
      currentSessionId,
      nowMs: Date.now(),
    });
  }

  function runDeviceAction(id, rawAction, { currentSessionId = null } = {}) {
    const action = String(rawAction || '').trim().toLowerCase();
    if (!VALID_DEVICE_ACTIONS.has(action)) {
      const err = new Error('Invalid device action');
      err.status = 400;
      throw err;
    }
    const existing = stmtGetDevice.get(id);
    if (!existing) {
      const err = new Error('Device not found');
      err.status = 404;
      throw err;
    }

    if (action === 'terminate') {
      if (currentSessionId && id === currentSessionId) {
        const err = new Error('Cannot terminate your current admin session — use Sign Out instead');
        err.status = 400;
        throw err;
      }
      if (existing.role !== 'amoled') {
        stmtDeleteSession.run(id);
      }
      stmtSetTerminated.run(1, existing.role === 'amoled' ? 1 : 0, 1, 'terminate', id);
      touchCache.delete(id);
    } else if (action === 'restore') {
      if (existing.role !== 'amoled') {
        const err = new Error('Only AMOLED devices can be re-authorised remotely; pair tablets with a code');
        err.status = 400;
        throw err;
      }
      stmtSetTerminated.run(0, 0, 0, 'wake', id);
      touchCache.delete(id);
    } else if (action === 'remove') {
      if (currentSessionId && id === currentSessionId) {
        const err = new Error('Cannot remove your current admin session');
        err.status = 400;
        throw err;
      }
      if (existing.role !== 'amoled') {
        stmtDeleteSession.run(id);
      }
      stmtDeleteDevice.run(id);
      touchCache.delete(id);
      return { ok: true, action, removed: true, id };
    } else if (action === 'pause') {
      stmtSetPaused.run(1, 'pause', 1, 0, id);
    } else if (action === 'resume') {
      stmtSetPaused.run(0, 'wake', 0, 1, id);
    } else if (action === 'sleep') {
      stmtBumpCommand.run('sleep', 0, 0, 1, 0, 0, id);
    } else if (action === 'wake') {
      stmtBumpCommand.run('wake', 0, 0, 0, 1, 1, id);
    } else if (action === 'screensaver') {
      stmtBumpCommand.run('screensaver', 0, 1, 0, 0, 1, id);
    } else if (action === 'reload') {
      stmtBumpCommand.run('reload', 1, 0, 0, 0, 0, id);
    } else if (action === 'ota') {
      stmtBumpCommand.run('ota', 0, 0, 0, 0, 0, id);
    }

    const updated = stmtGetDevice.get(id);
    return {
      ok: true,
      action,
      device: updated
        ? formatDeviceRow(updated, {
            globalSettings: getSettingsMap(db),
            currentSessionId,
            nowMs: Date.now(),
          })
        : null,
    };
  }

  function runBulkAction(rawAction, { currentSessionId = null } = {}) {
    const action = String(rawAction || '').trim().toLowerCase();
    if (!VALID_BULK_ACTIONS.has(action)) {
      const err = new Error('Invalid bulk device action');
      err.status = 400;
      throw err;
    }

    const rows = stmtListDevices.all();
    let affected = 0;

    for (const row of rows) {
      if (row.terminated) continue;
      if (currentSessionId && row.id === currentSessionId) continue;

      if (action === 'pause_all') {
        if (row.role === 'kiosk' || row.role === 'amoled') {
          stmtSetPaused.run(1, 'pause', 1, 0, row.id);
          affected += 1;
        }
      } else if (action === 'resume_all' || action === 'wake_all') {
        if (row.role === 'kiosk' || row.role === 'amoled') {
          stmtSetPaused.run(0, 'wake', 0, 1, row.id);
          affected += 1;
        }
      } else if (action === 'sleep_all') {
        if (row.role === 'kiosk' || row.role === 'amoled') {
          stmtBumpCommand.run('sleep', 0, 0, 1, 0, 0, row.id);
          affected += 1;
        }
      } else if (action === 'terminate_all') {
        if (row.role !== 'amoled') {
          stmtDeleteSession.run(row.id);
        }
        stmtSetTerminated.run(1, row.role === 'amoled' ? 1 : 0, 1, 'terminate', row.id);
        touchCache.delete(row.id);
        affected += 1;
      }
    }

    return {
      ok: true,
      action,
      affected,
      devices: listDevices(currentSessionId),
    };
  }

  function onSessionRevoked(sessionId) {
    if (!sessionId) return;
    const existing = stmtGetDevice.get(sessionId);
    if (existing && existing.role !== 'amoled') {
      stmtSetTerminated.run(1, 0, 1, 'logout', sessionId);
      touchCache.delete(sessionId);
    }
  }

  function onAllKiosksRevoked() {
    const rows = stmtListDevices.all();
    for (const row of rows) {
      if (row.role === 'kiosk' && !row.terminated) {
        stmtSetTerminated.run(1, 0, 1, 'terminate', row.id);
        touchCache.delete(row.id);
      }
    }
  }

  function setDeviceJukeboxSkin(deviceId, skin) {
    if (!deviceId || !JUKEBOX_SKINS.includes(skin)) return false;
    const info = stmtUpdateJukeboxSkin.run(skin, deviceId);
    return Number(info.changes || 0) > 0;
  }

  return {
    ensureWebDevice,
    touchAmoledDevice,
    getAmoledRuntimeControl,
    getWebDeviceStatusPayload,
    setDeviceJukeboxSkin,
    listDevices,
    updateDevice,
    runDeviceAction,
    runBulkAction,
    onSessionRevoked,
    onAllKiosksRevoked,
    hasSession: (id) => Boolean(stmtGetSession.get(id)),
  };
}
