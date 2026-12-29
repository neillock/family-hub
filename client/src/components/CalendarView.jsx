import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
  Lock,
  MapPin,
  Pin,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import {
  COLOR_PALETTE,
  colorKeyFromHex,
  DAY_NAMES_SHORT,
  formatCountdown,
  formatEventTimeForDay,
  formatFullDate,
  getEventDateKeys,
  getStartOfWeek,
  getWeekDays,
  parseEventDate,
  toDateKey,
  toLocalDateTimeInput,
} from '../utils';
import { DatePickerField, TimePickerField } from './DateTimePickers';
import { FamilyInvitePicker, buildFamilyInviteOptions } from './FamilyInvitePicker';
import { ConfirmModal, Modal } from './Modal';
import {
  RepeatEventPicker,
  addDaysToDateKey,
  weekdayCodeFromDateKey,
} from './RepeatEventPicker';

function splitLocalDateTime(isoOrLocal, fallbackDateKey, fallbackTime = '09:00') {
  const local = toLocalDateTimeInput(isoOrLocal, fallbackDateKey);
  const parts = String(local || '').split('T');
  return {
    date: parts[0] || fallbackDateKey,
    time: (parts[1] || fallbackTime).slice(0, 5),
  };
}

function addOneHourTime(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return '10:00';
  const nextH = Math.min(23, Number(m[1]) + 1);
  return `${String(nextH).padStart(2, '0')}:${m[2]}`;
}

const MAX_MONTH_SPAN_LANES = 3;

function layoutWeekSpans(weekDays, multiDayEntries) {
  if (!weekDays || weekDays.length === 0 || !multiDayEntries || multiDayEntries.length === 0) {
    return { visibleSpans: [], laneCount: 0, hiddenByCol: [0, 0, 0, 0, 0, 0, 0] };
  }
  const weekStartKey = weekDays[0].key;
  const weekEndKey = weekDays[weekDays.length - 1].key;

  const overlapping = [];
  for (const entry of multiDayEntries) {
    if (entry.startKey > weekEndKey || entry.endKey < weekStartKey) continue;
    let startCol = 0;
    if (entry.startKey > weekStartKey) {
      startCol = weekDays.findIndex((d) => d.key === entry.startKey);
      if (startCol < 0) startCol = 0;
    }
    let endCol = weekDays.length - 1;
    if (entry.endKey < weekEndKey) {
      endCol = weekDays.findIndex((d) => d.key === entry.endKey);
      if (endCol < 0) endCol = weekDays.length - 1;
    }
    overlapping.push({
      ev: entry.ev,
      startKey: entry.startKey,
      endKey: entry.endKey,
      totalDays: entry.totalDays,
      startCol,
      endCol,
      colSpan: Math.max(1, endCol - startCol + 1),
      continuesLeft: entry.startKey < weekStartKey,
      continuesRight: entry.endKey > weekEndKey,
    });
  }

  // Sort earlier start first (keeps multi-week bars in consistent lanes across weeks), then longer span, then id
  overlapping.sort((a, b) => {
    if (a.startKey !== b.startKey) return a.startKey < b.startKey ? -1 : 1;
    if (b.totalDays !== a.totalDays) return b.totalDays - a.totalDays;
    return Number(a.ev.id || 0) - Number(b.ev.id || 0);
  });

  const laneOccupied = []; // Array of 7-element boolean arrays
  const visibleSpans = [];
  const hiddenByCol = [0, 0, 0, 0, 0, 0, 0];

  for (const seg of overlapping) {
    let chosenLane = -1;
    for (let l = 0; l < laneOccupied.length; l += 1) {
      let free = true;
      for (let c = seg.startCol; c <= seg.endCol; c += 1) {
        if (laneOccupied[l][c]) {
          free = false;
          break;
        }
      }
      if (free) {
        chosenLane = l;
        break;
      }
    }
    if (chosenLane === -1) {
      chosenLane = laneOccupied.length;
      laneOccupied.push([false, false, false, false, false, false, false]);
    }
    for (let c = seg.startCol; c <= seg.endCol; c += 1) {
      laneOccupied[chosenLane][c] = true;
    }

    if (chosenLane < MAX_MONTH_SPAN_LANES) {
      visibleSpans.push({ ...seg, lane: chosenLane });
    } else {
      for (let c = seg.startCol; c <= seg.endCol; c += 1) {
        hiddenByCol[c] += 1;
      }
    }
  }

  return {
    visibleSpans,
    laneCount: Math.min(laneOccupied.length, MAX_MONTH_SPAN_LANES),
    hiddenByCol,
  };
}

function buildMonthGrid(year, month) {
  const firstOfMonth = new Date(year, month, 1);
  const startOffset = (firstOfMonth.getDay() + 6) % 7; // Mon=0..Sun=6
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
  const gridStart = new Date(year, month, 1 - startOffset);
  const days = [];
  for (let i = 0; i < totalCells; i += 1) {
    const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    days.push({
      date: d,
      key: toDateKey(d),
      inMonth: d.getMonth() === month,
    });
  }
  const weeks = [];
  for (let i = 0; i < days.length; i += 7) {
    weeks.push(days.slice(i, i + 7));
  }
  return {
    id: `${year}-${String(month + 1).padStart(2, '0')}`,
    label: firstOfMonth.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
    days,
    weeks,
  };
}

