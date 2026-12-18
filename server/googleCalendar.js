import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir, withTransaction } from './db.js';
import {
  loadOrCreateMasterSecret,
  readEncryptedOrLegacyJson,
  writeEncryptedJsonAtomic,
} from './security.js';

const GOOGLE_TOKEN_ENC_PURPOSE = 'family-hub-google-tokens-v1';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_API_BASE = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const DEFAULT_REDIRECT_URI = 'http://localhost:3456/api/google/callback';
const STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 60 * 1000;
const AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_ATTENDEES = 25;
const MAX_LOCAL_RECURRENCE_OCCURRENCES = 365;
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;
const VALID_RRULE_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const VALID_RRULE_DAY_SET = new Set(VALID_RRULE_DAYS);
const JS_DAY_TO_RRULE = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function parseRecurrence(raw, startDateStr) {
  if (!raw || !raw.enabled) return null;
  const rawDays = Array.isArray(raw.days) ? raw.days : [];
  const picked = new Set();
  for (const d of rawDays) {
    if (typeof d === 'string') {
      const code = d.trim().toUpperCase();
      if (VALID_RRULE_DAY_SET.has(code)) picked.add(code);
    }
  }
  const days = VALID_RRULE_DAYS.filter((code) => picked.has(code));
  if (days.length === 0) {
    throw new GoogleCalendarError('Select at least one day of the week to repeat on', 400, 'INVALID_RECURRENCE');
  }

  const until = typeof raw.until === 'string' ? raw.until.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) {
    throw new GoogleCalendarError('Repeat end date must be a valid date (YYYY-MM-DD)', 400, 'INVALID_RECURRENCE');
  }
  const startOnly = String(startDateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startOnly)) {
    throw new GoogleCalendarError('Valid start date is required for repeating events', 400, 'INVALID_RECURRENCE');
  }
  if (until < startOnly) {
    throw new GoogleCalendarError('Repeat end date must be on or after the start date', 400, 'INVALID_RECURRENCE');
  }

  const startMs = Date.UTC(
    Number(startOnly.slice(0, 4)),
    Number(startOnly.slice(5, 7)) - 1,
    Number(startOnly.slice(8, 10))
  );
  const untilMs = Date.UTC(
    Number(until.slice(0, 4)),
    Number(until.slice(5, 7)) - 1,
    Number(until.slice(8, 10))
  );
  if (untilMs - startMs > 731 * 24 * 60 * 60 * 1000) {
    throw new GoogleCalendarError('Repeat range cannot exceed 2 years', 400, 'INVALID_RECURRENCE');
  }

  // Compute all matching YYYY-MM-DD dates in [startOnly, until]
  const matchingDates = [];
  const cur = new Date(startMs);
  while (cur.getTime() <= untilMs) {
    const code = JS_DAY_TO_RRULE[cur.getUTCDay()];
    if (picked.has(code)) {
      matchingDates.push(cur.toISOString().slice(0, 10));
      if (matchingDates.length > MAX_LOCAL_RECURRENCE_OCCURRENCES) {
        throw new GoogleCalendarError(
          `Repeating event exceeds ${MAX_LOCAL_RECURRENCE_OCCURRENCES} occurrences — choose a shorter date range`,
          400,
          'TOO_MANY_OCCURRENCES'
        );
      }
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  if (matchingDates.length === 0) {
    throw new GoogleCalendarError(
      'None of the selected weekdays fall between the start and end dates',
      400,
      'NO_MATCHING_DAYS'
    );
  }

  return {
    days,
    until,
    firstDate: matchingDates[0],
    matchingDates,
  };
}

function shiftIsoToDate(isoStr, targetDateStr) {
  const baseDate = new Date(isoStr);
  if (Number.isNaN(baseDate.getTime())) return isoStr;
  const origDateStr = isoStr.slice(0, 10);
  if (origDateStr === targetDateStr) return isoStr;
  const origUtc = Date.UTC(
    Number(origDateStr.slice(0, 4)),
    Number(origDateStr.slice(5, 7)) - 1,
    Number(origDateStr.slice(8, 10))
  );
  const targetUtc = Date.UTC(
    Number(targetDateStr.slice(0, 4)),
    Number(targetDateStr.slice(5, 7)) - 1,
    Number(targetDateStr.slice(8, 10))
  );
  const deltaMs = targetUtc - origUtc;
  return new Date(baseDate.getTime() + deltaMs).toISOString();
}

export class GoogleCalendarError extends Error {
  constructor(message, statusCode = 500, code = 'GOOGLE_CALENDAR_ERROR') {
    super(message);
    this.name = 'GoogleCalendarError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function sha256Base64Url(input) {
  return base64Url(crypto.createHash('sha256').update(input).digest());
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function addOneDayDateOnly(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return d.toISOString().slice(0, 10);
}

function subtractOneDayDateOnly(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1));
  return d.toISOString().slice(0, 10);
}

export function parseAttendees(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const pieces = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        pieces.push(...item.split(/[\n,;]+/));
      } else if (item && typeof item.email === 'string') {
        pieces.push(item.email);
      }
    }
  } else if (typeof raw === 'string') {
    pieces.push(...raw.split(/[\n,;]+/));
  } else {
    throw new GoogleCalendarError('Attendees must be a list of email addresses', 400, 'INVALID_ATTENDEES');
  }

  const seen = new Set();
  const out = [];
  for (const part of pieces) {
    const email = part.trim().toLowerCase();
    if (!email) continue;
    if (email.length > 160 || !EMAIL_RE.test(email)) {
      throw new GoogleCalendarError(`Invalid guest email address: ${part.trim().slice(0, 40)}`, 400, 'INVALID_EMAIL');
    }
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ email });
    if (out.length > MAX_ATTENDEES) {
      throw new GoogleCalendarError(`At most ${MAX_ATTENDEES} guests can be invited per event`, 400, 'TOO_MANY_ATTENDEES');
    }
  }
  return out;
}

