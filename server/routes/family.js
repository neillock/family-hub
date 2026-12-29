import express from 'express';
import { ALL_HUB_SECTIONS, getLocalDateString, getSettingsMap, withTransaction } from '../db.js';
import { fetchAndParseIcs, validateFeedUrl } from '../ical.js';
import { GoogleCalendarError, parseAttendees, parseRecurrence } from '../googleCalendar.js';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const VALID_ROUTINES = new Set(['morning', 'after-school', 'bedtime']);
const VALID_LIST_TYPES = new Set(['grocery', 'todo']);
const VALID_ICON_RE = /^[a-z0-9-]{1,30}$/;

function parsePositiveInt(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function parseNonNegInt(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) return null;
  return num;
}

function cleanString(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;

function mapMember(row) {
  return {
    id: Number(row.id),
    name: row.name,
    role: row.role,
    color: row.color,
    email: row.email || '',
    stars: Number(row.stars),
    sortOrder: Number(row.sort_order)
  };
}

function parseAttendeesJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapEvent(row) {
  const isPrivate = row.visibility === 'private';
  return {
    id: Number(row.id),
    title: isPrivate ? 'Busy' : row.title,
    memberId: row.member_id === null ? null : Number(row.member_id),
    startTime: row.start_time,
    endTime: row.end_time || null,
    allDay: Boolean(row.all_day),
    location: isPrivate ? '' : row.location || '',
    notes: isPrivate ? '' : row.notes || '',
    feedId: row.feed_id === null ? null : Number(row.feed_id),
    googleCalendarId: row.google_calendar_id || null,
    googleEventId: row.google_event_id || null,
    attendees: isPrivate ? [] : parseAttendeesJson(row.attendees_json),
    visibility: isPrivate ? 'private' : 'default',
    eventType: row.event_type || 'default',
    canEdit: !isPrivate && row.feed_id === null && row.can_edit !== 0
  };
}

function mapFeed(row) {
  return {
    id: Number(row.id),
    name: row.name,
    url: row.url,
    memberId: row.member_id === null ? null : Number(row.member_id),
    color: row.color || '#10B981',
    lastSyncedAt: row.last_synced_at || null,
    lastError: row.last_error || null
  };
}

function mapReward(row) {
  return {
    id: Number(row.id),
    title: row.title,
    cost: Number(row.cost),
    icon: row.icon || 'star'
  };
}

function mapRedemption(row) {
  return {
    id: Number(row.id),
    rewardId: row.reward_id === null ? null : Number(row.reward_id),
    rewardTitle: row.reward_title,
    memberId: Number(row.member_id),
    cost: Number(row.cost),
    redeemedAt: row.redeemed_at
  };
}

function mapListItem(row) {
  return {
    id: Number(row.id),
    listType: row.list_type,
    text: row.text,
    completed: Boolean(row.completed),
    category: row.category || ''
  };
}

function mapNote(row) {
  return {
    id: Number(row.id),
    text: row.text,
    pinned: Boolean(row.pinned),
    countdownDate: row.countdown_date || null,
    color: row.color || '#FEF3C7',
    createdAt: row.created_at
  };
}

function mapMeal(row) {
  return {
    dayOfWeek: Number(row.day_of_week),
    title: row.title || '',
    ingredients: row.ingredients || '',
    notes: row.notes || ''
  };
}

export function createFamilyRouter(db, { onSettingsUpdated, requireParent, googleCalendarService } = {}) {
  const router = express.Router();
  const parentOnly =
    typeof requireParent === 'function'
      ? requireParent
      : (req, res, next) => {
          if (!req.session) return res.status(401).json({ error: 'Authentication required' });
          if (req.session.role !== 'parent') return res.status(403).json({ error: 'Parent role required' });
          return next();
        };

  const stmtListMembers = db.prepare(
    'SELECT id, name, role, color, email, stars, sort_order FROM members ORDER BY sort_order ASC, id ASC'
  );
  const stmtGetMember = db.prepare(
    'SELECT id, name, role, color, email, stars, sort_order FROM members WHERE id = ?'
  );
  const stmtUpdateMember = db.prepare(
    'UPDATE members SET name = ?, color = ?, email = ?, stars = ? WHERE id = ?'
  );

  const stmtListEvents = db.prepare(
    'SELECT id, title, member_id, start_time, end_time, all_day, location, notes, feed_id, google_calendar_id, google_event_id, attendees_json, can_edit, visibility, event_type FROM events ORDER BY start_time ASC, id ASC'
  );
  const stmtGetEvent = db.prepare(
    'SELECT id, title, member_id, start_time, end_time, all_day, location, notes, feed_id, google_calendar_id, google_event_id, attendees_json, can_edit, visibility, event_type FROM events WHERE id = ?'
  );
  const stmtInsertEvent = db.prepare(
    'INSERT INTO events (title, member_id, start_time, end_time, all_day, location, notes, feed_id, external_uid, created_at, google_calendar_id, google_event_id, attendees_json, can_edit, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdateEvent = db.prepare(
    'UPDATE events SET title = ?, member_id = ?, start_time = ?, end_time = ?, all_day = ?, location = ?, notes = ?, attendees_json = ?, visibility = ? WHERE id = ?'
  );
  const stmtDeleteEvent = db.prepare('DELETE FROM events WHERE id = ?');
  const stmtDeleteEventsByFeed = db.prepare('DELETE FROM events WHERE feed_id = ?');

  const stmtListFeeds = db.prepare(
    'SELECT id, name, url, member_id, color, last_synced_at, last_error FROM calendar_feeds ORDER BY id ASC'
  );
  const stmtGetFeed = db.prepare(
    'SELECT id, name, url, member_id, color, last_synced_at, last_error FROM calendar_feeds WHERE id = ?'
  );
  const stmtInsertFeed = db.prepare(
    'INSERT INTO calendar_feeds (name, url, member_id, color, last_synced_at, last_error, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)'
  );
  const stmtDeleteFeed = db.prepare('DELETE FROM calendar_feeds WHERE id = ?');
  const stmtUpdateFeedSyncOk = db.prepare(
    'UPDATE calendar_feeds SET last_synced_at = ?, last_error = NULL WHERE id = ?'
  );
  const stmtUpdateFeedSyncErr = db.prepare(
    'UPDATE calendar_feeds SET last_error = ? WHERE id = ?'
  );

  const stmtListChores = db.prepare(
    'SELECT id, member_id, title, routine, stars, sort_order FROM chores WHERE active = 1 ORDER BY sort_order ASC, id ASC'
  );
  const stmtGetChore = db.prepare(
    'SELECT id, member_id, title, routine, stars, sort_order FROM chores WHERE id = ? AND active = 1'
  );
  const stmtInsertChore = db.prepare(
    'INSERT INTO chores (member_id, title, routine, stars, sort_order, active) VALUES (?, ?, ?, ?, ?, 1)'
  );
  const stmtDeleteChore = db.prepare('DELETE FROM chores WHERE id = ?');
  const stmtListCompletionsForDate = db.prepare(
    'SELECT chore_id FROM chore_completions WHERE completed_date = ?'
  );
  const stmtGetCompletion = db.prepare(
    'SELECT id, stars_awarded FROM chore_completions WHERE chore_id = ? AND completed_date = ?'
  );
  const stmtInsertCompletion = db.prepare(
    'INSERT INTO chore_completions (chore_id, member_id, completed_date, stars_awarded, completed_at) VALUES (?, ?, ?, ?, ?)'
  );
  const stmtDeleteCompletion = db.prepare('DELETE FROM chore_completions WHERE id = ?');
  const stmtAddMemberStars = db.prepare(
    'UPDATE members SET stars = stars + ? WHERE id = ?'
  );
  const stmtSubMemberStarsClamped = db.prepare(
    'UPDATE members SET stars = MAX(0, stars - ?) WHERE id = ?'
  );
  const stmtDeductMemberStarsStrict = db.prepare(
    'UPDATE members SET stars = stars - ? WHERE id = ? AND stars >= ?'
  );

  const stmtListRewards = db.prepare(
    'SELECT id, title, cost, icon FROM rewards ORDER BY cost ASC, id ASC'
  );
  const stmtGetReward = db.prepare(
    'SELECT id, title, cost, icon FROM rewards WHERE id = ?'
  );
  const stmtInsertReward = db.prepare(
    'INSERT INTO rewards (title, cost, icon, created_at) VALUES (?, ?, ?, ?)'
  );
  const stmtDeleteReward = db.prepare('DELETE FROM rewards WHERE id = ?');
  const stmtListRedemptions = db.prepare(
    'SELECT id, reward_id, reward_title, member_id, cost, redeemed_at FROM reward_redemptions ORDER BY id DESC LIMIT 25'
  );
  const stmtInsertRedemption = db.prepare(
    'INSERT INTO reward_redemptions (reward_id, reward_title, member_id, cost, redeemed_at) VALUES (?, ?, ?, ?, ?)'
  );

  const stmtListMeals = db.prepare(
    'SELECT day_of_week, title, ingredients, notes FROM meals ORDER BY day_of_week ASC'
  );
  const stmtGetMeal = db.prepare(
    'SELECT day_of_week, title, ingredients, notes FROM meals WHERE day_of_week = ?'
  );
  const stmtUpsertMeal = db.prepare(
    `INSERT INTO meals (day_of_week, title, ingredients, notes, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day_of_week) DO UPDATE SET
       title = excluded.title,
       ingredients = excluded.ingredients,
       notes = excluded.notes,
       updated_at = excluded.updated_at`
  );

  const stmtListItems = db.prepare(
    'SELECT id, list_type, text, completed, category FROM list_items ORDER BY completed ASC, id DESC'
  );
  const stmtGetListItem = db.prepare(
    'SELECT id, list_type, text, completed, category FROM list_items WHERE id = ?'
  );
  const stmtListUncheckedGroceries = db.prepare(
    "SELECT text FROM list_items WHERE list_type = 'grocery' AND completed = 0"
  );
  const stmtInsertListItem = db.prepare(
    'INSERT INTO list_items (list_type, text, completed, category, created_at) VALUES (?, ?, 0, ?, ?)'
  );
  const stmtToggleListItem = db.prepare(
    'UPDATE list_items SET completed = CASE WHEN completed = 0 THEN 1 ELSE 0 END WHERE id = ?'
  );
  const stmtDeleteListItem = db.prepare('DELETE FROM list_items WHERE id = ?');
  const stmtClearCompletedByType = db.prepare(
    'DELETE FROM list_items WHERE completed = 1 AND list_type = ?'
  );
  const stmtClearCompletedAll = db.prepare(
    'DELETE FROM list_items WHERE completed = 1'
  );

  const stmtListNotes = db.prepare(
    'SELECT id, text, pinned, countdown_date, color, created_at FROM notes ORDER BY pinned DESC, id DESC'
  );
  const stmtInsertNote = db.prepare(
    'INSERT INTO notes (text, pinned, countdown_date, color, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const stmtDeleteNote = db.prepare('DELETE FROM notes WHERE id = ?');

  const stmtUpsertSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );

  async function syncSingleFeed(feedRow) {
    try {
      const parsedEvents = await fetchAndParseIcs(feedRow.url);
      const nowIso = new Date().toISOString();

      withTransaction(db, () => {
        stmtDeleteEventsByFeed.run(feedRow.id);
        for (const ev of parsedEvents) {
          stmtInsertEvent.run(
            ev.title,
            feedRow.member_id ?? null,
            ev.startTime,
            ev.endTime,
            ev.allDay ? 1 : 0,
            ev.location,
            ev.notes,
            feedRow.id,
            ev.externalUid,
            nowIso,
            null,
            null,
            '[]',
            0,
            'default'
          );
        }
        stmtUpdateFeedSyncOk.run(nowIso, feedRow.id);
      });

      return { feedId: Number(feedRow.id), ok: true, count: parsedEvents.length, error: null };
    } catch (err) {
      const safeErr = cleanString(err?.message || 'Calendar sync failed', 200) || 'Calendar sync failed';
      stmtUpdateFeedSyncErr.run(safeErr, feedRow.id);
      return { feedId: Number(feedRow.id), ok: false, count: 0, error: safeErr };
    }
  }

  function buildMealsWeek() {
    const rows = stmtListMeals.all();
    const byDay = new Map();
    for (const row of rows) {
      byDay.set(Number(row.day_of_week), mapMeal(row));
    }
    const result = [];
    for (let day = 0; day <= 6; day += 1) {
      result.push(
        byDay.get(day) || {
          dayOfWeek: day,
          title: '',
          ingredients: '',
          notes: ''
        }
      );
    }
    return result;
  }

  // GET /api/family/bootstrap
  router.get('/bootstrap', (_req, res) => {
    const today = getLocalDateString();
    const completedSet = new Set(
      stmtListCompletionsForDate.all(today).map((r) => Number(r.chore_id))
    );

    const members = stmtListMembers.all().map(mapMember);
    const events = stmtListEvents.all().map(mapEvent);
    const feeds = stmtListFeeds.all().map(mapFeed);
    const chores = stmtListChores.all().map((row) => ({
      id: Number(row.id),
      memberId: Number(row.member_id),
      title: row.title,
      routine: row.routine,
      stars: Number(row.stars),
      sortOrder: Number(row.sort_order),
      completedToday: completedSet.has(Number(row.id))
    }));
    const rewards = stmtListRewards.all().map(mapReward);
    const redemptions = stmtListRedemptions.all().map(mapRedemption);
    const meals = buildMealsWeek();
    const lists = stmtListItems.all().map(mapListItem);
    const notes = stmtListNotes.all().map(mapNote);
    const settings = getSettingsMap(db);
    const googleStatus = googleCalendarService ? googleCalendarService.getStatus() : null;

    return res.json({
      today,
      members,
      events,
      feeds,
      googleCalendars: googleStatus?.calendars || [],
      googleConnected: Boolean(googleStatus?.connected),
      chores,
      rewards,
      redemptions,
      meals,
      lists,
      notes,
      settings
    });
  });

  // PATCH /api/family/members/:id
  router.patch('/members/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid member id' });

    const existing = stmtGetMember.get(id);
    if (!existing) return res.status(404).json({ error: 'Member not found' });

    let nextName = existing.name;
    if (req.body?.name !== undefined) {
      const cleaned = cleanString(req.body.name, 40);
      if (!cleaned) {
        return res.status(400).json({ error: 'Member name cannot be empty' });
      }
      nextName = cleaned;
    }

    let nextColor = existing.color;
    if (req.body?.color !== undefined) {
      if (typeof req.body.color !== 'string' || !HEX_COLOR_RE.test(req.body.color.trim())) {
        return res.status(400).json({ error: 'Color must be a hex value like #3B82F6' });
      }
      nextColor = req.body.color.trim().toUpperCase();
    }

    let nextEmail = existing.email || '';
    if (req.body?.email !== undefined) {
      const cleanedEmail = cleanString(req.body.email, 160).toLowerCase();
      if (cleanedEmail && !EMAIL_RE.test(cleanedEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address' });
      }
      nextEmail = cleanedEmail;
    }

    let nextStars = Number(existing.stars);
    if (req.body?.stars !== undefined) {
      const parsedStars = parseNonNegInt(req.body.stars);
      if (parsedStars === null || parsedStars > 10000) {
        return res.status(400).json({ error: 'Stars must be an integer between 0 and 10000' });
      }
      nextStars = parsedStars;
    }

    stmtUpdateMember.run(nextName, nextColor, nextEmail, nextStars, id);
    return res.json({ member: mapMember(stmtGetMember.get(id)) });
  });

  // POST /api/family/events (open to both parent phone & wall tablet; writes to Google Calendar + sends invites when selected)
  router.post('/events', async (req, res) => {
    const title = cleanString(req.body?.title, 140);
    if (!title) return res.status(400).json({ error: 'Event title is required' });

    const rawMemberId = req.body?.memberId ?? req.body?.member_id;
    let memberId = null;
    if (rawMemberId !== undefined && rawMemberId !== null && rawMemberId !== '') {
      memberId = parsePositiveInt(rawMemberId);
      if (!memberId || !stmtGetMember.get(memberId)) {
        return res.status(400).json({ error: 'Invalid family member' });
      }
    }

    const startTime = cleanString(req.body?.startTime ?? req.body?.start_time, 40);
    if (!startTime || !ISO_DATETIME_RE.test(startTime)) {
      return res.status(400).json({ error: 'Valid startTime is required' });
    }

    const rawEnd = req.body?.endTime ?? req.body?.end_time;
    let endTime = null;
    if (rawEnd !== undefined && rawEnd !== null && rawEnd !== '') {
      const cleanedEnd = cleanString(rawEnd, 40);
      if (!ISO_DATETIME_RE.test(cleanedEnd)) {
        return res.status(400).json({ error: 'Invalid endTime format' });
      }
      endTime = cleanedEnd;
    }

    const allDay = Boolean(req.body?.allDay ?? req.body?.all_day);
    const location = cleanString(req.body?.location, 140);
    const notes = cleanString(req.body?.notes, 500);
    const visibility = req.body?.visibility === 'private' ? 'private' : 'default';

    let parsedAttendees = [];
    try {
      parsedAttendees = parseAttendees(req.body?.attendees);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Invalid guest email address' });
    }

    let recurrence = null;
    try {
      const baseStartDate = cleanString(req.body?.startDate || startTime.slice(0, 10), 10);
      recurrence = parseRecurrence(req.body?.recurrence, baseStartDate);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Invalid repeat schedule' });
    }

    const rawGoogleCalId =
      typeof req.body?.googleCalendarId === 'string' ? req.body.googleCalendarId.trim() : '';

    let googleCalendarId = null;
    let googleEventId = null;
    let storedTitle = visibility === 'private' ? 'Busy' : title;
    let storedLocation = visibility === 'private' ? '' : location;
    let storedNotes = visibility === 'private' ? '' : notes;
    let attendeesJson = visibility === 'private' ? '[]' : JSON.stringify(parsedAttendees);
    let finalStart = startTime;
    let finalEnd = endTime;
    let finalAllDay = allDay;
    let canEdit = visibility === 'private' ? 0 : 1;

    if (rawGoogleCalId && rawGoogleCalId !== 'local') {
      if (!googleCalendarService || !googleCalendarService.getStatus().connected) {
        return res.status(400).json({ error: 'Google Calendar is not connected' });
      }
      try {
        const gRes = await googleCalendarService.createGoogleEvent(rawGoogleCalId, {
          title,
          startTime,
          endTime,
          allDay,
          location,
          notes,
          attendees: parsedAttendees,
          visibility,
          recurrence
        });

        if (gRes.syncedRecurring) {
          return res.status(201).json({
            recurring: true,
            occurrenceCount: gRes.occurrenceCount,
            invitesSent: parsedAttendees.length > 0
          });
        }

        googleCalendarId = gRes.googleCalendarId;
        googleEventId = gRes.googleEventId;
        storedTitle = gRes.title;
        storedLocation = gRes.location;
        storedNotes = gRes.notes;
        attendeesJson = gRes.attendeesJson;
        finalStart = gRes.startTime;
        finalEnd = gRes.endTime;
        finalAllDay = gRes.allDay;
        canEdit = gRes.canEdit ? 1 : 0;
      } catch (err) {
        const status = err instanceof GoogleCalendarError && err.statusCode >= 400 ? err.statusCode : 502;
        return res.status(status).json({ error: err.message || 'Could not create Google Calendar event' });
      }
    }

    // Local Hub repeating event: insert each matching occurrence between startDate and until
    if (recurrence && (!rawGoogleCalId || rawGoogleCalId === 'local')) {
      const nowIso = new Date().toISOString();
      const baseStartMs = new Date(startTime).getTime();
      const baseEndMs = endTime ? new Date(endTime).getTime() : NaN;
      const durationMs =
        !allDay && Number.isFinite(baseStartMs) && Number.isFinite(baseEndMs) && baseEndMs > baseStartMs
          ? baseEndMs - baseStartMs
          : 60 * 60 * 1000;
      const origDateOnly = startTime.slice(0, 10);
      const origUtc = Date.UTC(
        Number(origDateOnly.slice(0, 4)),
        Number(origDateOnly.slice(5, 7)) - 1,
        Number(origDateOnly.slice(8, 10))
      );

      withTransaction(db, () => {
        for (const dayStr of recurrence.matchingDates) {
          let occStart = dayStr;
          let occEnd = dayStr;
          if (!allDay && Number.isFinite(baseStartMs)) {
            const targetUtc = Date.UTC(
              Number(dayStr.slice(0, 4)),
              Number(dayStr.slice(5, 7)) - 1,
              Number(dayStr.slice(8, 10))
            );
            const startDateObj = new Date(baseStartMs + (targetUtc - origUtc));
            occStart = startDateObj.toISOString();
            occEnd = new Date(startDateObj.getTime() + durationMs).toISOString();
          }
          stmtInsertEvent.run(
            storedTitle,
            memberId,
            occStart,
            occEnd,
            finalAllDay ? 1 : 0,
            storedLocation,
            storedNotes,
            null,
            null,
            nowIso,
            null,
            null,
            attendeesJson,
            canEdit,
            visibility
          );
        }
      });

      return res.status(201).json({
        recurring: true,
        occurrenceCount: recurrence.matchingDates.length,
        invitesSent: false
      });
    }

    const info = stmtInsertEvent.run(
      storedTitle,
      memberId,
      finalStart,
      finalEnd,
      finalAllDay ? 1 : 0,
      storedLocation,
      storedNotes,
      null,
      googleEventId ? `gcal:${googleCalendarId}:${googleEventId}` : null,
      new Date().toISOString(),
      googleCalendarId,
      googleEventId,
      attendeesJson,
      canEdit,
      visibility
    );

    const created = stmtGetEvent.get(Number(info.lastInsertRowid));
    return res.status(201).json({
      event: mapEvent(created),
      invitesSent: Boolean(googleEventId && parsedAttendees.length > 0)
    });
  });

  // PATCH /api/family/events/:id
  router.patch('/events/:id', async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid event id' });

    const existing = stmtGetEvent.get(id);
    if (!existing) return res.status(404).json({ error: 'Event not found' });
    if (existing.feed_id !== null) {
      return res.status(400).json({ error: 'Synced iCal calendar events are read-only' });
    }
    if (existing.can_edit === 0) {
      return res.status(403).json({ error: 'This Google Calendar is read-only' });
    }

    let title = existing.title;
    if (req.body?.title !== undefined) {
      title = cleanString(req.body.title, 140);
      if (!title) return res.status(400).json({ error: 'Event title cannot be empty' });
    }

    let memberId = existing.member_id;
    const hasMember = req.body?.memberId !== undefined || req.body?.member_id !== undefined;
    if (hasMember) {
      const rawMember = req.body?.memberId ?? req.body?.member_id;
      if (rawMember === null || rawMember === '') {
        memberId = null;
      } else {
        memberId = parsePositiveInt(rawMember);
        if (!memberId || !stmtGetMember.get(memberId)) {
          return res.status(400).json({ error: 'Invalid family member' });
        }
      }
    }

    let startTime = existing.start_time;
    const rawStart = req.body?.startTime ?? req.body?.start_time;
    if (rawStart !== undefined) {
      const cleaned = cleanString(rawStart, 40);
      if (!ISO_DATETIME_RE.test(cleaned)) {
        return res.status(400).json({ error: 'Invalid startTime format' });
      }
      startTime = cleaned;
    }

    let endTime = existing.end_time;
    const hasEnd = req.body?.endTime !== undefined || req.body?.end_time !== undefined;
    if (hasEnd) {
      const rawEnd = req.body?.endTime ?? req.body?.end_time;
      if (rawEnd === null || rawEnd === '') {
        endTime = null;
      } else {
        const cleanedEnd = cleanString(rawEnd, 40);
        if (!ISO_DATETIME_RE.test(cleanedEnd)) {
          return res.status(400).json({ error: 'Invalid endTime format' });
        }
        endTime = cleanedEnd;
      }
    }

    let allDay = Boolean(existing.all_day);
    if (req.body?.allDay !== undefined || req.body?.all_day !== undefined) {
      allDay = Boolean(req.body?.allDay ?? req.body?.all_day);
    }

    const location =
      req.body?.location !== undefined ? cleanString(req.body.location, 140) : existing.location;
    const notes =
      req.body?.notes !== undefined ? cleanString(req.body.notes, 500) : existing.notes;

    let attendeesJson = existing.attendees_json || '[]';
    let parsedAttendees;
    if (req.body?.attendees !== undefined) {
      try {
        parsedAttendees = parseAttendees(req.body.attendees);
        attendeesJson = JSON.stringify(parsedAttendees);
      } catch (err) {
        return res.status(400).json({ error: err.message || 'Invalid guest email address' });
      }
    }

    const visibility =
      req.body?.visibility === 'private'
        ? 'private'
        : req.body?.visibility === 'default'
          ? 'default'
          : existing.visibility || 'default';

    if (existing.google_calendar_id && existing.google_event_id && googleCalendarService) {
      try {
        const gRes = await googleCalendarService.updateGoogleEvent(
          existing.google_calendar_id,
          existing.google_event_id,
          {
            title,
            startTime,
            endTime,
            allDay,
            location,
            notes,
            attendees: parsedAttendees,
            visibility
          }
        );
        startTime = gRes.startTime;
        endTime = gRes.endTime;
        allDay = gRes.allDay;
        if (parsedAttendees !== undefined) {
          attendeesJson = gRes.attendeesJson;
        }
      } catch (err) {
        const status = err instanceof GoogleCalendarError && err.statusCode >= 400 ? err.statusCode : 502;
        return res.status(status).json({ error: err.message || 'Could not update Google Calendar event' });
      }
    }

    stmtUpdateEvent.run(
      visibility === 'private' ? 'Busy' : title,
      memberId,
      startTime,
      endTime,
      allDay ? 1 : 0,
      visibility === 'private' ? '' : location,
      visibility === 'private' ? '' : notes,
      visibility === 'private' ? '[]' : attendeesJson,
      visibility,
      id
    );
    return res.json({ event: mapEvent(stmtGetEvent.get(id)) });
  });

  // DELETE /api/family/events/:id
  router.delete('/events/:id', async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid event id' });

    const existing = stmtGetEvent.get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Event not found' });
    }
    if (existing.feed_id !== null) {
      return res.status(400).json({ error: 'Synced iCal calendar events cannot be deleted here' });
    }
    if (existing.can_edit === 0) {
      return res.status(403).json({ error: 'This Google Calendar is read-only' });
    }

    if (existing.google_calendar_id && existing.google_event_id && googleCalendarService) {
      const attendees = parseAttendeesJson(existing.attendees_json);
      try {
        await googleCalendarService.deleteGoogleEvent(
          existing.google_calendar_id,
          existing.google_event_id,
          { hasAttendees: attendees.length > 0 }
        );
      } catch (err) {
        const status = err instanceof GoogleCalendarError && err.statusCode >= 400 ? err.statusCode : 502;
        return res.status(status).json({ error: err.message || 'Could not delete Google Calendar event' });
      }
    }

    stmtDeleteEvent.run(id);
    return res.json({ ok: true });
  });

  // POST /api/family/feeds
  router.post('/feeds', parentOnly, async (req, res) => {
    const name = cleanString(req.body?.name, 80);
    if (!name) return res.status(400).json({ error: 'Feed name is required' });

    let validatedUrl;
    try {
      validatedUrl = validateFeedUrl(req.body?.url).toString();
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const rawMemberId = req.body?.memberId ?? req.body?.member_id;
    let memberId = null;
    let memberColor = '#10B981';
    if (rawMemberId !== undefined && rawMemberId !== null && rawMemberId !== '') {
      memberId = parsePositiveInt(rawMemberId);
      const memberRow = memberId ? stmtGetMember.get(memberId) : null;
      if (!memberRow) {
        return res.status(400).json({ error: 'Invalid family member' });
      }
      memberColor = memberRow.color;
    }

    let color = memberColor;
    if (req.body?.color !== undefined && req.body.color !== '') {
      if (typeof req.body.color !== 'string' || !HEX_COLOR_RE.test(req.body.color.trim())) {
        return res.status(400).json({ error: 'Color must be a hex value like #10B981' });
      }
      color = req.body.color.trim().toUpperCase();
    }

    const info = stmtInsertFeed.run(
      name,
      validatedUrl,
      memberId,
      color,
      new Date().toISOString()
    );
    const feedId = Number(info.lastInsertRowid);
    const feedRow = stmtGetFeed.get(feedId);
    const syncResult = await syncSingleFeed(feedRow);
    const updatedFeed = stmtGetFeed.get(feedId);

    return res.status(201).json({
      feed: mapFeed(updatedFeed),
      syncedCount: syncResult.count,
      syncError: syncResult.error
    });
  });

  // DELETE /api/family/feeds/:id
  router.delete('/feeds/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid feed id' });

    const info = stmtDeleteFeed.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'Calendar feed not found' });
    }
    return res.json({ ok: true });
  });

  // POST /api/family/feeds/sync
  router.post('/feeds/sync', parentOnly, async (req, res) => {
    const rawFeedId = req.body?.feedId ?? req.body?.feed_id;
    let feedsToSync;
    if (rawFeedId !== undefined && rawFeedId !== null && rawFeedId !== '') {
      const feedId = parsePositiveInt(rawFeedId);
      if (!feedId) return res.status(400).json({ error: 'Invalid feedId' });
      const row = stmtGetFeed.get(feedId);
      if (!row) return res.status(404).json({ error: 'Calendar feed not found' });
      feedsToSync = [row];
    } else {
      feedsToSync = stmtListFeeds.all();
    }

    const results = [];
    for (const feed of feedsToSync) {
      results.push(await syncSingleFeed(feed));
    }

    return res.json({
      results,
      feeds: stmtListFeeds.all().map(mapFeed),
      events: stmtListEvents.all().map(mapEvent)
    });
  });

  // POST /api/family/chores
  router.post('/chores', parentOnly, (req, res) => {
    const memberId = parsePositiveInt(req.body?.memberId ?? req.body?.member_id);
    if (!memberId || !stmtGetMember.get(memberId)) {
      return res.status(400).json({ error: 'Valid memberId is required' });
    }

    const title = cleanString(req.body?.title, 80);
    if (!title) return res.status(400).json({ error: 'Chore title is required' });

    const routine = cleanString(req.body?.routine || 'morning', 20).toLowerCase();
    if (!VALID_ROUTINES.has(routine)) {
      return res.status(400).json({ error: 'Routine must be morning, after-school, or bedtime' });
    }

    const stars = req.body?.stars === undefined ? 1 : parsePositiveInt(req.body.stars);
    if (!stars || stars > 50) {
      return res.status(400).json({ error: 'Stars must be an integer between 1 and 50' });
    }

    const info = stmtInsertChore.run(memberId, title, routine, stars, 100);
    const created = stmtGetChore.get(Number(info.lastInsertRowid));
    return res.status(201).json({
      chore: {
        id: Number(created.id),
        memberId: Number(created.member_id),
        title: created.title,
        routine: created.routine,
        stars: Number(created.stars),
        sortOrder: Number(created.sort_order),
        completedToday: false
      }
    });
  });

  // DELETE /api/family/chores/:id
  router.delete('/chores/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid chore id' });

    const info = stmtDeleteChore.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'Chore not found' });
    }
    return res.json({ ok: true });
  });

  // POST /api/family/chores/:id/toggle
  router.post('/chores/:id/toggle', (req, res) => {
    const choreId = parsePositiveInt(req.params.id);
    if (!choreId) return res.status(400).json({ error: 'Invalid chore id' });

    let dateStr = getLocalDateString();
    if (req.body?.date !== undefined && req.body.date !== '') {
      const cleanedDate = cleanString(req.body.date, 10);
      if (!DATE_ONLY_RE.test(cleanedDate)) {
        return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });
      }
      dateStr = cleanedDate;
    }

    const outcome = withTransaction(db, () => {
      const chore = stmtGetChore.get(choreId);
      if (!chore) return null;

      const memberId = Number(chore.member_id);
      const stars = Number(chore.stars);
      const existing = stmtGetCompletion.get(choreId, dateStr);

      let completed;
      if (existing) {
        stmtDeleteCompletion.run(Number(existing.id));
        stmtSubMemberStarsClamped.run(Number(existing.stars_awarded), memberId);
        completed = false;
      } else {
        stmtInsertCompletion.run(choreId, memberId, dateStr, stars, new Date().toISOString());
        stmtAddMemberStars.run(stars, memberId);
        completed = true;
      }

      const member = stmtGetMember.get(memberId);
      return {
        completed,
        date: dateStr,
        choreId,
        memberId,
        memberStars: member ? Number(member.stars) : 0
      };
    });

    if (!outcome) {
      return res.status(404).json({ error: 'Chore not found' });
    }
    return res.json(outcome);
  });

  // POST /api/family/rewards
  router.post('/rewards', parentOnly, (req, res) => {
    const title = cleanString(req.body?.title, 80);
    if (!title) return res.status(400).json({ error: 'Reward title is required' });

    const cost = parsePositiveInt(req.body?.cost);
    if (!cost || cost > 1000) {
      return res.status(400).json({ error: 'Reward cost must be an integer between 1 and 1000' });
    }

    let icon = 'star';
    if (req.body?.icon !== undefined && req.body.icon !== '') {
      const cleanedIcon = cleanString(req.body.icon, 30).toLowerCase();
      if (!VALID_ICON_RE.test(cleanedIcon)) {
        return res.status(400).json({ error: 'Invalid icon identifier' });
      }
      icon = cleanedIcon;
    }

    const info = stmtInsertReward.run(title, cost, icon, new Date().toISOString());
    const created = stmtGetReward.get(Number(info.lastInsertRowid));
    return res.status(201).json({ reward: mapReward(created) });
  });

  // DELETE /api/family/rewards/:id
  router.delete('/rewards/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid reward id' });

    const info = stmtDeleteReward.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'Reward not found' });
    }
    return res.json({ ok: true });
  });

  // POST /api/family/rewards/:id/redeem
  router.post('/rewards/:id/redeem', parentOnly, (req, res) => {
    const rewardId = parsePositiveInt(req.params.id);
    if (!rewardId) return res.status(400).json({ error: 'Invalid reward id' });

    const memberId = parsePositiveInt(req.body?.memberId ?? req.body?.member_id);
    if (!memberId) return res.status(400).json({ error: 'Valid memberId is required' });

    const result = withTransaction(db, () => {
      const reward = stmtGetReward.get(rewardId);
      if (!reward) return { status: 404, error: 'Reward not found' };

      const member = stmtGetMember.get(memberId);
      if (!member) return { status: 404, error: 'Member not found' };

      const cost = Number(reward.cost);
      const deducted = stmtDeductMemberStarsStrict.run(cost, memberId, cost);
      if (Number(deducted.changes) !== 1) {
        return { status: 400, error: 'Not enough stars for this reward' };
      }

      const nowIso = new Date().toISOString();
      const info = stmtInsertRedemption.run(rewardId, reward.title, memberId, cost, nowIso);
      const updatedMember = stmtGetMember.get(memberId);

      return {
        status: 200,
        data: {
          redemption: {
            id: Number(info.lastInsertRowid),
            rewardId,
            rewardTitle: reward.title,
            memberId,
            cost,
            redeemedAt: nowIso
          },
          memberId,
          memberStars: Number(updatedMember.stars)
        }
      };
    });

    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json(result.data);
  });

  // POST /api/family/meals
  router.post('/meals', parentOnly, (req, res) => {
    const dayOfWeek = parseNonNegInt(req.body?.dayOfWeek ?? req.body?.day_of_week);
    if (dayOfWeek === null || dayOfWeek > 6) {
      return res.status(400).json({ error: 'dayOfWeek must be an integer between 0 (Mon) and 6 (Sun)' });
    }

    const title = cleanString(req.body?.title, 120);
    const ingredients = cleanString(req.body?.ingredients, 1000);
    const notes = cleanString(req.body?.notes, 300);

    stmtUpsertMeal.run(dayOfWeek, title, ingredients, notes, new Date().toISOString());
    const saved = stmtGetMeal.get(dayOfWeek);
    return res.json({ meal: mapMeal(saved) });
  });

  // POST /api/family/meals/:dayOfWeek/to-grocery
  router.post('/meals/:dayOfWeek/to-grocery', parentOnly, (req, res) => {
    const dayOfWeek = parseNonNegInt(req.params.dayOfWeek);
    if (dayOfWeek === null || dayOfWeek > 6) {
      return res.status(400).json({ error: 'dayOfWeek must be an integer between 0 and 6' });
    }

    const meal = stmtGetMeal.get(dayOfWeek);
    if (!meal || !meal.ingredients || !meal.ingredients.trim()) {
      return res.status(400).json({ error: 'No ingredients listed for this meal' });
    }

    const parsed = meal.ingredients
      .split(/[\n,]+/)
      .map((s) => s.trim().slice(0, 120))
      .filter((s) => s.length > 0)
      .slice(0, 40);

    if (parsed.length === 0) {
      return res.status(400).json({ error: 'No ingredients listed for this meal' });
    }

    const added = withTransaction(db, () => {
      const existing = new Set(
        stmtListUncheckedGroceries.all().map((r) => r.text.trim().toLowerCase())
      );
      const inserted = [];
      const nowIso = new Date().toISOString();

      for (const ingredient of parsed) {
        const key = ingredient.toLowerCase();
        if (existing.has(key)) continue;
        existing.add(key);
        const info = stmtInsertListItem.run('grocery', ingredient, 'Meals', nowIso);
        const row = stmtGetListItem.get(Number(info.lastInsertRowid));
        if (row) inserted.push(mapListItem(row));
      }
      return inserted;
    });

    return res.json({
      added,
      addedCount: added.length,
      lists: stmtListItems.all().map(mapListItem)
    });
  });

  // POST /api/family/lists
  router.post('/lists', parentOnly, (req, res) => {
    const rawType = cleanString(
      req.body?.listType ?? req.body?.list_type ?? req.body?.type ?? 'grocery',
      20
    ).toLowerCase();
    if (!VALID_LIST_TYPES.has(rawType)) {
      return res.status(400).json({ error: 'listType must be grocery or todo' });
    }

    const text = cleanString(req.body?.text, 160);
    if (!text) return res.status(400).json({ error: 'Item text is required' });

    const category = cleanString(req.body?.category, 40);
    const info = stmtInsertListItem.run(rawType, text, category, new Date().toISOString());
    const created = stmtGetListItem.get(Number(info.lastInsertRowid));
    return res.status(201).json({ item: mapListItem(created) });
  });

  // POST /api/family/lists/:id/toggle
  router.post('/lists/:id/toggle', (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid list item id' });

    const info = stmtToggleListItem.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'List item not found' });
    }
    return res.json({ item: mapListItem(stmtGetListItem.get(id)) });
  });

  // DELETE /api/family/lists/:id
  router.delete('/lists/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid list item id' });

    const info = stmtDeleteListItem.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'List item not found' });
    }
    return res.json({ ok: true });
  });

  // POST /api/family/lists/clear-completed
  router.post('/lists/clear-completed', parentOnly, (req, res) => {
    const rawType = req.body?.listType ?? req.body?.list_type ?? req.body?.type;
    let info;
    if (rawType !== undefined && rawType !== null && rawType !== '') {
      const cleaned = cleanString(rawType, 20).toLowerCase();
      if (!VALID_LIST_TYPES.has(cleaned)) {
        return res.status(400).json({ error: 'listType must be grocery or todo' });
      }
      info = stmtClearCompletedByType.run(cleaned);
    } else {
      info = stmtClearCompletedAll.run();
    }
    return res.json({ deletedCount: Number(info.changes) });
  });

  // POST /api/family/notes
  router.post('/notes', parentOnly, (req, res) => {
    const text = cleanString(req.body?.text, 240);
    if (!text) return res.status(400).json({ error: 'Note text is required' });

    const pinned = req.body?.pinned === undefined ? true : Boolean(req.body.pinned);

    const rawCountdown = req.body?.countdownDate ?? req.body?.countdown_date;
    let countdownDate = null;
    if (rawCountdown !== undefined && rawCountdown !== null && rawCountdown !== '') {
      const cleaned = cleanString(rawCountdown, 10);
      if (!DATE_ONLY_RE.test(cleaned)) {
        return res.status(400).json({ error: 'countdownDate must be YYYY-MM-DD' });
      }
      countdownDate = cleaned;
    }

    let color = '#FEF3C7';
    if (req.body?.color !== undefined && req.body.color !== '') {
      if (typeof req.body.color !== 'string' || !HEX_COLOR_RE.test(req.body.color.trim())) {
        return res.status(400).json({ error: 'Color must be a hex value like #FEF3C7' });
      }
      color = req.body.color.trim().toUpperCase();
    }

    const nowIso = new Date().toISOString();
    const info = stmtInsertNote.run(text, pinned ? 1 : 0, countdownDate, color, nowIso);
    const created = {
      id: Number(info.lastInsertRowid),
      text,
      pinned,
      countdownDate,
      color,
      createdAt: nowIso
    };
    return res.status(201).json({ note: created });
  });

  // DELETE /api/family/notes/:id
  router.delete('/notes/:id', parentOnly, (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid note id' });

    const info = stmtDeleteNote.run(id);
    if (Number(info.changes) === 0) {
      return res.status(404).json({ error: 'Note not found' });
    }
    return res.json({ ok: true });
  });

  // PATCH /api/family/settings
  router.patch('/settings', parentOnly, (req, res) => {
    const body = req.body || {};
    const updates = [];

    if (body.hubName !== undefined) {
      const v = cleanString(body.hubName, 60);
      if (!v) return res.status(400).json({ error: 'hubName cannot be empty' });
      updates.push(['hubName', v]);
    }
    if (body.defaultSonosRoom !== undefined) {
      const v = cleanString(body.defaultSonosRoom, 80);
      if (!v) return res.status(400).json({ error: 'defaultSonosRoom cannot be empty' });
      updates.push(['defaultSonosRoom', v]);
    }
    if (body.weatherLat !== undefined) {
      const lat = Number(body.weatherLat);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        return res.status(400).json({ error: 'weatherLat must be between -90 and 90' });
      }
      updates.push(['weatherLat', String(lat)]);
    }
    if (body.weatherLon !== undefined) {
      const lon = Number(body.weatherLon);
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        return res.status(400).json({ error: 'weatherLon must be between -180 and 180' });
      }
      updates.push(['weatherLon', String(lon)]);
    }
    if (body.weatherLabel !== undefined) {
      const v = cleanString(body.weatherLabel, 60);
      if (!v) return res.status(400).json({ error: 'weatherLabel cannot be empty' });
      updates.push(['weatherLabel', v]);
    }
    if (body.screensaverMinutes !== undefined) {
      const mins = parseNonNegInt(body.screensaverMinutes);
      if (mins === null || mins > 120) {
        return res.status(400).json({ error: 'screensaverMinutes must be an integer between 0 and 120' });
      }
      updates.push(['screensaverMinutes', String(mins)]);
    }
    if (body.screensaverStyle !== undefined) {
      if (body.screensaverStyle !== 'ambient' && body.screensaverStyle !== 'photos') {
        return res.status(400).json({ error: 'screensaverStyle must be ambient or photos' });
      }
      updates.push(['screensaverStyle', body.screensaverStyle]);
    }
    if (body.ambientTheme !== undefined) {
      if (!['stone', 'slate', 'sage'].includes(body.ambientTheme)) {
        return res.status(400).json({ error: 'ambientTheme must be stone, slate, or sage' });
      }
      updates.push(['ambientTheme', body.ambientTheme]);
    }
    if (body.timeFormat !== undefined) {
      if (body.timeFormat !== '12h' && body.timeFormat !== '24h') {
        return res.status(400).json({ error: 'timeFormat must be 12h or 24h' });
      }
      updates.push(['timeFormat', body.timeFormat]);
    }
    if (body.tempUnit !== undefined) {
      if (body.tempUnit !== 'C' && body.tempUnit !== 'F') {
        return res.status(400).json({ error: 'tempUnit must be C or F' });
      }
      updates.push(['tempUnit', body.tempUnit]);
    }
    if (body.visibleTabs !== undefined) {
      if (!Array.isArray(body.visibleTabs)) {
        return res.status(400).json({ error: 'visibleTabs must be an array of section ids' });
      }
      const allowed = new Set(ALL_HUB_SECTIONS);
      const picked = body.visibleTabs
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim().toLowerCase())
        .filter((item) => allowed.has(item));
      const canonical = ALL_HUB_SECTIONS.filter((s) => picked.includes(s));
      if (canonical.length === 0) {
        return res.status(400).json({ error: 'At least one section must remain enabled' });
      }
      updates.push(['visibleTabs', canonical.join(',')]);
    }
    if (body.nightModeEnabled !== undefined) {
      if (typeof body.nightModeEnabled !== 'boolean') {
        return res.status(400).json({ error: 'nightModeEnabled must be a boolean' });
      }
      updates.push(['nightModeEnabled', body.nightModeEnabled ? 'true' : 'false']);
    }
    if (body.nightModeStart !== undefined) {
      const v = cleanString(body.nightModeStart, 5);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
        return res.status(400).json({ error: 'nightModeStart must be HH:MM (24-hour)' });
      }
      updates.push(['nightModeStart', v]);
    }
    if (body.nightModeEnd !== undefined) {
      const v = cleanString(body.nightModeEnd, 5);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
        return res.status(400).json({ error: 'nightModeEnd must be HH:MM (24-hour)' });
      }
      updates.push(['nightModeEnd', v]);
    }
    if (body.nightModeStyle !== undefined) {
      if (body.nightModeStyle !== 'dim-clock' && body.nightModeStyle !== 'pitch-black') {
        return res.status(400).json({ error: 'nightModeStyle must be dim-clock or pitch-black' });
      }
      updates.push(['nightModeStyle', body.nightModeStyle]);
    }
    if (body.onboardingCompleted !== undefined) {
      if (typeof body.onboardingCompleted !== 'boolean') {
        return res.status(400).json({ error: 'onboardingCompleted must be a boolean' });
      }
      updates.push(['onboardingCompleted', body.onboardingCompleted ? 'true' : 'false']);
    }

    if (updates.length > 0) {
      withTransaction(db, () => {
        for (const [key, value] of updates) {
          stmtUpsertSetting.run(key, value);
        }
      });
    }

    const settings = getSettingsMap(db);
    if (typeof onSettingsUpdated === 'function') {
      onSettingsUpdated(settings);
    }
    return res.json({ settings });
  });

  return router;
}
