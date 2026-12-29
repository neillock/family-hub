/**
 * Shared utilities for Family Hub (dates, CSP-safe color tokens, safe URLs).
 */

export const COLOR_PALETTE = [
  { key: 'blue', label: 'Slate Blue', hex: '#3B82F6' },
  { key: 'pink', label: 'Warm Rose', hex: '#EC4899' },
  { key: 'purple', label: 'Lavender', hex: '#8B5CF6' },
  { key: 'amber', label: 'Sunny Amber', hex: '#F59E0B' },
  { key: 'emerald', label: 'Sage Green', hex: '#10B981' },
  { key: 'coral', label: 'Coral Red', hex: '#EF4444' },
  { key: 'teal', label: 'Ocean Teal', hex: '#14B8A6' },
  { key: 'indigo', label: 'Indigo', hex: '#6366F1' },
  { key: 'terracotta', label: 'Terracotta', hex: '#D4653E' },
  { key: 'slate', label: 'Slate', hex: '#64748B' },
];

const HEX_TO_KEY = new Map(COLOR_PALETTE.map((c) => [c.hex.toUpperCase(), c.key]));

export function colorKeyFromHex(hex) {
  if (!hex || typeof hex !== 'string') return 'terracotta';
  const upper = hex.trim().toUpperCase();
  if (HEX_TO_KEY.has(upper)) return HEX_TO_KEY.get(upper);
  // Nearest match fallback for arbitrary hex colors
  const match = /^#([0-9A-F]{6})$/.exec(upper);
  if (!match) return 'terracotta';
  const r = parseInt(match[1].slice(0, 2), 16);
  const g = parseInt(match[1].slice(2, 4), 16);
  const b = parseInt(match[1].slice(4, 6), 16);
  let best = 'terracotta';
  let bestDist = Infinity;
  for (const c of COLOR_PALETTE) {
    const cr = parseInt(c.hex.slice(1, 3), 16);
    const cg = parseInt(c.hex.slice(3, 5), 16);
    const cb = parseInt(c.hex.slice(5, 7), 16);
    const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = c.key;
    }
  }
  return best;
}

export function isSafeLocalArtUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return url.startsWith('/api/sonos/art') || url.startsWith('/api/spotify/art');
}

export function isSafeSpotifyArtUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return url.startsWith('/api/spotify/art');
}

export function isSafePhotoUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return url.startsWith('/api/photos/google/') || url.startsWith('/api/photos/local/');
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseEventDate(value) {
  if (!value) return null;
  // Date-only string YYYY-MM-DD should parse as local midnight
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0);
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function getStartOfWeek(date) {
  // Monday-first week (matches meals 0=Mon..6=Sun)
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

export function getWeekDays(startOfWeek) {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(startOfWeek);
    d.setDate(startOfWeek.getDate() + i);
    return d;
  });
}

export function getTodayDayOfWeekIndex() {
  // 0 = Mon .. 6 = Sun
  const day = new Date().getDay();
  return day === 0 ? 6 : day - 1;
}

export const DAY_NAMES_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DAY_NAMES_FULL = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

export function formatClock(date, timeFormat = '12h') {
  const use24 = timeFormat === '24h';
  return date.toLocaleTimeString([], {
    hour: use24 ? '2-digit' : 'numeric',
    minute: '2-digit',
    hour12: !use24,
  });
}

export function formatFullDate(date) {
  return date.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
}

export function formatShortDate(date) {
  return date.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

export function formatEventTime(event, timeFormat = '12h') {
  if (event.allDay) return 'All day';
  const start = parseEventDate(event.startTime);
  if (!start) return '';
  const end = parseEventDate(event.endTime);
  const startStr = formatClock(start, timeFormat);
  if (end && end.getTime() > start.getTime()) {
    return `${startStr} – ${formatClock(end, timeFormat)}`;
  }
  return startStr;
}

const MAX_MULTIDAY_SPAN = 366;

export function getEventDateKeys(event) {
  const rawStart = event?.startTime ?? event?.start_time;
  const start = parseEventDate(rawStart);
  if (!start) return [];

  const startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const rawEnd = event?.endTime ?? event?.end_time;
  const end = parseEventDate(rawEnd);

  let endDay = startDay;
  if (end) {
    const isAllDay = Boolean(
      event?.allDay || event?.all_day || /^\d{4}-\d{2}-\d{2}$/.test(String(rawEnd || ''))
    );
    if (isAllDay) {
      const candidate = new Date(end.getFullYear(), end.getMonth(), end.getDate());
      if (candidate >= startDay) endDay = candidate;
    } else if (end.getTime() > start.getTime()) {
      // Subtract 1 ms so timed events ending exactly at 00:00 don't bleed into the next day
      const adjusted = new Date(end.getTime() - 1);
      const candidate = new Date(adjusted.getFullYear(), adjusted.getMonth(), adjusted.getDate());
      if (candidate >= startDay) endDay = candidate;
    }
  }

  const keys = [];
  const cursor = new Date(startDay);
  while (cursor <= endDay && keys.length < MAX_MULTIDAY_SPAN) {
    keys.push(toDateKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return keys;
}

export function formatEventTimeForDay(event, timeFormat = '12h', span = null) {
  if (!span || !span.isMultiDay) {
    return formatEventTime(event, timeFormat);
  }
  const dayLabel = `Day ${span.dayIndex}/${span.totalDays}`;
  if (event.allDay) {
    return `All day · ${dayLabel}`;
  }
  const start = parseEventDate(event.startTime);
  const end = parseEventDate(event.endTime);
  if (span.isStart && start) {
    return `${formatClock(start, timeFormat)} → · ${dayLabel}`;
  }
  if (span.isEnd && end) {
    return `Until ${formatClock(end, timeFormat)} · ${dayLabel}`;
  }
  return `All day · ${dayLabel}`;
}

export function toLocalDateTimeInput(isoString, fallbackDateKey) {
  const d = parseEventDate(isoString);
  if (!d) {
    return `${fallbackDateKey || toDateKey(new Date())}T09:00`;
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

export function formatCountdown(dateStr) {
  if (!dateStr) return null;
  const target = parseEventDate(dateStr);
  if (!target) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const targetDay = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  const diffDays = Math.round((targetDay - today) / (1000 * 60 * 60 * 24));
  if (diffDays === 0) return 'Today!';
  if (diffDays === 1) return 'Tomorrow!';
  if (diffDays > 1) return `${diffDays} days to go`;
  if (diffDays === -1) return 'Yesterday';
  return `${Math.abs(diffDays)} days ago`;
}

export function findSpotlightRoom(sonosState, defaultRoomName) {
  const rooms = sonosState?.rooms || [];
  if (rooms.length === 0) return null;
  const target = (defaultRoomName || sonosState?.defaultRoom || 'Dining Room').trim().toLowerCase();
  return (
    rooms.find((r) => r.name.toLowerCase() === target) ||
    rooms.find((r) => r.name.toLowerCase().includes(target)) ||
    rooms.find((r) => r.transportState === 'PLAYING') ||
    rooms[0]
  );
}
