import React, { useMemo } from 'react';
import { Check } from 'lucide-react';
import { colorKeyFromHex } from '../utils';

export function buildFamilyInviteOptions(members = [], googleCalendars = [], excludeCalendarId = '') {
  const excluded = String(excludeCalendarId || '').trim().toLowerCase();
  const calByMemberId = new Map();
  for (const cal of googleCalendars || []) {
    if (!cal || !cal.id || !cal.id.includes('@')) continue;
    if (cal.memberId !== null && cal.memberId !== undefined && !calByMemberId.has(String(cal.memberId))) {
      calByMemberId.set(String(cal.memberId), cal);
    }
  }

  const options = [];
  const seenEmails = new Set();

  for (const m of members || []) {
    const mappedCal = calByMemberId.get(String(m.id));
    const memberEmail = String(m.email || '').trim().toLowerCase();
    const calEmail = mappedCal && mappedCal.id.includes('@') ? mappedCal.id.trim().toLowerCase() : '';

    // Prefer explicit member email; fall back to mapped Google Calendar ID
    const targetEmail = memberEmail || calEmail;
    if (!targetEmail || targetEmail === excluded) continue;
    if (mappedCal && mappedCal.id.toLowerCase() === excluded && !memberEmail) continue;
    if (seenEmails.has(targetEmail)) continue;

    seenEmails.add(targetEmail);
    options.push({
      email: targetEmail,
      label: m.name,
      colorKey: colorKeyFromHex(m.color),
    });
  }

  // Include any other enabled Google calendars not mapped to a member
  for (const cal of googleCalendars || []) {
    if (!cal || !cal.enabled || !cal.id || !cal.id.includes('@')) continue;
    const calEmail = cal.id.trim().toLowerCase();
    if (calEmail === excluded || seenEmails.has(calEmail)) continue;
    seenEmails.add(calEmail);
    options.push({
      email: calEmail,
      label: cal.summary || cal.id,
      colorKey: colorKeyFromHex(cal.backgroundColor),
    });
  }

  return options;
}

export function FamilyInvitePicker({
  idPrefix = 'invite',
  members = [],
  googleCalendars = [],
  excludeCalendarId = '',
  selectedEmails = [],
  onChangeSelectedEmails,
  extraEmails = '',
  onChangeExtraEmails,
}) {
  const options = useMemo(
    () => buildFamilyInviteOptions(members, googleCalendars, excludeCalendarId),
    [members, googleCalendars, excludeCalendarId]
  );

  const selectedSet = useMemo(
    () => new Set((selectedEmails || []).map((e) => String(e).trim().toLowerCase())),
    [selectedEmails]
  );

  function toggleEmail(email) {
    const lower = email.toLowerCase();
    const next = new Set(selectedSet);
    if (next.has(lower)) {
      next.delete(lower);
    } else {
      next.add(lower);
    }
    onChangeSelectedEmails(Array.from(next));
  }

  return (
    <div className="field">
      <div className="field-label">Invite Family / Calendars</div>
      {options.length > 0 ? (
        <div className="invite-chips" role="group" aria-label="Invite family members">
          {options.map((opt) => {
            const active = selectedSet.has(opt.email);
            return (
              <button
                key={opt.email}
                type="button"
                className={active ? 'invite-chip is-selected' : 'invite-chip'}
                aria-pressed={active}
                onClick={() => toggleEmail(opt.email)}
              >
                {active ? (
                  <Check size={15} strokeWidth={3} />
                ) : (
                  <span className={`dot swatch-${opt.colorKey}`} />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="secondary">
          Add emails under Settings → Family Members or enable more Google Calendars for 1-tap invites.
        </p>
      )}
      <input
        id={`${idPrefix}-extra-guests`}
        type="text"
        className="input"
        value={extraEmails}
        onChange={(e) => onChangeExtraEmails(e.target.value)}
        placeholder="Other guest email (optional)"
        aria-label="Other guest email"
      />
    </div>
  );
}
