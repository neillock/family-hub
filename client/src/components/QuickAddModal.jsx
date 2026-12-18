import React, { useEffect, useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import { api } from '../api';
import { toDateKey } from '../utils';
import { DatePickerField, TimePickerField } from './DateTimePickers';
import { FamilyInvitePicker } from './FamilyInvitePicker';
import { Modal } from './Modal';
import {
  RepeatEventPicker,
  addDaysToDateKey,
  weekdayCodeFromDateKey,
} from './RepeatEventPicker';

function pickDefaultGoogleCalendar(writableCalendars, memberId) {
  if (!writableCalendars || writableCalendars.length === 0) return 'local';
  const byMember = writableCalendars.find(
    (c) => c.memberId !== null && String(c.memberId) === String(memberId)
  );
  if (byMember) return byMember.id;
  const primary = writableCalendars.find((c) => c.isPrimary);
  return primary ? primary.id : writableCalendars[0].id;
}

export function QuickAddModal({
  open,
  members,
  googleCalendars = [],
  googleConnected = false,
  visibleTabs = ['calendar', 'chores', 'meals', 'home', 'sonos'],
  isParent = true,
  onClose,
  onRefresh,
  onToast,
  onError,
}) {
  const [kind, setKind] = useState('event'); // 'event' | 'chore' | 'list' | 'note'
  const [title, setTitle] = useState('');
  const [memberId, setMemberId] = useState('');
  const [dateKey, setDateKey] = useState(() => toDateKey(new Date()));
  const [time, setTime] = useState('16:00');
  const [allDay, setAllDay] = useState(false);
  const [isPrivate, setIsPrivate] = useState(false);
  const [repeatEnabled, setRepeatEnabled] = useState(false);
  const [repeatDays, setRepeatDays] = useState(() => [weekdayCodeFromDateKey(toDateKey(new Date()))]);
  const [repeatUntil, setRepeatUntil] = useState(() => addDaysToDateKey(toDateKey(new Date()), 28));
  const [googleCalendarId, setGoogleCalendarId] = useState('local');
  const [selectedInviteEmails, setSelectedInviteEmails] = useState([]);
  const [extraEmails, setExtraEmails] = useState('');
  const [location, setLocation] = useState('');
  const [routine, setRoutine] = useState('morning');
  const [listType, setListType] = useState('grocery');
  const [busy, setBusy] = useState(false);

  const writableCalendars = useMemo(
    () => (googleCalendars || []).filter((c) => c.canWrite),
    [googleCalendars]
  );

  const availableKinds = useMemo(() => {
    if (!isParent) return [{ id: 'event', label: 'Event' }];
    const tabSet = new Set(visibleTabs || ['calendar', 'chores', 'meals', 'home', 'sonos']);
    const list = [];
    if (tabSet.has('calendar') || tabSet.has('today')) list.push({ id: 'event', label: 'Event' });
    if (tabSet.has('chores')) list.push({ id: 'chore', label: 'Chore' });
    if (tabSet.has('meals')) list.push({ id: 'list', label: 'List' });
    if (tabSet.has('calendar') || tabSet.has('today')) list.push({ id: 'note', label: 'Note' });
    return list.length > 0 ? list : [{ id: 'event', label: 'Event' }];
  }, [isParent, visibleTabs]);

  const kids = (members || []).filter((m) => m.role === 'kid');
  const effectiveKind = availableKinds.some((k) => k.id === kind)
    ? kind
    : availableKinds[0].id;
  const effectiveMember =
    memberId ||
    (effectiveKind === 'chore'
      ? kids[0]?.id
      : (members || []).find((m) => m.role === 'family')?.id || members?.[0]?.id) ||
    '';

  useEffect(() => {
    if (!open) return;
    if (!isParent) setKind('event');
    setIsPrivate(false);
    setRepeatEnabled(false);
    setRepeatDays([weekdayCodeFromDateKey(dateKey)]);
    setRepeatUntil(addDaysToDateKey(dateKey, 28));
    setSelectedInviteEmails([]);
    setExtraEmails('');
    setGoogleCalendarId(
      googleConnected ? pickDefaultGoogleCalendar(writableCalendars, effectiveMember) : 'local'
    );
  }, [open, isParent, googleConnected, writableCalendars, effectiveMember]);

  const sendingToGoogle =
    effectiveKind === 'event' && googleConnected && googleCalendarId && googleCalendarId !== 'local';
  const hasInvites =
    sendingToGoogle && (selectedInviteEmails.length > 0 || extraEmails.trim().length > 0);

  async function handleSubmit(e) {
    e.preventDefault();
    const text = title.trim();
    if (!text) return;
    setBusy(true);
    try {
      if (effectiveKind === 'event') {
        const mergedAttendees = [...selectedInviteEmails];
        if (extraEmails.trim()) mergedAttendees.push(extraEmails.trim());
        const res = await api.createEvent({
          title: text,
          memberId: Number(effectiveMember) || effectiveMember || null,
          allDay,
          startDate: dateKey,
          startTime: allDay ? dateKey : new Date(`${dateKey}T${time}`).toISOString(),
          endTime: allDay
            ? dateKey
            : new Date(new Date(`${dateKey}T${time}`).getTime() + 60 * 60000).toISOString(),
          location: location.trim(),
          googleCalendarId: googleConnected ? googleCalendarId : 'local',
          attendees: sendingToGoogle ? mergedAttendees : [],
          visibility: isPrivate ? 'private' : 'default',
          recurrence: repeatEnabled
            ? { enabled: true, days: repeatDays, until: repeatUntil }
            : null,
        });
        onToast(
          res?.recurring
            ? `Added repeating series (${res.occurrenceCount || ''} events)${res?.invitesSent ? ' & invites sent!' : ''}`
            : res?.invitesSent
              ? 'Event added to Google Calendar & invites sent!'
              : googleConnected && googleCalendarId !== 'local'
                ? 'Event added to Google Calendar'
                : 'Event added'
        );
      } else if (effectiveKind === 'chore') {
        await api.createChore({
          title: text,
          memberId: Number(effectiveMember) || effectiveMember,
          routine,
          stars: 1,
        });
        onToast('Chore added');
      } else if (effectiveKind === 'list') {
        await api.createListItem({ listType, text });
        onToast(`Added to ${listType === 'grocery' ? 'Shopping List' : 'Family To-Do'}`);
      } else if (effectiveKind === 'note') {
        await api.createNote({ text, pinned: true, color: '#D4653E' });
        onToast('Family note pinned');
      }
      setTitle('');
      setSelectedInviteEmails([]);
      setExtraEmails('');
      setLocation('');
      setIsPrivate(false);
      onClose();
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not add item');
    } finally {
      setBusy(false);
    }
  }

  const submitLabel = busy
    ? 'Saving…'
    : hasInvites
      ? 'Add & Invite'
      : 'Add';

  return (
    <Modal
      open={open}
      title={isParent ? 'Quick Add' : 'Add Calendar Event'}
      onClose={onClose}
      headerAction={
        <button
          type="submit"
          form="quick-add-form"
          className="btn btn-primary btn-sm"
          disabled={busy || !title.trim()}
        >
          {submitLabel}
        </button>
      }
    >
      {availableKinds.length > 1 && (
        <div className="pill-group" role="tablist">
          {availableKinds.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={effectiveKind === t.id}
              className={effectiveKind === t.id ? 'pill-tab active' : 'pill-tab'}
              onClick={() => {
                setKind(t.id);
                setMemberId('');
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      <form id="quick-add-form" onSubmit={handleSubmit}>
        <div className="field">
          <label className="field-label" htmlFor="qa-title">
            {effectiveKind === 'event'
              ? 'Event Title'
              : effectiveKind === 'chore'
                ? 'Chore Title'
                : effectiveKind === 'list'
                  ? 'Item'
                  : 'Family Note'}
          </label>
          <input
            id="qa-title"
            type="text"
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={
              effectiveKind === 'event'
                ? 'Football practice, Dentist, Dinner...'
                : effectiveKind === 'chore'
                  ? 'Tidy bedroom, Reading...'
                  : effectiveKind === 'list'
                    ? 'Oat milk, bananas...'
                    : 'School trip forms due Friday!'
            }
            required
          />
        </div>

        {effectiveKind === 'event' && (
          <>
            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="qa-member">Who</label>
                <select
                  id="qa-member"
                  className="select"
                  value={effectiveMember}
                  onChange={(e) => {
                    const nextMember = e.target.value;
                    setMemberId(nextMember);
                    if (googleConnected && writableCalendars.length > 0) {
                      setGoogleCalendarId(pickDefaultGoogleCalendar(writableCalendars, nextMember));
                    }
                  }}
                >
                  {(members || []).map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="qa-allday">Options</label>
                <div className="btn-row">
                  <button
                    id="qa-allday"
                    type="button"
                    className={allDay ? 'btn btn-sage btn-sm' : 'btn btn-secondary btn-sm'}
                    onClick={() => setAllDay((v) => !v)}
                  >
                    {allDay ? 'All-Day' : 'Timed'}
                  </button>
                  <button
                    type="button"
                    className={isPrivate ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                    aria-pressed={isPrivate}
                    onClick={() => setIsPrivate((v) => !v)}
                  >
                    <Lock size={14} />
                    <span>{isPrivate ? 'Private' : 'Public'}</span>
                  </button>
                </div>
              </div>
            </div>

            {googleConnected && writableCalendars.length > 0 && (
              <div className="field">
                <label className="field-label" htmlFor="qa-gcal">Save to Calendar</label>
                <select
                  id="qa-gcal"
                  className="select"
                  value={googleCalendarId}
                  onChange={(e) => setGoogleCalendarId(e.target.value)}
                >
                  {writableCalendars.map((cal) => (
                    <option key={cal.id} value={cal.id}>
                      Google: {cal.summary}
                    </option>
                  ))}
                  <option value="local">Local Hub Only</option>
                </select>
              </div>
            )}

            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="qa-date">
                  {repeatEnabled ? 'Start Date' : 'Date'}
                </label>
                <DatePickerField
                  id="qa-date"
                  value={dateKey}
                  onChange={(nextDate) => {
                    setDateKey(nextDate);
                    if (repeatUntil < nextDate) {
                      setRepeatUntil(addDaysToDateKey(nextDate, 28));
                    }
                    if (!repeatEnabled) {
                      setRepeatDays([weekdayCodeFromDateKey(nextDate)]);
                    }
                  }}
                />
              </div>
              {!allDay && (
                <div className="field">
                  <label className="field-label" htmlFor="qa-time">Time</label>
                  <TimePickerField id="qa-time" value={time} onChange={setTime} />
                </div>
              )}
            </div>

            <RepeatEventPicker
              idPrefix="qa"
              startDate={dateKey}
              enabled={repeatEnabled}
              days={repeatDays}
              until={repeatUntil}
              onToggleEnabled={(nextOn) => {
                setRepeatEnabled(nextOn);
                if (nextOn) {
                  if (repeatDays.length === 0) setRepeatDays([weekdayCodeFromDateKey(dateKey)]);
                  if (!repeatUntil || repeatUntil < dateKey) {
                    setRepeatUntil(addDaysToDateKey(dateKey, 28));
                  }
                }
              }}
              onChangeDays={setRepeatDays}
              onChangeUntil={setRepeatUntil}
            />

            {sendingToGoogle && (
              <FamilyInvitePicker
                idPrefix="qa"
                members={members}
                googleCalendars={googleCalendars}
                excludeCalendarId={googleCalendarId}
                selectedEmails={selectedInviteEmails}
                onChangeSelectedEmails={setSelectedInviteEmails}
                extraEmails={extraEmails}
                onChangeExtraEmails={setExtraEmails}
              />
            )}

            <div className="field">
              <label className="field-label" htmlFor="qa-location">Location (optional)</label>
              <input
                id="qa-location"
                type="text"
                className="input"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="Leisure Centre, School Hall..."
              />
            </div>
          </>
        )}

        {effectiveKind === 'chore' && (
          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="qa-kid">Child</label>
              <select
                id="qa-kid"
                className="select"
                value={effectiveMember}
                onChange={(e) => setMemberId(e.target.value)}
              >
                {(kids.length ? kids : members || []).map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="qa-routine">Routine</label>
              <select
                id="qa-routine"
                className="select"
                value={routine}
                onChange={(e) => setRoutine(e.target.value)}
              >
                <option value="morning">Morning</option>
                <option value="after-school">After-School</option>
                <option value="bedtime">Bedtime</option>
              </select>
            </div>
          </div>
        )}

        {effectiveKind === 'list' && (
          <div className="field">
            <label className="field-label" htmlFor="qa-list">Which List</label>
            <select
              id="qa-list"
              className="select"
              value={listType}
              onChange={(e) => setListType(e.target.value)}
            >
              <option value="grocery">Shopping List</option>
              <option value="todo">Family To-Do</option>
            </select>
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