export function CalendarView({
  members,
  events,
  notes,
  settings,
  googleCalendars = [],
  googleConnected = false,
  isParent = true,
  initialViewMode = 'week',
  openEventRequest = null,
  onConsumeOpenEventRequest,
  onRefresh,
  onToast,
  onError,
}) {
  const [viewMode, setViewMode] = useState(initialViewMode); // 'month' | 'week' | 'agenda'
  const [anchorDate, setAnchorDate] = useState(() => new Date());
  const [selectedMemberId, setSelectedMemberId] = useState('all');
  const [monthsLoaded, setMonthsLoaded] = useState(2);
  const monthEndSentinelRef = useRef(null);

  // Event modal state
  const [eventModalOpen, setEventModalOpen] = useState(false);
  const [editingEvent, setEditingEvent] = useState(null);
  const [eventForm, setEventForm] = useState({
    title: '',
    memberId: '',
    allDay: false,
    isPrivate: false,
    startDate: toDateKey(new Date()),
    startTime: '09:00',
    endDate: toDateKey(new Date()),
    endTime: '10:00',
    location: '',
    notes: '',
    googleCalendarId: 'local',
    selectedInviteEmails: [],
    extraEmails: '',
    repeatEnabled: false,
    repeatDays: [weekdayCodeFromDateKey(toDateKey(new Date()))],
    repeatUntil: addDaysToDateKey(toDateKey(new Date()), 28),
  });
  const [savingEvent, setSavingEvent] = useState(false);
  const [confirmDeleteEvent, setConfirmDeleteEvent] = useState(null);

  // Note modal state
  const [noteModalOpen, setNoteModalOpen] = useState(false);
  const [noteForm, setNoteForm] = useState({
    text: '',
    countdownDate: '',
    color: '#D4653E',
  });
  const [savingNote, setSavingNote] = useState(false);
  const [confirmDeleteNote, setConfirmDeleteNote] = useState(null);

  const timeFormat = settings?.timeFormat || '12h';
  const todayKey = toDateKey(new Date());

  const memberMap = useMemo(() => new Map((members || []).map((m) => [m.id, m])), [members]);

  const weekStart = useMemo(() => getStartOfWeek(anchorDate), [anchorDate]);
  const weekDays = useMemo(() => getWeekDays(weekStart), [weekStart]);

  // Reset stacked month count when jumping anchor month explicitly
  const anchorMonthKey = `${anchorDate.getFullYear()}-${anchorDate.getMonth()}`;
  useEffect(() => {
    setMonthsLoaded(2);
  }, [anchorMonthKey, viewMode]);

  // Auto-append next month (up to 6 months ahead) as you drag/scroll down in Month mode
  useEffect(() => {
    if (viewMode !== 'month') return undefined;
    const el = monthEndSentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMonthsLoaded((prev) => (prev < 6 ? prev + 1 : prev));
        }
      },
      { rootMargin: '160px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewMode, monthsLoaded]);

  const stackedMonths = useMemo(() => {
    const startYear = anchorDate.getFullYear();
    const startMonth = anchorDate.getMonth();
    const list = [];
    for (let offset = 0; offset < monthsLoaded; offset += 1) {
      const target = new Date(startYear, startMonth + offset, 1);
      list.push(buildMonthGrid(target.getFullYear(), target.getMonth()));
    }
    return list;
  }, [anchorDate, monthsLoaded]);

  const monthLabel = useMemo(() => {
    return anchorDate.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  }, [anchorDate]);

  const filteredEvents = useMemo(() => {
    const list = events || [];
    if (selectedMemberId === 'all') return list;
    return list.filter((ev) => String(ev.memberId) === String(selectedMemberId));
  }, [events, selectedMemberId]);

  const { eventsByDay, singleDayEventsByDay, multiDayEntries } = useMemo(() => {
    const map = new Map();
    const singleMap = new Map();
    const multiList = [];
    for (const ev of filteredEvents) {
      const keys = getEventDateKeys(ev);
      const totalDays = keys.length;
      if (totalDays === 0) continue;
      if (totalDays > 1) {
        multiList.push({
          ev,
          startKey: keys[0],
          endKey: keys[totalDays - 1],
          totalDays,
        });
      }
      for (let i = 0; i < totalDays; i += 1) {
        const key = keys[i];
        const entry = {
          ev,
          span: {
            dayIndex: i + 1,
            totalDays,
            isStart: i === 0,
            isEnd: i === totalDays - 1,
            isMultiDay: totalDays > 1,
          },
        };
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(entry);
        if (totalDays === 1) {
          if (!singleMap.has(key)) singleMap.set(key, []);
          singleMap.get(key).push(entry);
        }
      }
    }
    const sortEntries = (list) => {
      list.sort((a, b) => {
        if (a.span.isMultiDay && !b.span.isMultiDay) return -1;
        if (!a.span.isMultiDay && b.span.isMultiDay) return 1;
        if (a.ev.allDay && !b.ev.allDay) return -1;
        if (!a.ev.allDay && b.ev.allDay) return 1;
        const da = parseEventDate(a.ev.startTime)?.getTime() || 0;
        const db = parseEventDate(b.ev.startTime)?.getTime() || 0;
        if (da !== db) return da - db;
        return Number(a.ev.id || 0) - Number(b.ev.id || 0);
      });
    };
    for (const list of map.values()) sortEntries(list);
    for (const list of singleMap.values()) sortEntries(list);
    return { eventsByDay: map, singleDayEventsByDay: singleMap, multiDayEntries: multiList };
  }, [filteredEvents]);

  const agendaDayKey = toDateKey(anchorDate);
  const agendaEvents = eventsByDay.get(agendaDayKey) || [];

  const lastHandledOpenEventRef = useRef(0);
  useEffect(() => {
    if (!openEventRequest?.ts || openEventRequest.ts === lastHandledOpenEventRef.current) return;
    lastHandledOpenEventRef.current = openEventRequest.ts;
    const reqEv = openEventRequest.event;
    if (reqEv) {
      const matched =
        (events || []).find((e) => String(e.id) === String(reqEv.id)) || reqEv;
      const startDt = parseEventDate(matched.startTime);
      const keys = getEventDateKeys(matched);
      if (keys.includes(todayKey)) {
        setAnchorDate(new Date());
      } else if (startDt) {
        setAnchorDate(startDt);
      }
      openEditEvent(matched);
    }
    if (onConsumeOpenEventRequest) onConsumeOpenEventRequest();
  }, [openEventRequest, events]);

  function shiftRange(dir) {
    if (viewMode === 'month') {
      const next = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + dir, 1);
      setAnchorDate(next);
      return;
    }
    const d = new Date(anchorDate);
    d.setDate(d.getDate() + (viewMode === 'week' ? dir * 7 : dir));
    setAnchorDate(d);
  }

  const writableGoogleCalendars = useMemo(
    () => (googleCalendars || []).filter((c) => c.canWrite),
    [googleCalendars]
  );

  function pickDefaultGcal(memberId) {
    if (!googleConnected || writableGoogleCalendars.length === 0) return 'local';
    const byMember = writableGoogleCalendars.find(
      (c) => c.memberId !== null && String(c.memberId) === String(memberId)
    );
    if (byMember) return byMember.id;
    const primary = writableGoogleCalendars.find((c) => c.isPrimary);
    return primary ? primary.id : writableGoogleCalendars[0].id;
  }

  function openNewEvent(dateKey = todayKey) {
    const defaultMember =
      (selectedMemberId !== 'all' && selectedMemberId) ||
      members.find((m) => m.role === 'family')?.id ||
      members[0]?.id ||
      '';
    setEditingEvent(null);
    setEventForm({
      title: '',
      memberId: defaultMember,
      allDay: false,
      isPrivate: false,
      startDate: dateKey,
      startTime: '09:00',
      endDate: dateKey,
      endTime: '10:00',
      location: '',
      notes: '',
      googleCalendarId: pickDefaultGcal(defaultMember),
      selectedInviteEmails: [],
      extraEmails: '',
      repeatEnabled: false,
      repeatDays: [weekdayCodeFromDateKey(dateKey)],
      repeatUntil: addDaysToDateKey(dateKey, 28),
    });
    setEventModalOpen(true);
  }

  function openEditEvent(ev) {
    const start = parseEventDate(ev.startTime);
    const startKey = start ? toDateKey(start) : todayKey;
    const endFallback = start
      ? new Date(start.getTime() + 60 * 60000).toISOString()
      : null;
    const startParts = splitLocalDateTime(ev.startTime, startKey, '09:00');
    const endParts = splitLocalDateTime(ev.endTime || endFallback, startKey, '10:00');
    const familyOptEmails = new Set(
      buildFamilyInviteOptions(members, googleCalendars, ev.googleCalendarId || '').map(
        (o) => o.email
      )
    );
    const nonSelfAttendees = Array.isArray(ev.attendees)
      ? ev.attendees
          .filter((a) => a && a.email && !a.self)
          .map((a) => a.email.trim().toLowerCase())
      : [];
    const selectedInviteEmails = nonSelfAttendees.filter((e) => familyOptEmails.has(e));
    const extraEmails = nonSelfAttendees.filter((e) => !familyOptEmails.has(e)).join(', ');

    setEditingEvent(ev);
    setEventForm({
      title: ev.title || '',
      memberId: ev.memberId || members[0]?.id || '',
      allDay: Boolean(ev.allDay),
      isPrivate: ev.visibility === 'private',
      startDate: startKey,
      startTime: startParts.time,
      endDate: endParts.date || startKey,
      endTime: endParts.time,
      location: ev.location || '',
      notes: ev.notes || '',
      googleCalendarId: ev.googleCalendarId || 'local',
      selectedInviteEmails,
      extraEmails,
      repeatEnabled: false,
      repeatDays: [weekdayCodeFromDateKey(startKey)],
      repeatUntil: addDaysToDateKey(startKey, 28),
    });
    setEventModalOpen(true);
  }

  async function handleSaveEvent(e) {
    e.preventDefault();
    const title = eventForm.title.trim();
    if (!title) return;

    const startDateStr = eventForm.startDate || todayKey;
    const endDateStr = eventForm.endDate && eventForm.endDate >= startDateStr ? eventForm.endDate : startDateStr;
    const startTimeStr = eventForm.startTime || '09:00';
    const endTimeStr = eventForm.endTime || addOneHourTime(startTimeStr);

    const mergedAttendees = [...(eventForm.selectedInviteEmails || [])];
    if (eventForm.extraEmails && eventForm.extraEmails.trim()) {
      mergedAttendees.push(eventForm.extraEmails.trim());
    }

    const payload = {
      title,
      memberId: eventForm.memberId ? Number(eventForm.memberId) || eventForm.memberId : null,
      allDay: eventForm.allDay,
      startDate: startDateStr,
      startTime: eventForm.allDay
        ? startDateStr
        : new Date(`${startDateStr}T${startTimeStr}`).toISOString(),
      endTime: eventForm.allDay
        ? endDateStr
        : new Date(`${endDateStr}T${endTimeStr}`).toISOString(),
      location: eventForm.location.trim(),
      notes: eventForm.notes.trim(),
      googleCalendarId: googleConnected ? eventForm.googleCalendarId : 'local',
      attendees: mergedAttendees,
      visibility: eventForm.isPrivate ? 'private' : 'default',
      recurrence:
        !editingEvent && eventForm.repeatEnabled
          ? {
              enabled: true,
              days: eventForm.repeatDays,
              until: eventForm.repeatUntil,
            }
          : null,
    };

    setSavingEvent(true);
    try {
      if (editingEvent) {
        await api.updateEvent(editingEvent.id, payload);
        onToast(editingEvent.googleEventId ? 'Google Calendar event updated' : 'Event updated');
      } else {
        const res = await api.createEvent(payload);
        onToast(
          res?.recurring
            ? `Added repeating series (${res.occurrenceCount || ''} events)${res?.invitesSent ? ' & invites sent!' : ''}`
            : res?.invitesSent
              ? 'Event added & Google Calendar invites sent!'
              : payload.googleCalendarId && payload.googleCalendarId !== 'local'
                ? 'Event added to Google Calendar'
                : 'Event added'
        );
      }
      setEventModalOpen(false);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not save event');
    } finally {
      setSavingEvent(false);
    }
  }

  async function handleDeleteEvent() {
    if (!confirmDeleteEvent) return;
    setSavingEvent(true);
    try {
      await api.deleteEvent(confirmDeleteEvent.id);
      setConfirmDeleteEvent(null);
      setEventModalOpen(false);
      onToast('Event removed');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not delete event');
    } finally {
      setSavingEvent(false);
    }
  }

  async function handleSaveNote(e) {
    e.preventDefault();
    const text = noteForm.text.trim();
    if (!text) return;
    setSavingNote(true);
    try {
      await api.createNote({
        text,
        pinned: true,
        countdownDate: noteForm.countdownDate || null,
        color: noteForm.color,
      });
      setNoteForm({ text: '', countdownDate: '', color: '#D4653E' });
      setNoteModalOpen(false);
      onToast('Family note pinned');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not add note');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleDeleteNote() {
    if (!confirmDeleteNote) return;
    setSavingNote(true);
    try {
      await api.deleteNote(confirmDeleteNote.id);
      setConfirmDeleteNote(null);
      onToast('Note removed');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not delete note');
    } finally {
      setSavingNote(false);
    }
  }

  const weekLabel = useMemo(() => {
    const start = weekDays[0];
    const end = weekDays[6];
    const sameMonth = start.getMonth() === end.getMonth();
    const startStr = start.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const endStr = end.toLocaleDateString([], {
      month: sameMonth ? undefined : 'short',
      day: 'numeric',
    });
    return `${startStr} – ${endStr}`;
  }, [weekDays]);

  const isSyncedEvent = Boolean(editingEvent?.feedId);
  const isReadOnlyEventModal = Boolean(editingEvent) && (isSyncedEvent || editingEvent.canEdit === false);

  return (
    <section aria-label="Family Calendar">
      {/* Pinned Family Notes Strip */}
      {(isParent || (notes && notes.length > 0)) && (
        <div className="notes-strip">
          {(notes || []).map((note) => {
            const cKey = colorKeyFromHex(note.color);
            const countdown = formatCountdown(note.countdownDate);
            return (
              <div key={note.id} className={`note-chip tint-${cKey}`}>
                <Pin size={16} />
                <div className="note-chip-body">
                  <div className="note-chip-text">{note.text}</div>
                  {countdown && <div className="note-chip-countdown">{countdown}</div>}
                </div>
                {isParent && (
                  <button
                    type="button"
                    className="note-chip-del"
                    aria-label="Remove note"
                    onClick={() => setConfirmDeleteNote(note)}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
              </div>
            );
          })}
          {isParent && (
            <button
              type="button"
              className="note-chip"
              onClick={() => setNoteModalOpen(true)}
            >
              <Plus size={16} />
              <span className="note-chip-text">Pin Note / Countdown</span>
            </button>
          )}
        </div>
      )}

      {/* Calendar Header & Controls */}
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">
            {viewMode === 'month'
              ? monthLabel
              : viewMode === 'week'
                ? weekLabel
                : formatFullDate(anchorDate)}
          </h1>
          <div className="view-actions">
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={() => shiftRange(-1)}
              aria-label={
                viewMode === 'month'
                  ? 'Previous month'
                  : viewMode === 'week'
                    ? 'Previous week'
                    : 'Previous day'
              }
            >
              <ChevronLeft size={20} />
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setAnchorDate(new Date())}
            >
              Today
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={() => shiftRange(1)}
              aria-label={
                viewMode === 'month'
                  ? 'Next month'
                  : viewMode === 'week'
                    ? 'Next week'
                    : 'Next day'
              }
            >
              <ChevronRight size={20} />
            </button>
          </div>
        </div>

        <div className="view-actions">
          <div className="pill-group" role="tablist" aria-label="Calendar view">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'month'}
              className={viewMode === 'month' ? 'pill-tab active' : 'pill-tab'}
              onClick={() => setViewMode('month')}
            >
              Month
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'week'}
              className={viewMode === 'week' ? 'pill-tab active' : 'pill-tab'}
              onClick={() => setViewMode('week')}
            >
              Week
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'agenda'}
              className={viewMode === 'agenda' ? 'pill-tab active' : 'pill-tab'}
              onClick={() => setViewMode('agenda')}
            >
              Today
            </button>
          </div>

          <button type="button" className="btn btn-primary btn-sm" onClick={() => openNewEvent(agendaDayKey)}>
            <Plus size={18} />
            <span>New Event</span>
          </button>
        </div>
      </div>

      {/* Member Filter Chips */}
      <div className="member-chips" role="group" aria-label="Filter by family member">
        <button
          type="button"
          className={selectedMemberId === 'all' ? 'member-chip active-all' : 'member-chip'}
          onClick={() => setSelectedMemberId('all')}
        >
          All Family
        </button>
        {(members || []).map((m) => {
          const cKey = colorKeyFromHex(m.color);
          const active = String(selectedMemberId) === String(m.id);
          return (
            <button
              key={m.id}
              type="button"
              className={active ? `member-chip chip-active-${cKey}` : 'member-chip'}
              onClick={() => setSelectedMemberId(active ? 'all' : m.id)}
            >
              {!active && <span className={`dot swatch-${cKey}`} />}
              <span>{m.name}</span>
            </button>
          );
        })}
      </div>

      {/* Month Grid (Continuous Scroll Down), Week Grid, OR Today Agenda */}
      {viewMode === 'month' ? (
        <div className="month-stack">
          {stackedMonths.map((monthBlock, blockIdx) => (
            <div key={monthBlock.id} className="month-calendar">
              {blockIdx > 0 && (
                <div className="month-section-banner">
                  <h2 className="month-section-title">{monthBlock.label}</h2>
                </div>
              )}

              <div className="month-weekdays">
                {DAY_NAMES_SHORT.map((name) => (
                  <div key={name} className="month-weekday">
                    {name}
                  </div>
                ))}
              </div>

              <div className="month-weeks">
                {monthBlock.weeks.map((week, weekIdx) => {
                  const weekKey = `${monthBlock.id}-w${weekIdx}-${week[0].key}`;
                  const { visibleSpans, laneCount, hiddenByCol } = layoutWeekSpans(
                    week,
                    multiDayEntries
                  );

                  return (
                    <div key={weekKey} className="month-week-row">
                      <div className="month-week-cells">
                        {week.map((cell, colIdx) => {
                          const isToday = cell.key === todayKey;
                          const daySingles = singleDayEventsByDay.get(cell.key) || [];
                          const visibleEvents = daySingles.slice(0, 3);
                          const overflowCount =
                            daySingles.length - visibleEvents.length + (hiddenByCol[colIdx] || 0);

                          return (
                            <div
                              key={`${monthBlock.id}-${cell.key}`}
                              className={[
                                'month-cell',
                                cell.inMonth ? '' : 'is-outside',
                                isToday ? 'is-today' : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                            >
                              <div className="month-cell-head">
                                <button
                                  type="button"
                                  className={isToday ? 'month-day-num is-today' : 'month-day-num'}
                                  onClick={() => {
                                    setAnchorDate(cell.date);
                                    setViewMode('agenda');
                                  }}
                                  aria-label={`View agenda for ${formatFullDate(cell.date)}`}
                                >
                                  {cell.date.getDate()}
                                </button>
                                <button
                                  type="button"
                                  className="month-add-btn"
                                  onClick={() => openNewEvent(cell.key)}
                                  aria-label={`Add event on ${formatFullDate(cell.date)}`}
                                >
                                  <Plus size={14} />
                                </button>
                              </div>

                              {laneCount > 0 && (
                                <div
                                  className={`month-span-spacer lanes-${laneCount}`}
                                  aria-hidden="true"
                                />
                              )}

                              <div className="month-cell-events">
                                {visibleEvents.map(({ ev }) => {
                                  const member = memberMap.get(ev.memberId);
                                  const cKey = colorKeyFromHex(member?.color);
                                  return (
                                    <button
                                      key={`${ev.id}-${cell.key}`}
                                      type="button"
                                      className={`month-event-pill tint-${cKey} bar-${cKey}`}
                                      onClick={() => openEditEvent(ev)}
                                      title={ev.title}
                                    >
                                      {ev.visibility === 'private' && (
                                        <Lock
                                          size={10}
                                          className="private-lock-icon"
                                          aria-label="Private"
                                        />
                                      )}
                                      <span className="truncate">{ev.title}</span>
                                    </button>
                                  );
                                })}

                                {overflowCount > 0 && (
                                  <button
                                    type="button"
                                    className="month-more-btn"
                                    onClick={() => {
                                      setAnchorDate(cell.date);
                                      setViewMode('agenda');
                                    }}
                                  >
                                    +{overflowCount} more
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {visibleSpans.length > 0 && (
                        <div className="month-week-spans">
                          {visibleSpans.map((seg) => {
                            const member = memberMap.get(seg.ev.memberId);
                            const cKey = colorKeyFromHex(member?.color);
                            return (
                              <button
                                key={`${seg.ev.id}-${weekKey}`}
                                type="button"
                                className={[
                                  'month-span-bar',
                                  `tint-${cKey}`,
                                  `bar-${cKey}`,
                                  `col-start-${seg.startCol + 1}`,
                                  `col-span-${seg.colSpan}`,
                                  `span-lane-${seg.lane + 1}`,
                                  seg.continuesLeft ? 'continues-left' : '',
                                  seg.continuesRight ? 'continues-right' : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                                onClick={() => openEditEvent(seg.ev)}
                                title={`${seg.ev.title} (${seg.totalDays} days)`}
                              >
                                {seg.continuesLeft && (
                                  <span className="month-span-arrow" aria-hidden="true">
                                    ‹
                                  </span>
                                )}
                                {seg.ev.visibility === 'private' && (
                                  <Lock
                                    size={10}
                                    className="private-lock-icon"
                                    aria-label="Private"
                                  />
                                )}
                                <span className="truncate">{seg.ev.title}</span>
                                {seg.continuesRight && (
                                  <span className="month-span-arrow is-right" aria-hidden="true">
                                    ›
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          <div ref={monthEndSentinelRef} className="month-load-more">
            {monthsLoaded < 6 ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setMonthsLoaded((prev) => Math.min(6, prev + 1))}
              >
                Show Next Month
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={() => shiftRange(1)}
              >
                Jump Ahead →
              </button>
            )}
          </div>
        </div>
      ) : viewMode === 'week' ? (
        <div className="week-grid">
          {weekDays.map((day, idx) => {
            const key = toDateKey(day);
            const isToday = key === todayKey;
            const dayEvents = eventsByDay.get(key) || [];
            return (
              <div key={key} className={isToday ? 'day-col is-today' : 'day-col'}>
                <div className="day-col-header">
                  <div>
                    <div className="day-name">{DAY_NAMES_SHORT[idx]}</div>
                    <div className="day-num">{day.getDate()}</div>
                  </div>
                  <button
                    type="button"
                    className="day-add-btn"
                    onClick={() => openNewEvent(key)}
                    aria-label={`Add event on ${DAY_NAMES_SHORT[idx]} ${day.getDate()}`}
                  >
                    <Plus size={18} />
                  </button>
                </div>

                <div className="day-events">
                  {dayEvents.length === 0 ? (
                    <div className="empty-state">—</div>
                  ) : (
                    dayEvents.map(({ ev, span }) => {
                      const member = memberMap.get(ev.memberId);
                      const cKey = colorKeyFromHex(member?.color);
                      return (
                        <button
                          key={`${ev.id}-${key}`}
                          type="button"
                          className={`event-card tint-${cKey} bar-${cKey}`}
                          onClick={() => openEditEvent(ev)}
                        >
                          <div className="event-time">
                            {formatEventTimeForDay(ev, timeFormat, span)}
                          </div>
                          <div className="event-title">
                            {ev.visibility === 'private' && (
                              <Lock size={12} className="private-lock-icon" aria-label="Private event" />
                            )}
                            {ev.title}
                          </div>
                          {(member || ev.location) && (
                            <div className="event-meta truncate">
                              {ev.feedId && <RefreshCw size={11} />}
                              <span>{member?.name || ''}</span>
                              {ev.location ? ` · ${ev.location}` : ''}
                            </div>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="agenda-list">
          {agendaEvents.length === 0 ? (
            <div className="card empty-state">
              <CalendarIcon size={28} />
              <p>Nothing scheduled for {formatFullDate(anchorDate)}.</p>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => openNewEvent(agendaDayKey)}>
                <Plus size={17} /> Add an event
              </button>
            </div>
          ) : (
            agendaEvents.map(({ ev, span }) => {
              const member = memberMap.get(ev.memberId);
              const cKey = colorKeyFromHex(member?.color);
              return (
                <button
                  key={`${ev.id}-${agendaDayKey}`}
                  type="button"
                  className={`agenda-card bar-${cKey}`}
                  onClick={() => openEditEvent(ev)}
                >
                  <div className="agenda-time">
                    <Clock size={14} /> {formatEventTimeForDay(ev, timeFormat, span)}
                  </div>
                  <div className="agenda-body">
                    <div className="agenda-title">
                      {ev.visibility === 'private' && (
                        <Lock size={13} className="private-lock-icon" aria-label="Private event" />
                      )}
                      {ev.title}
                    </div>
                    <div className="agenda-sub">
                      {member ? member.name : 'Family'}
                      {ev.location ? ` · ${ev.location}` : ''}
                      {ev.feedId ? ' · Synced Calendar' : ''}
                    </div>
                  </div>
                  {ev.location && <MapPin size={18} className="muted" />}
                </button>
              );
            })
          )}
        </div>
      )}

      {/* Event Add / Edit / Details Modal */}
      <Modal
        open={eventModalOpen}
        title={
          editingEvent
            ? isReadOnlyEventModal
              ? editingEvent.visibility === 'private'
                ? 'Private Event'
                : editingEvent.eventType === 'birthday'
                  ? 'Birthday'
                  : 'Read-Only Calendar Event'
              : editingEvent.googleEventId
                ? 'Edit Google Event'
                : 'Edit Event'
            : 'New Event'
        }
        onClose={() => setEventModalOpen(false)}
        headerAction={
          !isReadOnlyEventModal ? (
            <button
              type="submit"
              form="calendar-event-form"
              className="btn btn-primary btn-sm"
              disabled={savingEvent || !eventForm.title.trim()}
            >
              {savingEvent ? 'Saving…' : editingEvent ? 'Save' : 'Add'}
            </button>
          ) : null
        }
      >
        {isReadOnlyEventModal ? (
          <div>
            <p className="secondary">
              {editingEvent?.visibility === 'private'
                ? 'This is a private calendar event. Details are hidden on the shared family hub.'
                : editingEvent?.eventType === 'birthday'
                  ? 'This birthday is synced automatically from Google Contacts. Edit or remove it in Google Contacts.'
                  : editingEvent?.eventType === 'fromGmail'
                    ? 'This event was created automatically from Gmail. Manage it in Google Calendar.'
                    : isSyncedEvent
                      ? isParent
                        ? 'This event is synced from an iCal feed. Edit it in Google or Apple Calendar.'
                        : 'This event is synced from a family calendar feed.'
                      : 'This event belongs to a read-only Google Calendar.'}
            </p>
            <div className="field">
              <div className="field-label">Title</div>
              <div><strong>{editingEvent.title}</strong></div>
            </div>
            <div className="field">
              <div className="field-label">Time</div>
              <div>{formatEventTime(editingEvent, timeFormat)}</div>
            </div>
            {editingEvent.memberId && memberMap.get(editingEvent.memberId) && (
              <div className="field">
                <div className="field-label">Who</div>
                <div>{memberMap.get(editingEvent.memberId).name}</div>
              </div>
            )}
            {editingEvent.location && (
              <div className="field">
                <div className="field-label">Location</div>
                <div>{editingEvent.location}</div>
              </div>
            )}
            {editingEvent.notes && (
              <div className="field">
                <div className="field-label">Notes</div>
                <div>{editingEvent.notes}</div>
              </div>
            )}
            <div className="modal-footer">
              <button type="button" className="btn btn-primary" onClick={() => setEventModalOpen(false)}>
                Close
              </button>
            </div>
          </div>
        ) : (
          <form id="calendar-event-form" onSubmit={handleSaveEvent}>
            <div className="field">
              <label className="field-label" htmlFor="ev-title">Event Title</label>
              <input
                id="ev-title"
                type="text"
                className="input"
                value={eventForm.title}
                onChange={(e) => setEventForm({ ...eventForm, title: e.target.value })}
                placeholder="Swimming lesson, Dinner with Nana..."
                required
              />
            </div>

            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="ev-member">Who</label>
                <select
                  id="ev-member"
                  className="select"
                  value={eventForm.memberId}
                  onChange={(e) => {
                    const nextMember = e.target.value;
                    setEventForm((prev) => ({
                      ...prev,
                      memberId: nextMember,
                      googleCalendarId: editingEvent
                        ? prev.googleCalendarId
                        : pickDefaultGcal(nextMember),
                    }));
                  }}
                >
                  {(members || []).map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="ev-allday">Options</label>
                <div className="btn-row">
                  <button
                    id="ev-allday"
                    type="button"
                    className={eventForm.allDay ? 'btn btn-sage btn-sm' : 'btn btn-secondary btn-sm'}
                    onClick={() => setEventForm({ ...eventForm, allDay: !eventForm.allDay })}
                  >
                    {eventForm.allDay ? 'All-Day' : 'Timed'}
                  </button>
                  <button
                    type="button"
                    className={eventForm.isPrivate ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                    aria-pressed={eventForm.isPrivate}
                    onClick={() => setEventForm({ ...eventForm, isPrivate: !eventForm.isPrivate })}
                  >
                    <Lock size={14} />
                    <span>{eventForm.isPrivate ? 'Private' : 'Public'}</span>
                  </button>
                </div>
              </div>
            </div>

            {!editingEvent && googleConnected && writableGoogleCalendars.length > 0 && (
              <div className="field">
                <label className="field-label" htmlFor="ev-gcal">Save to Calendar</label>
                <select
                  id="ev-gcal"
                  className="select"
                  value={eventForm.googleCalendarId}
                  onChange={(e) => setEventForm({ ...eventForm, googleCalendarId: e.target.value })}
                >
                  {writableGoogleCalendars.map((cal) => (
                    <option key={cal.id} value={cal.id}>
                      Google: {cal.summary}
                    </option>
                  ))}
                  <option value="local">Local Hub Only</option>
                </select>
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="ev-date">
                {!editingEvent && eventForm.repeatEnabled ? 'Start Date' : 'Date'}
              </label>
              <DatePickerField
                id="ev-date"
                value={eventForm.startDate}
                onChange={(nextDate) =>
                  setEventForm((prev) => ({
                    ...prev,
                    startDate: nextDate,
                    endDate: !prev.endDate || prev.endDate === prev.startDate || prev.endDate < nextDate
                      ? nextDate
                      : prev.endDate,
                    repeatUntil:
                      !prev.repeatUntil || prev.repeatUntil < nextDate
                        ? addDaysToDateKey(nextDate, 28)
                        : prev.repeatUntil,
                    repeatDays: prev.repeatEnabled
                      ? prev.repeatDays
                      : [weekdayCodeFromDateKey(nextDate)],
                  }))
                }
              />
            </div>

            {!eventForm.allDay && (
              <div className="field-row">
                <div className="field">
                  <label className="field-label" htmlFor="ev-start-time">Start Time</label>
                  <TimePickerField
                    id="ev-start-time"
                    value={eventForm.startTime}
                    onChange={(nextStart) =>
                      setEventForm((prev) => ({
                        ...prev,
                        startTime: nextStart,
                        endTime:
                          prev.endDate === prev.startDate && prev.endTime <= nextStart
                            ? addOneHourTime(nextStart)
                            : prev.endTime,
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ev-end-time">End Time</label>
                  <TimePickerField
                    id="ev-end-time"
                    value={eventForm.endTime}
                    onChange={(nextEnd) => setEventForm((prev) => ({ ...prev, endTime: nextEnd }))}
                  />
                </div>
              </div>
            )}

            {!editingEvent && (
              <RepeatEventPicker
                idPrefix="ev"
                startDate={eventForm.startDate}
                enabled={eventForm.repeatEnabled}
                days={eventForm.repeatDays}
                until={eventForm.repeatUntil}
                onToggleEnabled={(nextOn) =>
                  setEventForm((prev) => ({
                    ...prev,
                    repeatEnabled: nextOn,
                    repeatDays:
                      nextOn && (!prev.repeatDays || prev.repeatDays.length === 0)
                        ? [weekdayCodeFromDateKey(prev.startDate)]
                        : prev.repeatDays,
                    repeatUntil:
                      nextOn && (!prev.repeatUntil || prev.repeatUntil < prev.startDate)
                        ? addDaysToDateKey(prev.startDate, 28)
                        : prev.repeatUntil,
                  }))
                }
                onChangeDays={(nextDays) =>
                  setEventForm((prev) => ({ ...prev, repeatDays: nextDays }))
                }
                onChangeUntil={(nextUntil) =>
                  setEventForm((prev) => ({ ...prev, repeatUntil: nextUntil }))
                }
              />
            )}

            <div className="field">
              <label className="field-label" htmlFor="ev-location">Location (optional)</label>
              <input
                id="ev-location"
                type="text"
                className="input"
                value={eventForm.location}
                onChange={(e) => setEventForm({ ...eventForm, location: e.target.value })}
                placeholder="Leisure Centre, School Hall..."
              />
            </div>

            {(googleConnected && (eventForm.googleCalendarId !== 'local' || editingEvent?.googleEventId)) && (
              <>
                <FamilyInvitePicker
                  idPrefix="ev"
                  members={members}
                  googleCalendars={googleCalendars}
                  excludeCalendarId={eventForm.googleCalendarId}
                  selectedEmails={eventForm.selectedInviteEmails}
                  onChangeSelectedEmails={(next) =>
                    setEventForm((prev) => ({ ...prev, selectedInviteEmails: next }))
                  }
                  extraEmails={eventForm.extraEmails}
                  onChangeExtraEmails={(next) =>
                    setEventForm((prev) => ({ ...prev, extraEmails: next }))
                  }
                />
                {editingEvent?.attendees?.length > 0 && (
                  <div className="field">
                    <div className="field-label">Current Invite Status</div>
                    <div className="attendee-pills">
                      {editingEvent.attendees
                        .filter((a) => !a.self)
                        .map((a) => (
                          <span key={a.email} className={`attendee-pill rsvp-${a.responseStatus || 'needsAction'}`}>
                            {a.displayName || a.email} · {a.responseStatus === 'accepted' ? 'Going' : a.responseStatus === 'declined' ? 'No' : a.responseStatus === 'tentative' ? 'Maybe' : 'Invited'}
                          </span>
                        ))}
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="field">
              <label className="field-label" htmlFor="ev-notes">Notes (optional)</label>
              <textarea
                id="ev-notes"
                className="textarea"
                value={eventForm.notes}
                onChange={(e) => setEventForm({ ...eventForm, notes: e.target.value })}
                placeholder="Bring goggles & towel"
              />
            </div>

            <div className={editingEvent ? 'modal-footer modal-footer-split' : 'modal-footer'}>
              {editingEvent && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setConfirmDeleteEvent(editingEvent)}
                  disabled={savingEvent}
                >
                  <Trash2 size={17} />
                  Delete
                </button>
              )}
              <div className="view-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEventModalOpen(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingEvent}>
                  {savingEvent ? 'Saving…' : editingEvent ? 'Save Changes' : 'Add Event'}
                </button>
              </div>
            </div>
          </form>
        )}
      </Modal>

      {/* Pin Note / Countdown Modal */}
      <Modal
        open={noteModalOpen}
        title="Pin Family Note"
        onClose={() => setNoteModalOpen(false)}
        headerAction={
          <button
            type="submit"
            form="pin-note-form"
            className="btn btn-primary btn-sm"
            disabled={savingNote || !noteForm.text.trim()}
          >
            {savingNote ? 'Pinning…' : 'Pin'}
          </button>
        }
      >
        <form id="pin-note-form" onSubmit={handleSaveNote}>
          <div className="field">
            <label className="field-label" htmlFor="note-text">Note or Countdown Label</label>
            <input
              id="note-text"
              type="text"
              className="input"
              value={noteForm.text}
              onChange={(e) => setNoteForm({ ...noteForm, text: e.target.value })}
              placeholder="Holiday countdown! / PE kit on Wednesdays"
              required
              maxLength={140}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="note-countdown">Countdown Date (optional)</label>
            <DatePickerField
              id="note-countdown"
              value={noteForm.countdownDate}
              optional
              placeholder="No countdown date"
              onChange={(nextDate) => setNoteForm({ ...noteForm, countdownDate: nextDate })}
            />
          </div>

          <div className="field">
            <span className="field-label">Colour</span>
            <div className="swatch-picker">
              {COLOR_PALETTE.slice(0, 7).map((c) => (
                <button
                  key={c.hex}
                  type="button"
                  className={
                    noteForm.color === c.hex
                      ? `swatch-btn swatch-${c.key} active`
                      : `swatch-btn swatch-${c.key}`
                  }
                  onClick={() => setNoteForm({ ...noteForm, color: c.hex })}
                  aria-label={c.label}
                />
              ))}
            </div>
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setNoteModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={savingNote}>
              {savingNote ? 'Pinning…' : 'Pin Note'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={Boolean(confirmDeleteEvent)}
        title="Delete Event"
        message={`Remove "${confirmDeleteEvent?.title || ''}" from the family calendar?`}
        confirmLabel="Delete Event"
        busy={savingEvent}
        onConfirm={handleDeleteEvent}
        onCancel={() => setConfirmDeleteEvent(null)}
      />

      <ConfirmModal
        open={Boolean(confirmDeleteNote)}
        title="Remove Note"
        message={`Unpin "${confirmDeleteNote?.text || ''}"?`}
        confirmLabel="Remove"
        busy={savingNote}
        onConfirm={handleDeleteNote}
        onCancel={() => setConfirmDeleteNote(null)}
      />
    </section>
  );
}