export function mapGoogleCalendarRow(row) {
  return {
    id: row.id,
    summary: row.summary,
    accessRole: row.access_role || 'reader',
    canWrite: row.access_role === 'owner' || row.access_role === 'writer',
    backgroundColor: row.background_color || '#10B981',
    memberId: row.member_id === null ? null : Number(row.member_id),
    enabled: Boolean(row.enabled),
    isPrimary: Boolean(row.is_primary),
    lastSyncedAt: row.last_synced_at || null,
    lastError: row.last_error || null,
  };
}

export function createGoogleCalendarService(db, options = {}) {
  const tokenPath = options.tokenPath || path.join(DATA_DIR, 'google_calendar_tokens.json');
  const integrationsConfig = options.integrationsConfig || null;
  const masterSecret = loadOrCreateMasterSecret(path.dirname(tokenPath), options.masterSecret);
  const pendingStates = new Map();
  let refreshPromise = null;
  let syncTimer = null;
  let syncInProgress = false;
  let lastGlobalSyncAt = null;
  let lastGlobalError = null;

  const stmtListCalendars = db.prepare(
    'SELECT id, summary, access_role, background_color, member_id, enabled, is_primary, last_synced_at, last_error, updated_at FROM google_calendars ORDER BY is_primary DESC, summary COLLATE NOCASE ASC'
  );
  const stmtGetCalendar = db.prepare(
    'SELECT id, summary, access_role, background_color, member_id, enabled, is_primary, last_synced_at, last_error, updated_at FROM google_calendars WHERE id = ?'
  );
  const stmtUpsertCalendar = db.prepare(
    `INSERT INTO google_calendars (id, summary, access_role, background_color, member_id, enabled, is_primary, last_synced_at, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET
       summary = excluded.summary,
       access_role = excluded.access_role,
       background_color = excluded.background_color,
       is_primary = excluded.is_primary,
       updated_at = excluded.updated_at`
  );
  const stmtUpdateCalendarConfig = db.prepare(
    'UPDATE google_calendars SET enabled = ?, member_id = ?, updated_at = ? WHERE id = ?'
  );
  const stmtUpdateCalendarSyncOk = db.prepare(
    'UPDATE google_calendars SET last_synced_at = ?, last_error = NULL, updated_at = ? WHERE id = ?'
  );
  const stmtUpdateCalendarSyncErr = db.prepare(
    'UPDATE google_calendars SET last_error = ?, updated_at = ? WHERE id = ?'
  );
  const stmtDeleteAllCalendars = db.prepare('DELETE FROM google_calendars');
  const stmtDeleteEventsByGoogleCal = db.prepare('DELETE FROM events WHERE google_calendar_id = ?');
  const stmtDeleteAllGoogleEvents = db.prepare('DELETE FROM events WHERE google_calendar_id IS NOT NULL');
  const stmtInsertGoogleEvent = db.prepare(
    `INSERT INTO events (title, member_id, start_time, end_time, all_day, location, notes, feed_id, external_uid, created_at, google_calendar_id, google_event_id, attendees_json, can_edit, visibility, event_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const stmtGetDefaultMember = db.prepare(
    "SELECT id FROM members WHERE role = 'parent' ORDER BY sort_order ASC, id ASC LIMIT 1"
  );
  const stmtGetMember = db.prepare('SELECT id FROM members WHERE id = ?');

  function getConfig() {
    if (integrationsConfig) {
      const cfg = integrationsConfig.getGoogleConfig();
      return {
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
        redirectUri: cfg.redirectUri || DEFAULT_REDIRECT_URI,
        configured: Boolean(cfg.clientId && cfg.clientSecret),
      };
    }
    const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const redirectUri = (process.env.GOOGLE_REDIRECT_URI || DEFAULT_REDIRECT_URI).trim();
    return {
      clientId,
      clientSecret,
      redirectUri,
      configured: Boolean(clientId && clientSecret),
    };
  }

  function readTokens() {
    try {
      const parsed = readEncryptedOrLegacyJson(
        tokenPath,
        masterSecret,
        GOOGLE_TOKEN_ENC_PURPOSE,
        { migrateLegacy: true }
      );
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  function saveTokens(tokens) {
    writeEncryptedJsonAtomic(tokenPath, tokens, masterSecret, GOOGLE_TOKEN_ENC_PURPOSE);
  }

  function deleteTokens() {
    try {
      fs.unlinkSync(tokenPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }

  function prunePendingStates() {
    const now = Date.now();
    for (const [key, entry] of pendingStates.entries()) {
      if (entry.expiresAt <= now) {
        pendingStates.delete(key);
      }
    }
  }

  function createAuthUrl() {
    const cfg = getConfig();
    if (!cfg.configured) {
      throw new GoogleCalendarError(
        'Google Calendar is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env on the Pi.',
        400,
        'NOT_CONFIGURED'
      );
    }

    prunePendingStates();
    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = base64Url(crypto.randomBytes(48));
    const codeChallenge = sha256Base64Url(codeVerifier);

    pendingStates.set(state, {
      codeVerifier,
      redirectUri: cfg.redirectUri,
      expiresAt: Date.now() + STATE_TTL_MS,
    });

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: cfg.redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
      state,
    });

    return {
      url: `${GOOGLE_AUTH_URL}?${params.toString()}`,
      redirectUri: cfg.redirectUri,
      state,
    };
  }

  async function exchangeToken(formParams) {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(formParams).toString(),
      signal: AbortSignal.timeout(12000),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.access_token) {
      const errMsg = data?.error_description || data?.error || `HTTP ${res.status}`;
      throw new GoogleCalendarError(`Google token exchange failed: ${errMsg}`, 400, 'TOKEN_EXCHANGE_FAILED');
    }
    return data;
  }

  async function fetchAccountEmail(accessToken) {
    try {
      const res = await fetch(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return '';
      const data = await res.json().catch(() => null);
      return typeof data?.email === 'string' ? data.email : '';
    } catch {
      return '';
    }
  }

  async function handleCallback({ code, state }) {
    const cfg = getConfig();
    if (!cfg.configured) {
      throw new GoogleCalendarError('Google Calendar credentials are not configured', 400, 'NOT_CONFIGURED');
    }
    if (typeof code !== 'string' || !code.trim() || typeof state !== 'string' || !state.trim()) {
      throw new GoogleCalendarError('Missing authorization code or state', 400, 'INVALID_CALLBACK');
    }

    prunePendingStates();
    let matchedKey = null;
    for (const key of pendingStates.keys()) {
      if (safeEqualStrings(key, state.trim())) {
        matchedKey = key;
        break;
      }
    }
    if (!matchedKey) {
      throw new GoogleCalendarError(
        'Sign-in session expired or did not match. Tap Connect Google Calendar again.',
        400,
        'STATE_MISMATCH'
      );
    }

    const pending = pendingStates.get(matchedKey);
    pendingStates.delete(matchedKey);

    const tokenData = await exchangeToken({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: code.trim(),
      code_verifier: pending.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: pending.redirectUri,
    });

    const existing = readTokens();
    const refreshToken = tokenData.refresh_token || existing?.refresh_token || '';
    if (!refreshToken) {
      throw new GoogleCalendarError(
        'Google did not return a refresh token. Remove this app in your Google Account permissions and connect again.',
        400,
        'NO_REFRESH_TOKEN'
      );
    }

    const expiresInSec = Number(tokenData.expires_in) || 3500;
    const email = (await fetchAccountEmail(tokenData.access_token)) || existing?.email || '';

    saveTokens({
      access_token: tokenData.access_token,
      refresh_token: refreshToken,
      expires_at: Date.now() + expiresInSec * 1000,
      scope: tokenData.scope || GOOGLE_SCOPES,
      email,
      updated_at: new Date().toISOString(),
    });

    await refreshCalendarList();
    await syncAllEnabledCalendars();

    return getStatus();
  }

  async function completeFromCallbackUrl(rawCallbackUrl) {
    if (typeof rawCallbackUrl !== 'string' || !rawCallbackUrl.trim()) {
      throw new GoogleCalendarError('Please paste the full redirect URL from your browser address bar', 400, 'INVALID_URL');
    }
    let parsed;
    try {
      parsed = new URL(rawCallbackUrl.trim());
    } catch {
      throw new GoogleCalendarError('That does not look like a valid redirect URL', 400, 'INVALID_URL');
    }
    const errParam = parsed.searchParams.get('error');
    if (errParam) {
      throw new GoogleCalendarError(`Google sign-in was cancelled (${errParam})`, 400, 'OAUTH_DENIED');
    }
    const code = parsed.searchParams.get('code') || '';
    const state = parsed.searchParams.get('state') || '';
    return handleCallback({ code, state });
  }

  async function getAccessToken() {
    const tokens = readTokens();
    if (!tokens || !tokens.refresh_token) {
      throw new GoogleCalendarError('Google Calendar is not connected', 401, 'NOT_CONNECTED');
    }
    if (tokens.access_token && Number(tokens.expires_at) > Date.now() + TOKEN_REFRESH_BUFFER_MS) {
      return tokens.access_token;
    }

    if (refreshPromise) {
      return refreshPromise;
    }

    refreshPromise = (async () => {
      try {
        const cfg = getConfig();
        if (!cfg.configured) {
          throw new GoogleCalendarError('Google Calendar credentials missing in .env', 500, 'NOT_CONFIGURED');
        }
        const refreshed = await exchangeToken({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          refresh_token: tokens.refresh_token,
          grant_type: 'refresh_token',
        });
        const expiresInSec = Number(refreshed.expires_in) || 3500;
        const nextTokens = {
          ...tokens,
          access_token: refreshed.access_token,
          refresh_token: refreshed.refresh_token || tokens.refresh_token,
          expires_at: Date.now() + expiresInSec * 1000,
          updated_at: new Date().toISOString(),
        };
        saveTokens(nextTokens);
        return nextTokens.access_token;
      } finally {
        refreshPromise = null;
      }
    })();

    return refreshPromise;
  }

  async function googleApiRequest(method, apiPath, body = undefined) {
    const accessToken = await getAccessToken();
    const url = `${GOOGLE_API_BASE}${apiPath}`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 204) {
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || `Google Calendar API returned HTTP ${res.status}`;
      const status = res.status >= 400 && res.status < 500 ? res.status : 502;
      throw new GoogleCalendarError(msg, status, 'GOOGLE_API_ERROR');
    }
    return data;
  }

  async function refreshCalendarList() {
    const data = await googleApiRequest('GET', '/users/me/calendarList?minAccessRole=reader&showHidden=false');
    const items = Array.isArray(data?.items) ? data.items : [];
    const defaultMember = stmtGetDefaultMember.get();
    const defaultMemberId = defaultMember ? Number(defaultMember.id) : null;
    const nowIso = new Date().toISOString();

    withTransaction(db, () => {
      for (const item of items) {
        if (!item?.id) continue;
        const existing = stmtGetCalendar.get(item.id);
        const isPrimary = Boolean(item.primary);
        const summary = String(item.summaryOverride || item.summary || item.id).slice(0, 120);
        const accessRole = String(item.accessRole || 'reader');
        const bgColor =
          typeof item.backgroundColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.backgroundColor)
            ? item.backgroundColor.toUpperCase()
            : '#10B981';

        stmtUpsertCalendar.run(
          item.id,
          summary,
          accessRole,
          bgColor,
          existing ? existing.member_id : isPrimary ? defaultMemberId : null,
          existing ? existing.enabled : isPrimary ? 1 : 0,
          isPrimary ? 1 : 0,
          nowIso
        );
      }
    });

    return stmtListCalendars.all().map(mapGoogleCalendarRow);
  }

  function mapGoogleApiEventToLocal(item, calRow) {
    if (!item || !item.id || item.status === 'cancelled') return null;
    const isAllDay = Boolean(item.start?.date && !item.start?.dateTime);
    let startTime = null;
    let endTime = null;

    if (isAllDay) {
      startTime = item.start.date;
      if (item.end?.date) {
        // Google all-day end.date is exclusive; store inclusive date for hub display
        const inclusive = subtractOneDayDateOnly(item.end.date);
        endTime = inclusive >= startTime ? inclusive : startTime;
      } else {
        endTime = startTime;
      }
    } else if (item.start?.dateTime) {
      startTime = new Date(item.start.dateTime).toISOString();
      endTime = item.end?.dateTime ? new Date(item.end.dateTime).toISOString() : null;
    } else {
      return null;
    }

    const rawVisibility = typeof item.visibility === 'string' ? item.visibility.toLowerCase() : 'default';
    const isPrivate = rawVisibility === 'private' || rawVisibility === 'confidential';
    const eventType = typeof item.eventType === 'string' && item.eventType.trim() ? item.eventType.trim() : 'default';
    const isAutoManagedType = eventType === 'birthday' || eventType === 'fromGmail';

    const attendees =
      !isPrivate && Array.isArray(item.attendees)
        ? item.attendees
            .filter((a) => a && typeof a.email === 'string')
            .slice(0, MAX_ATTENDEES)
            .map((a) => ({
              email: a.email,
              displayName: typeof a.displayName === 'string' ? a.displayName : '',
              responseStatus: typeof a.responseStatus === 'string' ? a.responseStatus : 'needsAction',
              self: Boolean(a.self),
            }))
        : [];

    const canEdit =
      !isPrivate &&
      !isAutoManagedType &&
      (calRow.access_role === 'owner' || calRow.access_role === 'writer');

    return {
      title: isPrivate ? 'Busy' : String(item.summary || 'Busy').slice(0, 140),
      memberId: calRow.member_id === null ? null : Number(calRow.member_id),
      startTime,
      endTime,
      allDay: isAllDay,
      location: isPrivate ? '' : String(item.location || '').slice(0, 140),
      notes: isPrivate ? '' : String(item.description || '').slice(0, 500),
      googleCalendarId: calRow.id,
      googleEventId: item.id,
      attendeesJson: JSON.stringify(attendees),
      canEdit,
      visibility: isPrivate ? 'private' : 'default',
      eventType,
    };
  }

  async function syncSingleCalendar(calRow) {
    const now = Date.now();
    const timeMin = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
    const timeMax = new Date(now + 180 * 24 * 60 * 60 * 1000).toISOString();
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '500',
    });

    const nowIso = new Date().toISOString();
    try {
      const data = await googleApiRequest(
        'GET',
        `/calendars/${encodeURIComponent(calRow.id)}/events?${params.toString()}`
      );
      const items = Array.isArray(data?.items) ? data.items : [];
      const mapped = [];
      for (const item of items) {
        const ev = mapGoogleApiEventToLocal(item, calRow);
        if (ev) mapped.push(ev);
      }

      withTransaction(db, () => {
        stmtDeleteEventsByGoogleCal.run(calRow.id);
        for (const ev of mapped) {
          stmtInsertGoogleEvent.run(
            ev.title,
            ev.memberId,
            ev.startTime,
            ev.endTime,
            ev.allDay ? 1 : 0,
            ev.location,
            ev.notes,
            `gcal:${ev.googleCalendarId}:${ev.googleEventId}`,
            nowIso,
            ev.googleCalendarId,
            ev.googleEventId,
            ev.attendeesJson,
            ev.canEdit ? 1 : 0,
            ev.visibility,
            ev.eventType
          );
        }
        stmtUpdateCalendarSyncOk.run(nowIso, nowIso, calRow.id);
      });

      return { calendarId: calRow.id, ok: true, count: mapped.length, error: null };
    } catch (err) {
      const safeErr = String(err?.message || 'Sync failed').slice(0, 200);
      stmtUpdateCalendarSyncErr.run(safeErr, nowIso, calRow.id);
      return { calendarId: calRow.id, ok: false, count: 0, error: safeErr };
    }
  }

  async function syncAllEnabledCalendars() {
    const tokens = readTokens();
    if (!tokens?.refresh_token) {
      return { ok: false, results: [], error: 'Not connected' };
    }
    if (syncInProgress) {
      return { ok: true, skipped: true, results: [] };
    }
    syncInProgress = true;
    try {
      const enabledCals = stmtListCalendars.all().filter((c) => Boolean(c.enabled));
      const results = [];
      for (const cal of enabledCals) {
        results.push(await syncSingleCalendar(cal));
      }
      lastGlobalSyncAt = new Date().toISOString();
      const firstErr = results.find((r) => !r.ok)?.error || null;
      lastGlobalError = firstErr;
      return { ok: !firstErr, results, lastSyncedAt: lastGlobalSyncAt, error: firstErr };
    } finally {
      syncInProgress = false;
    }
  }

  async function updateCalendarConfig(calendarId, { enabled, memberId }) {
    const existing = stmtGetCalendar.get(calendarId);
    if (!existing) {
      throw new GoogleCalendarError('Google calendar not found', 404, 'NOT_FOUND');
    }

    const nextEnabled = enabled === undefined ? Boolean(existing.enabled) : Boolean(enabled);
    let nextMemberId = existing.member_id;
    if (memberId !== undefined) {
      if (memberId === null || memberId === '') {
        nextMemberId = null;
      } else {
        const parsedId = Number(memberId);
        if (!Number.isInteger(parsedId) || parsedId <= 0 || !stmtGetMember.get(parsedId)) {
          throw new GoogleCalendarError('Invalid family member', 400, 'INVALID_MEMBER');
        }
        nextMemberId = parsedId;
      }
    }

    stmtUpdateCalendarConfig.run(nextEnabled ? 1 : 0, nextMemberId, new Date().toISOString(), calendarId);
    const updated = stmtGetCalendar.get(calendarId);

    if (!nextEnabled) {
      stmtDeleteEventsByGoogleCal.run(calendarId);
    } else {
      await syncSingleCalendar(updated);
    }

    return mapGoogleCalendarRow(stmtGetCalendar.get(calendarId));
  }

  function buildGoogleEventResource({
    title,
    startTime,
    endTime,
    allDay,
    location,
    notes,
    attendees,
    visibility,
    recurrence,
  }) {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/London';
    const resource = {
      summary: title,
      location: location || '',
      description: notes || '',
    };

    if (visibility === 'private') {
      resource.visibility = 'private';
    } else if (visibility === 'default') {
      resource.visibility = 'default';
    }

    if (allDay) {
      const startDate = recurrence ? recurrence.firstDate : String(startTime).slice(0, 10);
      const inclusiveEnd = recurrence
        ? recurrence.firstDate
        : endTime
          ? String(endTime).slice(0, 10)
          : startDate;
      const exclusiveEnd = addOneDayDateOnly(inclusiveEnd >= startDate ? inclusiveEnd : startDate);
      resource.start = { date: startDate };
      resource.end = { date: exclusiveEnd };
    } else {
      const shiftedStart = recurrence ? shiftIsoToDate(startTime, recurrence.firstDate) : startTime;
      const startDateObj = new Date(shiftedStart);
      let endDateObj;
      if (endTime) {
        const rawDuration = new Date(endTime).getTime() - new Date(startTime).getTime();
        const safeDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 60 * 60 * 1000;
        endDateObj = new Date(startDateObj.getTime() + safeDuration);
      } else {
        endDateObj = new Date(startDateObj.getTime() + 60 * 60 * 1000);
      }
      resource.start = { dateTime: startDateObj.toISOString(), timeZone };
      resource.end = {
        dateTime: (endDateObj > startDateObj
          ? endDateObj
          : new Date(startDateObj.getTime() + 30 * 60 * 1000)
        ).toISOString(),
        timeZone,
      };
    }

    if (recurrence && Array.isArray(recurrence.days) && recurrence.days.length > 0 && recurrence.until) {
      const untilCompact = recurrence.until.replace(/-/g, '');
      const untilPart = allDay ? untilCompact : `${untilCompact}T235959Z`;
      resource.recurrence = [`RRULE:FREQ=WEEKLY;BYDAY=${recurrence.days.join(',')};UNTIL=${untilPart}`];
    }

    if (Array.isArray(attendees)) {
      resource.attendees = attendees.map((a) => ({ email: a.email }));
    }

    return resource;
  }

  async function createGoogleEvent(calendarId, payload) {
    const calRow = stmtGetCalendar.get(calendarId);
    if (!calRow) {
      throw new GoogleCalendarError('Selected Google Calendar was not found', 404, 'CALENDAR_NOT_FOUND');
    }
    if (calRow.access_role !== 'owner' && calRow.access_role !== 'writer') {
      throw new GoogleCalendarError('Selected Google Calendar is read-only', 403, 'CALENDAR_READ_ONLY');
    }

    const attendees = parseAttendees(payload.attendees);
    const resource = buildGoogleEventResource({ ...payload, attendees });
    const sendUpdates = attendees.length > 0 ? 'all' : 'none';

    const created = await googleApiRequest(
      'POST',
      `/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=${sendUpdates}`,
      resource
    );

    if (payload.recurrence) {
      // Immediately sync expanded instances for the repeating series
      await syncSingleCalendar(calRow);
      return {
        googleEventId: created.id,
        googleCalendarId: calendarId,
        syncedRecurring: true,
        occurrenceCount: payload.recurrence.matchingDates?.length || 1,
      };
    }

    const mapped = mapGoogleApiEventToLocal(created, calRow);
    const isPrivate = mapped?.visibility === 'private' || payload.visibility === 'private';
    return {
      googleEventId: created.id,
      googleCalendarId: calendarId,
      title: isPrivate ? 'Busy' : mapped?.title || payload.title,
      location: isPrivate ? '' : payload.location || '',
      notes: isPrivate ? '' : payload.notes || '',
      attendeesJson: isPrivate ? '[]' : mapped?.attendeesJson || JSON.stringify(attendees),
      startTime: mapped?.startTime || payload.startTime,
      endTime: mapped?.endTime ?? payload.endTime ?? null,
      allDay: mapped?.allDay ?? Boolean(payload.allDay),
      visibility: isPrivate ? 'private' : 'default',
      canEdit: !isPrivate,
      syncedRecurring: false,
      occurrenceCount: 1,
    };
  }

  async function updateGoogleEvent(calendarId, googleEventId, payload) {
    const calRow = stmtGetCalendar.get(calendarId);
    if (!calRow) {
      throw new GoogleCalendarError('Google Calendar not found', 404, 'CALENDAR_NOT_FOUND');
    }
    if (calRow.access_role !== 'owner' && calRow.access_role !== 'writer') {
      throw new GoogleCalendarError('This Google Calendar is read-only', 403, 'CALENDAR_READ_ONLY');
    }

    const attendees = payload.attendees !== undefined ? parseAttendees(payload.attendees) : undefined;
    const resource = buildGoogleEventResource({ ...payload, attendees });
    const sendUpdates = attendees && attendees.length > 0 ? 'all' : 'none';

    const updated = await googleApiRequest(
      'PATCH',
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(googleEventId)}?sendUpdates=${sendUpdates}`,
      resource
    );

    const mapped = mapGoogleApiEventToLocal(updated, calRow);
    return {
      attendeesJson: mapped?.attendeesJson || JSON.stringify(attendees || []),
      startTime: mapped?.startTime || payload.startTime,
      endTime: mapped?.endTime ?? payload.endTime ?? null,
      allDay: mapped?.allDay ?? Boolean(payload.allDay),
    };
  }

  async function deleteGoogleEvent(calendarId, googleEventId, { hasAttendees = false } = {}) {
    const sendUpdates = hasAttendees ? 'all' : 'none';
    try {
      await googleApiRequest(
        'DELETE',
        `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(googleEventId)}?sendUpdates=${sendUpdates}`
      );
    } catch (err) {
      // If Google already deleted it (404/410), treat local removal as success
      if (err instanceof GoogleCalendarError && (err.statusCode === 404 || err.statusCode === 410)) {
        return;
      }
      throw err;
    }
  }

  function disconnect() {
    deleteTokens();
    lastGlobalSyncAt = null;
    lastGlobalError = null;
    withTransaction(db, () => {
      stmtDeleteAllGoogleEvents.run();
      stmtDeleteAllCalendars.run();
    });
    return getStatus();
  }

  function getStatus() {
    const cfg = getConfig();
    const tokens = readTokens();
    const connected = Boolean(cfg.configured && tokens?.refresh_token);
    const calendars = connected ? stmtListCalendars.all().map(mapGoogleCalendarRow) : [];
    const latestCalSync =
      calendars
        .map((c) => c.lastSyncedAt)
        .filter(Boolean)
        .sort()
        .pop() || null;

    return {
      configured: cfg.configured,
      connected,
      email: connected ? tokens?.email || '' : '',
      redirectUri: cfg.redirectUri,
      calendars,
      lastSyncedAt: lastGlobalSyncAt || latestCalSync,
      lastError: lastGlobalError,
    };
  }

  function startScheduler() {
    if (syncTimer) return;
    // Gentle startup sync after 12s if connected, then every 10 minutes
    const initial = setTimeout(() => {
      const st = getStatus();
      if (st.connected) {
        syncAllEnabledCalendars().catch(() => {});
      }
    }, 12000);
    if (typeof initial.unref === 'function') initial.unref();

    syncTimer = setInterval(() => {
      const st = getStatus();
      if (st.connected) {
        syncAllEnabledCalendars().catch(() => {});
      }
    }, AUTO_SYNC_INTERVAL_MS);
    if (typeof syncTimer.unref === 'function') syncTimer.unref();
  }

  function stopScheduler() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  return {
    getStatus,
    createAuthUrl,
    handleCallback,
    completeFromCallbackUrl,
    disconnect,
    refreshCalendarList,
    updateCalendarConfig,
    syncAllEnabledCalendars,
    createGoogleEvent,
    updateGoogleEvent,
    deleteGoogleEvent,
    startScheduler,
    stopScheduler,
  };
}

export default createGoogleCalendarService;
