import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(DATA_DIR, 0o700);
  } catch {
    // Best effort on filesystems that ignore POSIX permissions.
  }
}

export function getLocalDateString(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDaysLocal(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  return getLocalDateString(next);
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw err;
  }
}

export function initDatabase(dbPath = path.join(DATA_DIR, 'family-hub.db')) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('parent', 'kiosk')),
      csrf_token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS kiosk_codes (
      code_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('parent', 'kid', 'family')),
      color TEXT NOT NULL,
      stars INTEGER NOT NULL DEFAULT 0 CHECK (stars >= 0),
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS calendar_feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
      color TEXT NOT NULL DEFAULT '#10B981',
      last_synced_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
      start_time TEXT NOT NULL,
      end_time TEXT,
      all_day INTEGER NOT NULL DEFAULT 0,
      location TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      feed_id INTEGER REFERENCES calendar_feeds(id) ON DELETE CASCADE,
      external_uid TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_start_time ON events(start_time);
    CREATE INDEX IF NOT EXISTS idx_events_feed_id ON events(feed_id);

    CREATE TABLE IF NOT EXISTS chores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      routine TEXT NOT NULL CHECK (routine IN ('morning', 'after-school', 'bedtime')),
      stars INTEGER NOT NULL DEFAULT 1 CHECK (stars >= 1 AND stars <= 50),
      sort_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS chore_completions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      completed_date TEXT NOT NULL,
      stars_awarded INTEGER NOT NULL,
      completed_at TEXT NOT NULL,
      UNIQUE(chore_id, completed_date)
    );

    CREATE INDEX IF NOT EXISTS idx_chore_completions_date ON chore_completions(completed_date);

    CREATE TABLE IF NOT EXISTS rewards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      cost INTEGER NOT NULL CHECK (cost >= 1 AND cost <= 1000),
      icon TEXT NOT NULL DEFAULT 'star',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reward_redemptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reward_id INTEGER REFERENCES rewards(id) ON DELETE SET NULL,
      reward_title TEXT NOT NULL,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      cost INTEGER NOT NULL,
      redeemed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meals (
      day_of_week INTEGER PRIMARY KEY CHECK (day_of_week >= 0 AND day_of_week <= 6),
      title TEXT NOT NULL DEFAULT '',
      ingredients TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS list_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_type TEXT NOT NULL CHECK (list_type IN ('grocery', 'todo')),
      text TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 1,
      countdown_date TEXT,
      color TEXT NOT NULL DEFAULT '#FEF3C7',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS google_calendars (
      id TEXT PRIMARY KEY,
      summary TEXT NOT NULL,
      access_role TEXT NOT NULL DEFAULT 'reader',
      background_color TEXT NOT NULL DEFAULT '#10B981',
      member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      is_primary INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_usage (
      date_key TEXT NOT NULL,
      model TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (date_key, model)
    );

    CREATE TABLE IF NOT EXISTS jukebox_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      uri TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT 'album',
      art_url TEXT NOT NULL DEFAULT '',
      track_count INTEGER,
      preview_tracks_json TEXT NOT NULL DEFAULT '[]',
      member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(uri, member_id)
    );

    CREATE TABLE IF NOT EXISTS radio_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      stream_url TEXT NOT NULL DEFAULT '',
      tunein_id TEXT NOT NULL DEFAULT '',
      art_url TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hub_devices (
      id TEXT PRIMARY KEY,
      device_type TEXT NOT NULL CHECK (device_type IN ('fire_tablet', 'amoled', 'phone', 'desktop')),
      role TEXT NOT NULL CHECK (role IN ('kiosk', 'parent', 'amoled')),
      name TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      firmware_version TEXT NOT NULL DEFAULT '',
      screen_state TEXT NOT NULL DEFAULT 'awake',
      paused INTEGER NOT NULL DEFAULT 0,
      terminated INTEGER NOT NULL DEFAULT 0,
      use_custom_sleep INTEGER NOT NULL DEFAULT 0,
      sleep_enabled INTEGER NOT NULL DEFAULT 1,
      sleep_start TEXT NOT NULL DEFAULT '22:00',
      sleep_end TEXT NOT NULL DEFAULT '07:00',
      sleep_style TEXT NOT NULL DEFAULT 'dim-clock',
      screensaver_minutes INTEGER NOT NULL DEFAULT 5,
      cmd_seq INTEGER NOT NULL DEFAULT 0,
      last_cmd TEXT NOT NULL DEFAULT '',
      reload_seq INTEGER NOT NULL DEFAULT 0,
      screensaver_seq INTEGER NOT NULL DEFAULT 0,
      night_seq INTEGER NOT NULL DEFAULT 0,
      wake_seq INTEGER NOT NULL DEFAULT 0,
      jukebox_skin TEXT NOT NULL DEFAULT '',
      allowed_lights_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_hub_devices_last_seen ON hub_devices(last_seen_at);
  `);

  migrateEventsForGoogle(db);
  seedDefaults(db);
  return db;
}

function migrateEventsForGoogle(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
  if (!cols.has('google_calendar_id')) {
    db.exec('ALTER TABLE events ADD COLUMN google_calendar_id TEXT');
  }
  if (!cols.has('google_event_id')) {
    db.exec('ALTER TABLE events ADD COLUMN google_event_id TEXT');
  }
  if (!cols.has('attendees_json')) {
    db.exec("ALTER TABLE events ADD COLUMN attendees_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!cols.has('can_edit')) {
    db.exec('ALTER TABLE events ADD COLUMN can_edit INTEGER NOT NULL DEFAULT 1');
  }
  if (!cols.has('visibility')) {
    db.exec("ALTER TABLE events ADD COLUMN visibility TEXT NOT NULL DEFAULT 'default'");
  }
  if (!cols.has('event_type')) {
    db.exec("ALTER TABLE events ADD COLUMN event_type TEXT NOT NULL DEFAULT 'default'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_google_cal ON events(google_calendar_id)');

  const memberCols = new Set(db.prepare('PRAGMA table_info(members)').all().map((c) => c.name));
  if (!memberCols.has('email')) {
    db.exec("ALTER TABLE members ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  }

  // Migrate jukebox_items to per-member shelves with UNIQUE(uri, member_id)
  const jbCols = new Set(db.prepare('PRAGMA table_info(jukebox_items)').all().map((c) => c.name));
  if (!jbCols.has('member_id')) {
    const familyRow = db.prepare("SELECT id FROM members WHERE role = 'family' ORDER BY id ASC LIMIT 1").get();
    const defaultMemberId = familyRow ? Number(familyRow.id) : null;
    withTransaction(db, () => {
      db.exec(`
        CREATE TABLE jukebox_items_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          artist TEXT NOT NULL DEFAULT '',
          uri TEXT NOT NULL,
          item_type TEXT NOT NULL DEFAULT 'album',
          art_url TEXT NOT NULL DEFAULT '',
          track_count INTEGER,
          preview_tracks_json TEXT NOT NULL DEFAULT '[]',
          member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE(uri, member_id)
        );
      `);
      const existing = db
        .prepare(
          'SELECT id, title, artist, uri, item_type, art_url, track_count, preview_tracks_json, sort_order, created_at FROM jukebox_items'
        )
        .all();
      const ins = db.prepare(
        'INSERT INTO jukebox_items_v2 (id, title, artist, uri, item_type, art_url, track_count, preview_tracks_json, member_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const r of existing) {
        ins.run(
          r.id,
          r.title,
          r.artist,
          r.uri,
          r.item_type,
          r.art_url,
          r.track_count,
          r.preview_tracks_json,
          defaultMemberId,
          r.sort_order,
          r.created_at
        );
      }
      db.exec('DROP TABLE jukebox_items; ALTER TABLE jukebox_items_v2 RENAME TO jukebox_items;');
    });
  }

  // One-time migration: auto-enable the new Jukebox tab if user previously customised visibleTabs
  const migratedRow = db.prepare("SELECT value FROM settings WHERE key = 'jukeboxTabMigrated'").get();
  if (!migratedRow) {
    const visRow = db.prepare("SELECT value FROM settings WHERE key = 'visibleTabs'").get();
    if (visRow && typeof visRow.value === 'string' && visRow.value.trim()) {
      const parts = visRow.value
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!parts.includes('jukebox')) {
        parts.push('jukebox');
        db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run('visibleTabs', parts.join(','));
      }
    }
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('jukeboxTabMigrated', '1');
  }

  // One-time migration: auto-enable the new dedicated Spotify tab if user previously customised visibleTabs
  const spotifyMigratedRow = db
    .prepare("SELECT value FROM settings WHERE key = 'spotifyTabMigrated'")
    .get();
  if (!spotifyMigratedRow) {
    const visRow = db.prepare("SELECT value FROM settings WHERE key = 'visibleTabs'").get();
    if (visRow && typeof visRow.value === 'string' && visRow.value.trim()) {
      const parts = visRow.value
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!parts.includes('spotify')) {
        const sonosIdx = parts.indexOf('sonos');
        if (sonosIdx >= 0) {
          parts.splice(sonosIdx + 1, 0, 'spotify');
        } else {
          parts.push('spotify');
        }
        db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run('visibleTabs', parts.join(','));
      }
    }
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('spotifyTabMigrated', '1');
  }

  // One-time migration: auto-enable the new Roberts Radio tab right after Jukebox
  const radioMigratedRow = db
    .prepare("SELECT value FROM settings WHERE key = 'radioTabMigrated'")
    .get();
  if (!radioMigratedRow) {
    const visRow = db.prepare("SELECT value FROM settings WHERE key = 'visibleTabs'").get();
    if (visRow && typeof visRow.value === 'string' && visRow.value.trim()) {
      const parts = visRow.value
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!parts.includes('radio')) {
        const jbIdx = parts.indexOf('jukebox');
        if (jbIdx >= 0) {
          parts.splice(jbIdx + 1, 0, 'radio');
        } else {
          parts.push('radio');
        }
        db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run('visibleTabs', parts.join(','));
      }
    }
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('radioTabMigrated', '1');
  }

  // Ensure hub_devices has per-device jukebox_skin and allowed_lights_json columns on existing databases
  const devCols = new Set(db.prepare('PRAGMA table_info(hub_devices)').all().map((c) => c.name));
  if (!devCols.has('jukebox_skin')) {
    db.exec("ALTER TABLE hub_devices ADD COLUMN jukebox_skin TEXT NOT NULL DEFAULT ''");
  }
  if (!devCols.has('allowed_lights_json')) {
    db.exec("ALTER TABLE hub_devices ADD COLUMN allowed_lights_json TEXT NOT NULL DEFAULT '[]'");
  }
}

function seedDefaults(db) {
  const defaultSettings = [
    ['hubName', 'Family Hub'],
    ['defaultSonosRoom', process.env.DEFAULT_SONOS_ROOM || 'Living Room'],
    ['weatherLat', process.env.WEATHER_LAT || '51.5072'],
    ['weatherLon', process.env.WEATHER_LON || '-0.1276'],
    ['weatherLabel', process.env.WEATHER_LABEL || 'Home'],
    ['screensaverMinutes', '5'],
    ['timeFormat', '24h'],
    ['tempUnit', 'C'],
    ['onboardingCompleted', 'false']
  ];

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [key, value] of defaultSettings) {
    insertSetting.run(key, String(value));
  }

  const memberCount = db.prepare('SELECT COUNT(*) AS count FROM members').get();
  if (memberCount && Number(memberCount.count) > 0) {
    return;
  }

  const nowIso = new Date().toISOString();
  const now = new Date();
  const todayStr = getLocalDateString(now);
  const tomorrowStr = addDaysLocal(now, 1);
  const dayAfterStr = addDaysLocal(now, 2);
  const countdownStr = addDaysLocal(now, 21);

  withTransaction(db, () => {
    const insertMember = db.prepare(
      'INSERT INTO members (name, role, color, stars, sort_order) VALUES (?, ?, ?, ?, ?)'
    );
    insertMember.run('Parent 1', 'parent', '#3B82F6', 0, 1);
    insertMember.run('Parent 2', 'parent', '#EC4899', 0, 2);
    const kidOneId = Number(insertMember.run('Kid 1', 'kid', '#8B5CF6', 12, 3).lastInsertRowid);
    const kidTwoId = Number(insertMember.run('Kid 2', 'kid', '#F59E0B', 10, 4).lastInsertRowid);
    const familyId = Number(insertMember.run('Family', 'family', '#10B981', 0, 5).lastInsertRowid);

    const insertChore = db.prepare(
      'INSERT INTO chores (member_id, title, routine, stars, sort_order, active) VALUES (?, ?, ?, ?, ?, 1)'
    );
    const starterChores = [
      { title: 'Brush teeth', routine: 'morning', stars: 1, sort: 1 },
      { title: 'Make bed', routine: 'morning', stars: 1, sort: 2 },
      { title: 'Get dressed', routine: 'morning', stars: 1, sort: 3 },
      { title: 'Homework / Reading', routine: 'after-school', stars: 2, sort: 4 },
      { title: 'Tidy toys', routine: 'after-school', stars: 1, sort: 5 },
      { title: 'Pyjamas & story', routine: 'bedtime', stars: 1, sort: 6 }
    ];
    for (const kidId of [kidOneId, kidTwoId]) {
      for (const chore of starterChores) {
        insertChore.run(kidId, chore.title, chore.routine, chore.stars, chore.sort);
      }
    }

    const insertReward = db.prepare(
      'INSERT INTO rewards (title, cost, icon, created_at) VALUES (?, ?, ?, ?)'
    );
    insertReward.run('Pick Family Movie Night', 10, 'film', nowIso);
    insertReward.run('Extra 20m Game Time', 8, 'gamepad', nowIso);
    insertReward.run('Ice Cream Treat Trip', 15, 'ice-cream', nowIso);

    const insertMeal = db.prepare(
      'INSERT INTO meals (day_of_week, title, ingredients, notes, updated_at) VALUES (?, ?, ?, ?, ?)'
    );
    insertMeal.run(
      0,
      'Spaghetti Bolognese',
      'Spaghetti, Beef mince, Chopped tomatoes, Garlic, Parmesan',
      'Family favourite',
      nowIso
    );
    insertMeal.run(
      2,
      'Build-Your-Own Tacos',
      'Taco shells, Chicken breast, Lettuce, Grated cheese, Mild salsa',
      'Serve with sweetcorn',
      nowIso
    );
    insertMeal.run(
      6,
      'Sunday Roast Chicken',
      'Whole chicken, Potatoes, Carrots, Broccoli, Gravy',
      '5:30 PM family dinner',
      nowIso
    );

    const insertEvent = db.prepare(
      'INSERT INTO events (title, member_id, start_time, end_time, all_day, location, notes, feed_id, external_uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)'
    );
    insertEvent.run(
      'Family Dinner & Catch-Up',
      familyId,
      `${todayStr}T18:00:00`,
      `${todayStr}T19:00:00`,
      0,
      'Dining Room',
      'Share highlights from the day',
      nowIso
    );
    insertEvent.run(
      'Swimming Lessons',
      kidOneId,
      `${tomorrowStr}T16:15:00`,
      `${tomorrowStr}T17:00:00`,
      0,
      'Leisure Centre',
      'Remember goggles and towels',
      nowIso
    );
    insertEvent.run(
      'Family Movie Night',
      familyId,
      `${dayAfterStr}T19:00:00`,
      `${dayAfterStr}T21:00:00`,
      0,
      'Living Room',
      'Popcorn ready!',
      nowIso
    );

    const insertList = db.prepare(
      'INSERT INTO list_items (list_type, text, completed, category, created_at) VALUES (?, ?, 0, ?, ?)'
    );
    insertList.run('grocery', 'Semi-skimmed milk', 'Dairy', nowIso);
    insertList.run('grocery', 'Apples & bananas', 'Produce', nowIso);
    insertList.run('grocery', 'Wholemeal bread', 'Bakery', nowIso);
    insertList.run('todo', 'Pack PE kits for school', 'School', nowIso);
    insertList.run('todo', 'Charge tablet before weekend trip', 'Home', nowIso);

    const insertNote = db.prepare(
      'INSERT INTO notes (text, pinned, countdown_date, color, created_at) VALUES (?, 1, ?, ?, ?)'
    );
    insertNote.run(
      'Welcome to Family Hub! Tap any chore to earn stars.',
      null,
      '#FEF3C7',
      nowIso
    );
    insertNote.run(
      'Family Weekend Adventure',
      countdownStr,
      '#E0F2FE',
      nowIso
    );
  });
}

export const ALL_HUB_SECTIONS = ['today', 'calendar', 'chores', 'meals', 'home', 'sonos', 'spotify', 'jukebox', 'radio', 'gemini'];
export const AMBIENT_THEMES = ['stone', 'slate', 'sage'];
export const JUKEBOX_SKINS = [
  'black-frame',
  'white-frame',
  'walnut-vinyl',
  'retro-hifi',
  'ipod-classic',
  'winamp-classic',
];

export function parseVisibleTabs(raw) {
  const allowed = new Set(ALL_HUB_SECTIONS);
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const picked = raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => allowed.has(s));
    const unique = ALL_HUB_SECTIONS.filter((s) => picked.includes(s));
    if (unique.length > 0) return unique;
  }
  return [...ALL_HUB_SECTIONS];
}

const CLOCK_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function getSettingsMap(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    hubName: map.hubName || 'Family Hub',
    defaultSonosRoom: map.defaultSonosRoom || 'Living Room',
    weatherLat: Number.parseFloat(map.weatherLat ?? '51.5072'),
    weatherLon: Number.parseFloat(map.weatherLon ?? '-0.1276'),
    weatherLabel: map.weatherLabel || 'Home',
    screensaverMinutes: Number.parseInt(map.screensaverMinutes ?? '5', 10),
    screensaverStyle: map.screensaverStyle === 'photos' ? 'photos' : 'ambient',
    ambientTheme: AMBIENT_THEMES.includes(map.ambientTheme) ? map.ambientTheme : 'stone',
    timeFormat: map.timeFormat === '12h' ? '12h' : '24h',
    tempUnit: map.tempUnit === 'F' ? 'F' : 'C',
    visibleTabs: parseVisibleTabs(map.visibleTabs),
    nightModeEnabled: map.nightModeEnabled !== 'false',
    nightModeStart: CLOCK_HHMM_RE.test(map.nightModeStart || '') ? map.nightModeStart : '22:00',
    nightModeEnd: CLOCK_HHMM_RE.test(map.nightModeEnd || '') ? map.nightModeEnd : '07:00',
    nightModeStyle: map.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
    jukeboxSkin: JUKEBOX_SKINS.includes(map.jukeboxSkin) ? map.jukeboxSkin : 'black-frame',
    onboardingCompleted: map.onboardingCompleted === 'true' ? 'true' : 'false'
  };
}
