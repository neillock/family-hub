import { getLocalDateString, getSettingsMap, withTransaction } from './db.js';
import { parseAttendees, parseRecurrence } from './googleCalendar.js';

export const FAST_MODEL = 'gemini-3.5-flash-lite';
export const SMART_MODEL = 'gemini-4-hydrogen';

const MAX_OUTPUT_TOKENS = 512;
const MAX_TOOL_ROUNDS = 3;
const MAX_TURNS_PER_CHAIN = 6;
const CHAIN_IDLE_RESET_MS = 30 * 60 * 1000;
const DEFAULT_DAILY_REQUEST_LIMIT = 80;
const DEFAULT_DAILY_TOKEN_LIMIT = 250000;
const MAX_VOICE_AUDIO_BYTES = 3 * 1024 * 1024; // 3 MB
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/aac',
]);

// Approximate USD per 1M tokens for dashboard spend visibility
const MODEL_PRICING_PER_M = {
  [FAST_MODEL]: { input: 0.1, output: 0.4 },
  [SMART_MODEL]: { input: 0.5, output: 2.0 },
};

const COMPLEX_PROMPT_RE =
  /\b(plan|itinerary|compare|analyse|analyze|explain in detail|step[- ]by[- ]step|brainstorm|recipe|meal plan|schedule for the week|organise|organize|budget|recommend)\b/i;

export class GeminiError extends Error {
  constructor(message, statusCode = 500, code = 'GEMINI_ERROR') {
    super(message);
    this.name = 'GeminiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const HUB_TOOLS = [
  {
    type: 'function',
    name: 'get_calendar_events',
    description:
      'Fetch family calendar events between startDate and endDate (inclusive, YYYY-MM-DD). Private events return as "Busy".',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'Start date in YYYY-MM-DD format' },
        endDate: { type: 'string', description: 'End date in YYYY-MM-DD format' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    type: 'function',
    name: 'create_calendar_event',
    description:
      'Create a new calendar event (single or weekly repeating) on Google Calendar (if connected) or the local hub, optionally inviting family members.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Event title (e.g. "Swimming lesson")' },
        startDate: { type: 'string', description: 'Start date YYYY-MM-DD' },
        startTime: { type: 'string', description: '24h start time HH:MM (omit if allDay is true)' },
        endTime: { type: 'string', description: '24h end time HH:MM (optional; defaults to +1 hour)' },
        allDay: { type: 'boolean', description: 'True for an all-day event' },
        memberName: { type: 'string', description: 'Family member name from the household roster (or Family)' },
        inviteMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of family member names or email addresses to invite',
        },
        location: { type: 'string', description: 'Optional location' },
        notes: { type: 'string', description: 'Optional notes' },
        isPrivate: { type: 'boolean', description: 'True to mark event private in Google Calendar' },
        repeatDays: {
          type: 'array',
          items: { type: 'string', enum: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] },
          description: 'Optional weekdays for a weekly repeating series',
        },
        repeatUntil: {
          type: 'string',
          description: 'End date YYYY-MM-DD for a repeating series (required when repeatDays is set)',
        },
      },
      required: ['title', 'startDate'],
    },
  },
  {
    type: 'function',
    name: 'list_lights',
    description: 'List all smart home lights and switches grouped by room with their current on/off state.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'control_lights',
    description:
      'Turn a specific light/switch, an entire room of lights, or "all" lights on or off, and optionally set brightness (1-100) for dimmable bulbs.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Room name (e.g. "Living Room", "Garden & Porch"), specific device name (e.g. "Piano"), or "all"',
        },
        on: { type: 'boolean', description: 'True to turn on, false to turn off' },
        brightness: { type: 'integer', description: 'Optional brightness 1-100 for dimmable lights' },
      },
      required: ['target', 'on'],
    },
  },
  {
    type: 'function',
    name: 'get_sonos_status',
    description: 'Get all Sonos speakers, what is currently playing in each room, volume levels, and saved Sonos Favourites.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'control_sonos',
    description:
      'Control Sonos speakers: play, pause, next, previous, set volume (0-100), play a Sonos Favourite, or search and play a song/playlist/artist from Spotify.',
    parameters: {
      type: 'object',
      properties: {
        roomName: {
          type: 'string',
          description: 'Sonos room name (e.g. "Dining Room", "Office", "Living Room"). Defaults to Dining Room.',
        },
        action: {
          type: 'string',
          enum: ['play', 'pause', 'next', 'previous', 'volume', 'play_favorite', 'play_spotify'],
          description: 'The action to perform',
        },
        volume: { type: 'integer', description: 'Target volume 0-100 when action is "volume"' },
        favoriteName: { type: 'string', description: 'Favourite name when action is "play_favorite"' },
        spotifyQuery: { type: 'string', description: 'Search query when action is "play_spotify"' },
        spotifyType: {
          type: 'string',
          enum: ['track', 'playlist', 'album', 'artist'],
          description: 'Preferred Spotify result type when action is "play_spotify"',
        },
      },
      required: ['action'],
    },
  },
  {
    type: 'function',
    name: 'open_dashboard',
    description:
      'Navigate the Family Hub screen directly to another dashboard or launch the ambient screensaver when the user asks to open, view, or go to a section.',
    parameters: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['today', 'calendar', 'home', 'sonos', 'chores', 'meals', 'screensaver'],
          description:
            'Target section: "today" (Today agenda), "calendar" (Month/Week calendar), "home" (Lights & Switches), "sonos" (Music & Sonos), "chores", "meals", or "screensaver".',
        },
      },
      required: ['section'],
    },
  },
];

