import React, { useMemo } from 'react';
import { Repeat } from 'lucide-react';
import { DatePickerField } from './DateTimePickers';
import { toDateKey } from '../utils';

export const WEEKDAY_OPTIONS = [
  { code: 'MO', label: 'Mon' },
  { code: 'TU', label: 'Tue' },
  { code: 'WE', label: 'Wed' },
  { code: 'TH', label: 'Thu' },
  { code: 'FR', label: 'Fri' },
  { code: 'SA', label: 'Sat' },
  { code: 'SU', label: 'Sun' },
];

const JS_DAY_TO_CODE = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function weekdayCodeFromDateKey(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!m) return 'MO';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return JS_DAY_TO_CODE[d.getDay()] || 'MO';
}

export function addDaysToDateKey(dateKey, daysToAdd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  base.setDate(base.getDate() + daysToAdd);
  return toDateKey(base);
}

function countOccurrences(startDate, untilDate, days) {
  if (!startDate || !untilDate || untilDate < startDate || !Array.isArray(days) || days.length === 0) {
    return 0;
  }
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate);
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(untilDate);
  if (!m1 || !m2) return 0;
  const set = new Set(days);
  const cur = new Date(Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3])));
  const endMs = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  let count = 0;
  let guard = 0;
  while (cur.getTime() <= endMs && guard < 800) {
    if (set.has(JS_DAY_TO_CODE[cur.getUTCDay()])) {
      count += 1;
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
    guard += 1;
  }
  return count;
}

export function RepeatEventPicker({
  idPrefix = 'rep',
  startDate,
  enabled,
  days,
  until,
  onToggleEnabled,
  onChangeDays,
  onChangeUntil,
}) {
  const daySet = useMemo(() => new Set(days || []), [days]);
  const occurrenceCount = useMemo(
    () => (enabled ? countOccurrences(startDate, until, days) : 0),
    [enabled, startDate, until, days]
  );

  function toggleDay(code) {
    const next = new Set(daySet);
    if (next.has(code)) {
      if (next.size <= 1) return; // keep at least 1 day selected
      next.delete(code);
    } else {
      next.add(code);
    }
    onChangeDays(WEEKDAY_OPTIONS.map((w) => w.code).filter((c) => next.has(c)));
  }

  return (
    <div className="field">
      <div className="repeat-header-row">
        <button
          type="button"
          className={enabled ? 'btn btn-sage btn-sm' : 'btn btn-secondary btn-sm'}
          aria-pressed={enabled}
          onClick={() => onToggleEnabled(!enabled)}
        >
          <Repeat size={15} />
          <span>{enabled ? 'Repeating Event: On' : 'Repeat Event…'}</span>
        </button>
        {enabled && (
          <span className="repeat-count-pill">
            {occurrenceCount === 0
              ? 'No matching days'
              : `${occurrenceCount} event${occurrenceCount === 1 ? '' : 's'}`}
          </span>
        )}
      </div>

      {enabled && (
        <div className="repeat-box">
          <div className="field">
            <div className="repeat-days-head">
              <span className="field-label">Repeat on Days</span>
              <div className="repeat-presets">
                <button
                  type="button"
                  className="custom-chip"
                  onClick={() => onChangeDays(['MO', 'TU', 'WE', 'TH', 'FR'])}
                >
                  Weekdays
                </button>
                <button
                  type="button"
                  className="custom-chip"
                  onClick={() => onChangeDays(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])}
                >
                  Every day
                </button>
              </div>
            </div>

            <div className="repeat-day-grid" role="group" aria-label="Repeat days of the week">
              {WEEKDAY_OPTIONS.map((w) => {
                const active = daySet.has(w.code);
                return (
                  <button
                    key={w.code}
                    type="button"
                    className={active ? 'repeat-day-btn is-selected' : 'repeat-day-btn'}
                    aria-pressed={active}
                    onClick={() => toggleDay(w.code)}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor={`${idPrefix}-repeat-until`}>
              Repeat Until (End Date)
            </label>
            <DatePickerField
              id={`${idPrefix}-repeat-until`}
              value={until}
              onChange={onChangeUntil}
            />
          </div>
        </div>
      )}
    </div>
  );
}