function inferDefaultRoom(alias) {
  const s = String(alias || '');
  if (/living|tv\s*light/i.test(s)) return 'Living Room';
  if (/dining|piano/i.test(s)) return 'Dining Room';
  if (/garden|pond|porch|door\s*light|shed|outside|outdoor|deck/i.test(s)) return 'Garden & Porch';
  if (/kid|child|nursery|playroom/i.test(s)) return "Kids' Rooms";
  if (/office|desk|study/i.test(s)) return 'Office';
  if (/kitchen/i.test(s)) return 'Kitchen';
  if (/bed|master/i.test(s)) return 'Bedroom';
  return 'Other';
}

function estimateCostUsd(model, inputTokens, outputTokens) {
  const rates = MODEL_PRICING_PER_M[model] || MODEL_PRICING_PER_M[FAST_MODEL];
  return (inputTokens / 1_000_000) * rates.input + (outputTokens / 1_000_000) * rates.output;
}

export function createGeminiService(
  db,
  { googleCalendarService, tapoService, sonosService, spotifyService, integrationsConfig } = {}
) {
  let cachedClient = null;
  let cachedKeyHash = '';
  const sessionChains = new Map(); // sessionId -> { interactionId, turns, updatedAt, model }

  const stmtGetSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const stmtUpsertSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const stmtUpsertUsage = db.prepare(
    `INSERT INTO ai_usage (date_key, model, requests, input_tokens, output_tokens, updated_at)
     VALUES (?, ?, 1, ?, ?, ?)
     ON CONFLICT(date_key, model) DO UPDATE SET
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       updated_at = excluded.updated_at`
  );
  const stmtGetUsageForDate = db.prepare(
    'SELECT model, requests, input_tokens, output_tokens FROM ai_usage WHERE date_key = ?'
  );
  const stmtGetUsageMonth = db.prepare(
    'SELECT model, SUM(requests) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM ai_usage WHERE date_key >= ? GROUP BY model'
  );
  const stmtListMembers = db.prepare(
    'SELECT id, name, role, color, email FROM members ORDER BY sort_order ASC, id ASC'
  );
  const stmtListEvents = db.prepare(
    'SELECT id, title, member_id, start_time, end_time, all_day, location, notes, visibility FROM events ORDER BY start_time ASC'
  );
  const stmtInsertEvent = db.prepare(
    'INSERT INTO events (title, member_id, start_time, end_time, all_day, location, notes, feed_id, external_uid, created_at, google_calendar_id, google_event_id, attendees_json, can_edit, visibility, event_type) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)'
  );

  function getApiKey() {
    if (integrationsConfig) {
      return integrationsConfig.getGeminiConfig().apiKey;
    }
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  async function getClient() {
    const apiKey = getApiKey();
    if (!apiKey) {
      throw new GeminiError(
        'Gemini API key is not configured yet. Open Settings → Integrations to add your Gemini API key.',
        400,
        'NOT_CONFIGURED'
      );
    }
    if (!cachedClient || cachedKeyHash !== `${apiKey.length}:${apiKey.slice(-4)}`) {
      const { GoogleGenAI } = await import('@google/genai');
      cachedClient = new GoogleGenAI({ apiKey });
      cachedKeyHash = `${apiKey.length}:${apiKey.slice(-4)}`;
    }
    return cachedClient;
  }

  function getLimits() {
    const reqRow = stmtGetSetting.get('geminiDailyRequestLimit');
    const tokRow = stmtGetSetting.get('geminiDailyTokenLimit');
    const envReq = Number.parseInt(process.env.GEMINI_DAILY_LIMIT || '', 10);
    const dailyRequestLimit = Number.isFinite(Number(reqRow?.value))
      ? Math.max(5, Math.min(1000, Number(reqRow.value)))
      : Number.isFinite(envReq) && envReq > 0
        ? envReq
        : DEFAULT_DAILY_REQUEST_LIMIT;
    const dailyTokenLimit = Number.isFinite(Number(tokRow?.value))
      ? Math.max(10000, Math.min(5000000, Number(tokRow.value)))
      : DEFAULT_DAILY_TOKEN_LIMIT;
    return { dailyRequestLimit, dailyTokenLimit };
  }

  function updateLimits({ dailyRequestLimit, dailyTokenLimit }) {
    if (dailyRequestLimit !== undefined) {
      const n = Number(dailyRequestLimit);
      if (!Number.isInteger(n) || n < 5 || n > 1000) {
        throw new GeminiError('Daily request limit must be an integer between 5 and 1000', 400);
      }
      stmtUpsertSetting.run('geminiDailyRequestLimit', String(n));
    }
    if (dailyTokenLimit !== undefined) {
      const n = Number(dailyTokenLimit);
      if (!Number.isInteger(n) || n < 10000 || n > 5000000) {
        throw new GeminiError('Daily token limit must be between 10,000 and 5,000,000', 400);
      }
      stmtUpsertSetting.run('geminiDailyTokenLimit', String(n));
    }
    return getStatus();
  }

  function summarizeUsageRows(rows) {
    let requests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let estUsd = 0;
    const byModel = {};
    for (const r of rows || []) {
      const reqs = Number(r.requests || 0);
      const inTok = Number(r.input_tokens || 0);
      const outTok = Number(r.output_tokens || 0);
      const usd = estimateCostUsd(r.model, inTok, outTok);
      requests += reqs;
      inputTokens += inTok;
      outputTokens += outTok;
      estUsd += usd;
      byModel[r.model] = { requests: reqs, inputTokens: inTok, outputTokens: outTok, estUsd: usd };
    }
    return {
      requests,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estUsd: Number(estUsd.toFixed(4)),
      byModel,
    };
  }

  function getUsageStats() {
    const today = getLocalDateString();
    const monthStart = `${today.slice(0, 7)}-01`;
    return {
      today: summarizeUsageRows(stmtGetUsageForDate.all(today)),
      month: summarizeUsageRows(stmtGetUsageMonth.all(monthStart)),
    };
  }

  function recordUsage(model, usage) {
    const inTok = Number(
      usage?.total_input_tokens ?? usage?.input_tokens ?? usage?.prompt_token_count ?? 0
    );
    const outTok = Number(
      usage?.total_output_tokens ?? usage?.output_tokens ?? usage?.candidates_token_count ?? 0
    );
    stmtUpsertUsage.run(
      getLocalDateString(),
      model,
      Math.max(0, Math.round(inTok)),
      Math.max(0, Math.round(outTok)),
      new Date().toISOString()
    );
  }

  function selectModel(message, mode = 'auto') {
    if (mode === 'fast') return FAST_MODEL;
    if (mode === 'smart') return SMART_MODEL;
    // Auto mode: keep cost low with Flash Lite unless prompt clearly requests deeper reasoning
    if (message.length > 220 || COMPLEX_PROMPT_RE.test(message)) {
      return SMART_MODEL;
    }
    return FAST_MODEL;
  }

  function readRoomMap() {
    try {
      const row = stmtGetSetting.get('tapoRoomMap');
      const parsed = row?.value ? JSON.parse(row.value) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function readCustomGroups() {
    try {
      const row = stmtGetSetting.get('tapoGroups');
      const parsed = row?.value ? JSON.parse(row.value) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function readAliasMap() {
    try {
      const row = stmtGetSetting.get('tapoAliasMap');
      const parsed = row?.value ? JSON.parse(row.value) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async function getEnrichedLights() {
    if (!tapoService) return [];
    const data = await tapoService.getDevices();
    const roomMap = readRoomMap();
    const aliasMap = readAliasMap();
    return (data?.devices || []).map((d) => {
      const effectiveAlias =
        (d.goveeDeviceId && aliasMap[`govee:${d.goveeDeviceId}`]) ||
        aliasMap[d.host] ||
        d.alias;
      const aliasKey = `alias:${String(effectiveAlias || '').trim().toLowerCase()}`;
      return {
        ...d,
        alias: effectiveAlias,
        room: roomMap[d.host] || roomMap[aliasKey] || inferDefaultRoom(effectiveAlias),
      };
    });
  }

  async function buildCompactSystemInstruction() {
    const settings = getSettingsMap(db);
    const members = stmtListMembers.all();
    const now = new Date();
    const todayStr = getLocalDateString(now);
    const nowUk = now.toLocaleString('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    const memberNames = members.map((m) => m.name).join(', ');
    const sonosRooms = (sonosService?.rooms || []).map((r) => r.name).join(', ') || settings.defaultSonosRoom;

    return [
      `You are the ${settings.hubName || 'Family Hub'} home assistant.`,
      `Current local date/time: ${nowUk} (today=${todayStr}).`,
      `Family members: ${memberNames}.`,
      `Default Sonos room: ${settings.defaultSonosRoom}. Known Sonos rooms: ${sonosRooms}.`,
      `Be warm, crisp, and concise (ideal for reading on a kitchen wall tablet).`,
      `Use the provided tools whenever the user asks about their calendar, wants to add an event/invite, wants to check/switch lights, wants to control Sonos/Spotify, or wants to open/navigate to another dashboard (Today, Calendar, Lights, Sonos, Screensaver).`,
      `Never invent calendar events or device states — check via tools first. Respect private calendar events ("Busy") without guessing details.`,
    ].join('\n');
  }

  async function executeToolCall(name, args = {}) {
    if (name === 'get_calendar_events') {
      const startDate = String(args.startDate || getLocalDateString()).slice(0, 10);
      const endDate = String(args.endDate || startDate).slice(0, 10);
      const members = new Map(stmtListMembers.all().map((m) => [Number(m.id), m.name]));
      const rows = stmtListEvents.all();
      const matched = [];
      for (const r of rows) {
        const dKey = String(r.start_time || '').slice(0, 10);
        if (dKey >= startDate && dKey <= endDate) {
          const isPrivate = r.visibility === 'private';
          matched.push({
            title: isPrivate ? 'Busy (Private)' : r.title,
            who: r.member_id ? members.get(Number(r.member_id)) || 'Family' : 'Family',
            startTime: r.start_time,
            endTime: r.end_time || null,
            allDay: Boolean(r.all_day),
            location: isPrivate ? '' : r.location || '',
          });
        }
      }
      return {
        startDate,
        endDate,
        count: matched.length,
        events: matched.slice(0, 40),
      };
    }

    if (name === 'create_calendar_event') {
      const title = String(args.title || '').trim().slice(0, 140);
      const startDate = String(args.startDate || '').trim().slice(0, 10);
      if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        return { error: 'Title and valid startDate (YYYY-MM-DD) are required.' };
      }
      const allDay = Boolean(args.allDay || !args.startTime);
      const startClock = typeof args.startTime === 'string' && /^\d{2}:\d{2}/.test(args.startTime.trim())
        ? args.startTime.trim().slice(0, 5)
        : '09:00';
      let startTimeIso = startDate;
      let endTimeIso = startDate;
      if (!allDay) {
        const startObj = new Date(`${startDate}T${startClock}`);
        if (Number.isNaN(startObj.getTime())) {
          return { error: 'Invalid start date/time.' };
        }
        startTimeIso = startObj.toISOString();
        if (typeof args.endTime === 'string' && /^\d{2}:\d{2}/.test(args.endTime.trim())) {
          const endObj = new Date(`${startDate}T${args.endTime.trim().slice(0, 5)}`);
          endTimeIso = endObj > startObj ? endObj.toISOString() : new Date(startObj.getTime() + 3600000).toISOString();
        } else {
          endTimeIso = new Date(startObj.getTime() + 3600000).toISOString();
        }
      }

      const members = stmtListMembers.all();
      const matchedMember = args.memberName
        ? members.find((m) => m.name.toLowerCase() === String(args.memberName).trim().toLowerCase())
        : members.find((m) => m.role === 'family') || members[0];
      const memberId = matchedMember ? Number(matchedMember.id) : null;

      // Resolve Google Calendar target
      const gStatus = googleCalendarService ? googleCalendarService.getStatus() : null;
      const writableCals = (gStatus?.calendars || []).filter((c) => c.canWrite);
      let targetCal = null;
      if (gStatus?.connected && writableCals.length > 0) {
        targetCal =
          writableCals.find((c) => memberId !== null && c.memberId === memberId) ||
          writableCals.find((c) => c.isPrimary) ||
          writableCals[0];
      }

      // Resolve inviteMembers names -> emails or mapped calendar IDs
      const inviteList = [];
      if (Array.isArray(args.inviteMembers)) {
        for (const raw of args.inviteMembers) {
          const q = String(raw || '').trim();
          if (!q) continue;
          if (q.includes('@')) {
            inviteList.push(q);
            continue;
          }
          const mem = members.find((m) => m.name.toLowerCase() === q.toLowerCase());
          if (mem?.email) {
            inviteList.push(mem.email);
          } else if (mem) {
            const cal = (gStatus?.calendars || []).find((c) => c.memberId === Number(mem.id) && c.id.includes('@'));
            if (cal && cal.id !== targetCal?.id) inviteList.push(cal.id);
          }
        }
      }
      const parsedAttendees = parseAttendees(inviteList);

      const recurrence =
        Array.isArray(args.repeatDays) && args.repeatDays.length > 0 && args.repeatUntil
          ? parseRecurrence({ enabled: true, days: args.repeatDays, until: args.repeatUntil }, startDate)
          : null;

      const visibility = args.isPrivate ? 'private' : 'default';
      const location = String(args.location || '').trim().slice(0, 140);
      const notes = String(args.notes || '').trim().slice(0, 500);

      if (targetCal && googleCalendarService) {
        const gRes = await googleCalendarService.createGoogleEvent(targetCal.id, {
          title,
          startTime: startTimeIso,
          endTime: endTimeIso,
          allDay,
          location,
          notes,
          attendees: parsedAttendees,
          visibility,
          recurrence,
        });
        if (!gRes.syncedRecurring) {
          stmtInsertEvent.run(
            gRes.title,
            memberId,
            gRes.startTime,
            gRes.endTime,
            gRes.allDay ? 1 : 0,
            gRes.location,
            gRes.notes,
            `gcal:${gRes.googleCalendarId}:${gRes.googleEventId}`,
            new Date().toISOString(),
            gRes.googleCalendarId,
            gRes.googleEventId,
            gRes.attendeesJson,
            gRes.canEdit ? 1 : 0,
            gRes.visibility,
            'default'
          );
        }
        return {
          ok: true,
          calendar: targetCal.summary,
          title,
          recurring: Boolean(recurrence),
          occurrences: gRes.occurrenceCount || 1,
          invitesSent: parsedAttendees.length,
        };
      }

      // Local fallback
      const nowIso = new Date().toISOString();
      const dates = recurrence ? recurrence.matchingDates : [startDate];
      withTransaction(db, () => {
        for (const dStr of dates) {
          const sIso = allDay ? dStr : new Date(`${dStr}T${startClock}`).toISOString();
          const eIso = allDay ? dStr : new Date(new Date(sIso).getTime() + 3600000).toISOString();
          stmtInsertEvent.run(
            visibility === 'private' ? 'Busy' : title,
            memberId,
            sIso,
            eIso,
            allDay ? 1 : 0,
            visibility === 'private' ? '' : location,
            visibility === 'private' ? '' : notes,
            null,
            nowIso,
            null,
            null,
            '[]',
            visibility === 'private' ? 0 : 1,
            visibility,
            'default'
          );
        }
      });
      return { ok: true, calendar: 'Local Hub', title, occurrences: dates.length };
    }

    if (name === 'list_lights') {
      const lights = await getEnrichedLights();
      const byHost = new Map(lights.map((d) => [d.host, d]));
      const grouped = {};
      for (const d of lights) {
        if (!grouped[d.room]) grouped[d.room] = [];
        grouped[d.room].push({
          name: d.alias,
          isOn: Boolean(d.isOn),
          brightness: d.supportsBrightness ? d.light?.brightness ?? null : undefined,
        });
      }
      const customGroups = readCustomGroups().map((g) => {
        const members = (g.hosts || []).map((h) => byHost.get(h)).filter(Boolean);
        return {
          name: g.name,
          onCount: members.filter((d) => d.isOn).length,
          total: members.length,
          devices: members.map((d) => d.alias),
        };
      });
      return {
        total: lights.length,
        onCount: lights.filter((d) => d.isOn).length,
        groups: customGroups,
        rooms: grouped,
      };
    }

    if (name === 'control_lights') {
      const target = String(args.target || '').trim();
      const turnOn = Boolean(args.on);
      const lights = await getEnrichedLights();
      if (lights.length === 0) {
        return { error: 'No smart lights or switches found.' };
      }

      const lower = target.toLowerCase();
      let matched = [];
      let label = target;

      if (lower === 'all' || lower === 'everything' || lower === 'all lights' || lower === 'house') {
        matched = turnOn ? lights : lights.filter((d) => d.isOn);
        label = 'All Lights';
      } else {
        const customGroups = readCustomGroups();
        const exactGroup = customGroups.find((g) => String(g.name || '').toLowerCase() === lower);
        const partialGroup =
          exactGroup ||
          customGroups.find((g) => String(g.name || '').toLowerCase().includes(lower));
        const byHost = new Map(lights.map((d) => [d.host, d]));
        const groupDevices = partialGroup
          ? (partialGroup.hosts || []).map((h) => byHost.get(h)).filter(Boolean)
          : [];

        const roomMatches = lights.filter(
          (d) => d.room.toLowerCase() === lower || d.room.toLowerCase().includes(lower)
        );
        const deviceMatches = lights.filter(
          (d) => d.alias.toLowerCase() === lower || d.alias.toLowerCase().includes(lower)
        );
        if (exactGroup && groupDevices.length > 0) {
          matched = groupDevices;
          label = exactGroup.name;
        } else if (deviceMatches.length === 1) {
          matched = deviceMatches;
          label = deviceMatches[0].alias;
        } else if (groupDevices.length > 0) {
          matched = groupDevices;
          label = partialGroup.name;
        } else if (roomMatches.length > 0) {
          matched = roomMatches;
          label = roomMatches[0].room;
        } else if (deviceMatches.length > 0) {
          matched = deviceMatches;
          label = deviceMatches.map((d) => d.alias).join(', ');
        }
      }

      if (matched.length === 0) {
        return {
          error: `No light or room matched "${target}". Available rooms: ${Array.from(
            new Set(lights.map((d) => d.room))
          ).join(', ')}`,
        };
      }

      if (typeof args.brightness === 'number' && turnOn) {
        const clamped = Math.max(1, Math.min(100, Math.round(args.brightness)));
        for (const dev of matched) {
          if (dev.supportsBrightness) {
            await tapoService.setLight(dev.host, { brightness: clamped });
          } else {
            await tapoService.turnOn(dev.host);
          }
        }
      } else {
        await tapoService.setMany(
          matched.map((d) => d.host),
          turnOn
        );
      }

      return {
        ok: true,
        target: label,
        on: turnOn,
        affectedCount: matched.length,
        devices: matched.map((d) => d.alias),
      };
    }

    if (name === 'get_sonos_status') {
      if (!sonosService) return { error: 'Sonos service unavailable' };
      const settings = getSettingsMap(db);
      const st = await sonosService.getSonosState(settings.defaultSonosRoom);
      return {
        rooms: (st.rooms || []).map((r) => ({
          name: r.name,
          state: r.transportState,
          volume: r.volume,
          track: r.track?.title || '',
          artist: r.track?.artist || '',
          album: r.track?.album || '',
          source: r.track?.source || '',
          group: r.memberNames && r.memberNames.length > 1 ? r.memberNames.join(' + ') : r.name,
        })),
        favourites: (st.favorites || []).map((f) => f.title),
      };
    }

    if (name === 'control_sonos') {
      if (!sonosService) return { error: 'Sonos service unavailable' };
      const settings = getSettingsMap(db);
      const st = await sonosService.getSonosState(settings.defaultSonosRoom);
      const rooms = st.rooms || [];
      if (rooms.length === 0) return { error: 'No Sonos speakers discovered' };

      const wantedName = String(args.roomName || settings.defaultSonosRoom || 'Dining Room')
        .trim()
        .toLowerCase();
      const room =
        rooms.find((r) => r.name.toLowerCase() === wantedName) ||
        rooms.find((r) => r.name.toLowerCase().includes(wantedName)) ||
        rooms[0];

      const action = String(args.action || '').toLowerCase();
      if (action === 'play' || action === 'pause' || action === 'next' || action === 'previous') {
        await sonosService.controlTransport(room.id, action);
        return { ok: true, room: room.name, action };
      }
      if (action === 'volume') {
        const vol = Math.max(0, Math.min(100, Math.round(Number(args.volume) || 25)));
        await sonosService.setVolume(room.id, { volume: vol });
        return { ok: true, room: room.name, volume: vol };
      }
      if (action === 'play_favorite') {
        const q = String(args.favoriteName || '').trim().toLowerCase();
        const fav =
          (st.favorites || []).find((f) => f.title.toLowerCase() === q) ||
          (st.favorites || []).find((f) => f.title.toLowerCase().includes(q));
        if (!fav) {
          return {
            error: `Favourite "${args.favoriteName}" not found. Available: ${(st.favorites || [])
              .map((f) => f.title)
              .join(', ')}`,
          };
        }
        await sonosService.playFavorite(room.id, fav.id);
        return { ok: true, room: room.name, playing: fav.title };
      }
      if (action === 'play_spotify') {
        if (!spotifyService) return { error: 'Spotify search is unavailable' };
        const query = String(args.spotifyQuery || '').trim();
        if (!query) return { error: 'spotifyQuery is required' };
        const results = await spotifyService.search(query, 5);
        const preferred = String(args.spotifyType || '').toLowerCase();
        let pick = null;
        if (preferred === 'playlist' && results.playlists?.[0]) pick = results.playlists[0];
        else if (preferred === 'album' && results.albums?.[0]) pick = results.albums[0];
        else if (preferred === 'artist' && results.artists?.[0]) pick = results.artists[0];
        else pick = results.tracks?.[0] || results.playlists?.[0] || results.albums?.[0] || results.artists?.[0];

        if (!pick || !pick.uri) {
          return { error: `No Spotify results found for "${query}"` };
        }
        await sonosService.playSpotifyUri(room.id, pick.uri, {
          title: pick.name || query,
          artist: pick.artist || pick.owner || '',
        });
        return {
          ok: true,
          room: room.name,
          playing: pick.name,
          artist: pick.artist || pick.owner || '',
          type: pick.type || preferred || 'track',
        };
      }
      return { error: `Unknown Sonos action: ${action}` };
    }

    if (name === 'open_dashboard') {
      const allowed = new Set(['today', 'calendar', 'home', 'sonos', 'chores', 'meals', 'screensaver']);
      const section = String(args.section || '').trim().toLowerCase();
      if (!allowed.has(section)) {
        return { error: `Unknown dashboard section: ${section}` };
      }
      return { ok: true, navigateTo: section };
    }

    return { error: `Unknown tool: ${name}` };
  }

  function extractTextFromInteraction(interaction) {
    if (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) {
      return interaction.output_text.trim();
    }
    const parts = [];
    for (const step of interaction?.steps || []) {
      if (step.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item.type === 'text' && typeof item.text === 'string') {
            parts.push(item.text);
          }
        }
      }
    }
    return parts.join('\n').trim();
  }

  async function chat({ sessionId, message, mode = 'auto' }) {
    const cleanMessage = typeof message === 'string' ? message.trim().slice(0, 1500) : '';
    if (!cleanMessage) {
      throw new GeminiError('Please enter a message', 400, 'EMPTY_MESSAGE');
    }

    const limits = getLimits();
    const usageStats = getUsageStats();
    if (usageStats.today.requests >= limits.dailyRequestLimit) {
      throw new GeminiError(
        `Daily Gemini limit reached (${limits.dailyRequestLimit} requests today). You can raise it in phone Settings.`,
        429,
        'DAILY_LIMIT_REACHED'
      );
    }
    if (usageStats.today.totalTokens >= limits.dailyTokenLimit) {
      throw new GeminiError(
        'Daily Gemini token budget reached to keep costs low. Resets tomorrow or adjust in phone Settings.',
        429,
        'TOKEN_BUDGET_REACHED'
      );
    }

    const client = await getClient();
    const model = selectModel(cleanMessage, mode);
    const systemInstruction = await buildCompactSystemInstruction();

    const chain = sessionId ? sessionChains.get(sessionId) : null;
    const canContinue =
      chain &&
      chain.model === model &&
      chain.turns < MAX_TURNS_PER_CHAIN &&
      Date.now() - chain.updatedAt < CHAIN_IDLE_RESET_MS;

    const executedActions = [];
    const widgets = [];
    let navigateTo = null;
    let interaction;

    try {
      interaction = await client.interactions.create({
        model,
        input: cleanMessage,
        system_instruction: systemInstruction,
        tools: HUB_TOOLS,
        generation_config: { max_output_tokens: MAX_OUTPUT_TOKENS },
        ...(canContinue ? { previous_interaction_id: chain.interactionId } : {}),
      });
      recordUsage(model, interaction.usage);

      let rounds = 0;
      while (rounds < MAX_TOOL_ROUNDS) {
        const calls = (interaction.steps || []).filter((s) => s.type === 'function_call');
        if (calls.length === 0) break;
        rounds += 1;

        const resultsPayload = [];
        for (const call of calls) {
          let result;
          try {
            result = await executeToolCall(call.name, call.arguments || {});
          } catch (toolErr) {
            result = { error: toolErr?.message || 'Action failed' };
          }
          if (call.name === 'open_dashboard' && result?.ok && result?.navigateTo) {
            navigateTo = result.navigateTo;
          }
          const widget = await buildWidgetForTool(call.name, result);
          if (widget) {
            const existingIdx = widgets.findIndex((w) => w.type === widget.type);
            if (existingIdx >= 0) widgets[existingIdx] = widget;
            else widgets.push(widget);
          }
          executedActions.push({
            tool: call.name,
            ok: !result?.error,
            summary: formatActionSummary(call.name, call.arguments || {}, result),
            targetTab: inferTargetTabForTool(call.name, result),
          });
          resultsPayload.push({
            type: 'function_result',
            name: call.name,
            call_id: call.id,
            result: [{ type: 'text', text: JSON.stringify(result) }],
          });
        }

        interaction = await client.interactions.create({
          model,
          previous_interaction_id: interaction.id,
          system_instruction: systemInstruction,
          tools: HUB_TOOLS,
          generation_config: { max_output_tokens: MAX_OUTPUT_TOKENS },
          input: resultsPayload,
        });
        recordUsage(model, interaction.usage);
      }
    } catch (err) {
      if (err instanceof GeminiError) throw err;
      const msg = String(err?.message || 'Gemini request failed').slice(0, 240);
      throw new GeminiError(msg, 502, 'GEMINI_UPSTREAM_ERROR');
    }

    if (sessionId && interaction?.id) {
      sessionChains.set(sessionId, {
        interactionId: interaction.id,
        model,
        turns: canContinue ? chain.turns + 1 : 1,
        updatedAt: Date.now(),
      });
    }

    const reply = extractTextFromInteraction(interaction) || 'Done!';
    return {
      reply,
      model,
      actions: executedActions,
      widgets,
      navigateTo,
      usage: getUsageStats(),
      limits,
    };
  }

  async function buildWidgetForTool(tool, result) {
    if (!result || result.error) return null;
    try {
      if (tool === 'list_lights' || tool === 'control_lights') {
        const lights = await getEnrichedLights();
        let list = lights;
        if (tool === 'control_lights' && Array.isArray(result.devices) && result.devices.length > 0) {
          const names = new Set(result.devices.map((n) => String(n).toLowerCase()));
          const matched = lights.filter((d) => names.has(String(d.alias || '').toLowerCase()));
          if (matched.length > 0) list = matched;
        } else if (tool === 'list_lights') {
          const onFirst = [...lights].sort((a, b) => Number(Boolean(b.isOn)) - Number(Boolean(a.isOn)));
          list = onFirst.slice(0, 8);
        }
        return {
          type: 'lights',
          title: tool === 'control_lights' ? result.target || 'Lights' : 'Lights & Switches',
          devices: list.slice(0, 8).map((d) => ({
            host: d.host,
            alias: d.alias,
            room: d.room,
            isOn: Boolean(d.isOn),
          })),
        };
      }

      if (tool === 'get_sonos_status' || tool === 'control_sonos') {
        if (!sonosService) return null;
        const settings = getSettingsMap(db);
        const st = await sonosService.getSonosState(settings.defaultSonosRoom);
        let roomList = st.rooms || [];
        if (tool === 'control_sonos' && result.room) {
          const exact = roomList.find((r) => r.name.toLowerCase() === String(result.room).toLowerCase());
          if (exact) roomList = [exact];
        } else {
          const playing = roomList.filter((r) => r.transportState === 'PLAYING');
          if (playing.length > 0) {
            const seenCoords = new Set();
            roomList = playing.filter((r) => {
              const key = r.coordinatorId || r.id;
              if (seenCoords.has(key)) return false;
              seenCoords.add(key);
              return true;
            });
          } else {
            roomList = roomList.slice(0, 3);
          }
        }
        return {
          type: 'sonos',
          rooms: roomList.slice(0, 3).map((r) => ({
            id: r.id,
            name: r.memberNames && r.memberNames.length > 1 ? r.memberNames.join(' + ') : r.name,
            transportState: r.transportState,
            volume: r.volume,
            track: {
              title: r.track?.title || 'Ready to play',
              artist: r.track?.artist || r.track?.source || '',
              artProxyUrl: r.track?.artProxyUrl || null,
            },
          })),
        };
      }

      if (tool === 'get_calendar_events' && Array.isArray(result.events)) {
        const members = new Map(stmtListMembers.all().map((m) => [m.name, m.color]));
        return {
          type: 'calendar',
          events: result.events.slice(0, 6).map((ev) => ({
            title: ev.title,
            who: ev.who,
            color: members.get(ev.who) || '#10B981',
            startTime: ev.startTime,
            allDay: Boolean(ev.allDay),
            location: ev.location || '',
          })),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async function transcribeAudio({ audioBase64, mimeType }) {
    const rawMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
    const cleanMime = rawMime === 'audio/x-wav' ? 'audio/wav' : rawMime === 'audio/m4a' || rawMime === 'audio/x-m4a' ? 'audio/mp4' : rawMime;
    if (!ALLOWED_AUDIO_MIMES.has(cleanMime)) {
      throw new GeminiError(`Unsupported audio format: ${rawMime}`, 400, 'INVALID_AUDIO_MIME');
    }

    const cleanedB64 = String(audioBase64 || '')
      .replace(/^data:[^;]+;base64,/i, '')
      .replace(/\s+/g, '');
    if (!cleanedB64) {
      throw new GeminiError('No audio data received', 400, 'EMPTY_AUDIO');
    }
    const approxBytes = Math.floor((cleanedB64.length * 3) / 4);
    if (approxBytes < 100) {
      throw new GeminiError('Recording was too short — hold or tap a little longer', 400, 'AUDIO_TOO_SHORT');
    }
    if (approxBytes > MAX_VOICE_AUDIO_BYTES) {
      throw new GeminiError('Voice clip is too long (max 3 MB)', 413, 'AUDIO_TOO_LARGE');
    }

    const limits = getLimits();
    const usageStats = getUsageStats();
    if (usageStats.today.requests >= limits.dailyRequestLimit) {
      throw new GeminiError(
        `Daily Gemini limit reached (${limits.dailyRequestLimit} requests today).`,
        429,
        'DAILY_LIMIT_REACHED'
      );
    }
    if (usageStats.today.totalTokens >= limits.dailyTokenLimit) {
      throw new GeminiError('Daily Gemini token budget reached.', 429, 'TOKEN_BUDGET_REACHED');
    }

    const dynamicNames = stmtListMembers.all().map((m) => m.name).join(', ') || 'Family';
    const dynamicRooms =
      (sonosService?.rooms || []).map((r) => r.name).join(', ') || 'Living Room, Kitchen, Office';

    const client = await getClient();
    let res;
    try {
      res = await client.interactions.create({
        model: FAST_MODEL,
        input: [
          {
            type: 'text',
            text: `Transcribe the spoken English audio verbatim into plain text for a family home assistant (household names: ${dynamicNames}; devices: Sonos, ${dynamicRooms}, Tapo, Govee). Return ONLY the spoken transcript with no quotes or commentary. If silent or unintelligible, return an empty string.`,
          },
          {
            type: 'audio',
            data: cleanedB64,
            mime_type: cleanMime,
          },
        ],
        generation_config: { max_output_tokens: 180 },
      });
      recordUsage(FAST_MODEL, res.usage);
    } catch (err) {
      if (err instanceof GeminiError) throw err;
      throw new GeminiError(
        String(err?.message || 'Could not transcribe voice clip').slice(0, 220),
        502,
        'TRANSCRIBE_ERROR'
      );
    }

    return extractTextFromInteraction(res).replace(/^["']|["']$/g, '').trim();
  }

  function resetConversation(sessionId) {
    if (sessionId) {
      sessionChains.delete(sessionId);
    }
    return { ok: true };
  }

  function getStatus() {
    return {
      configured: Boolean(getApiKey()),
      models: {
        fast: FAST_MODEL,
        smart: SMART_MODEL,
      },
      limits: getLimits(),
      usage: getUsageStats(),
    };
  }

  return {
    getStatus,
    updateLimits,
    chat,
    transcribeAudio,
    resetConversation,
  };
}

function formatActionSummary(tool, args, result) {
  if (result?.error) return `${tool}: ${result.error}`;
  if (tool === 'control_lights') {
    return `${result.target || args.target}: ${result.on ? 'On' : 'Off'}`;
  }
  if (tool === 'control_sonos') {
    if (result.playing) return `Playing "${result.playing}" in ${result.room}`;
    if (typeof result.volume === 'number') return `${result.room} volume → ${result.volume}%`;
    return `${result.room}: ${result.action}`;
  }
  if (tool === 'create_calendar_event') {
    return result.recurring
      ? `Added repeating "${result.title}" (${result.occurrences} events)`
      : `Added "${result.title}" to ${result.calendar}`;
  }
  if (tool === 'get_calendar_events') {
    return `Checked calendar (${result.count} events)`;
  }
  if (tool === 'list_lights') {
    return `Checked lights (${result.onCount}/${result.total} on)`;
  }
  if (tool === 'get_sonos_status') {
    return `Checked Sonos (${result.rooms?.length || 0} rooms)`;
  }
  if (tool === 'open_dashboard') {
    const labels = {
      today: 'Today',
      calendar: 'Calendar',
      home: 'Lights',
      sonos: 'Sonos',
      chores: 'Chores',
      meals: 'Meals',
      screensaver: 'Screensaver',
    };
    return `Opening ${labels[result.navigateTo] || result.navigateTo}`;
  }
  return tool;
}

function inferTargetTabForTool(tool, result) {
  if (tool === 'open_dashboard' && result?.navigateTo) return result.navigateTo;
  if (tool === 'get_calendar_events' || tool === 'create_calendar_event') return 'calendar';
  if (tool === 'list_lights' || tool === 'control_lights') return 'home';
  if (tool === 'get_sonos_status' || tool === 'control_sonos') return 'sonos';
  return null;
}

export default createGeminiService;
