import React, { useMemo, useState } from 'react';
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight, Clock, X } from 'lucide-react';
import { DAY_NAMES_SHORT, toDateKey } from '../utils';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const HOURS_ORDER = [
  '07', '08', '09', '10', '11', '12',
  '13', '14', '15', '16', '17', '18',
  '19', '20', '21', '22', '23', '00',
  '01', '02', '03', '04', '05', '06',
];

const MINUTES_LIST = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'];

function parseDateKeyLocal(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function formatReadableDate(key) {
  const d = parseDateKeyLocal(key);
  if (!d) return 'Select date';
  return d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function buildMonthCells(year, month) {
  const first = new Date(year, month, 1);
  // Monday-first offset (Mon=0..Sun=6)
  const startOffset = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];

  for (let i = 0; i < startOffset; i += 1) {
    cells.push(null);
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const d = new Date(year, month, day);
    cells.push({ day, key: toDateKey(d) });
  }
  return cells;
}

export function DatePickerField({
  id,
  value,
  onChange,
  optional = false,
  placeholder = 'Select date',
}) {
  const [open, setOpen] = useState(false);
  const initialDate = parseDateKeyLocal(value) || new Date();
  const [viewYear, setViewYear] = useState(initialDate.getFullYear());
  const [viewMonth, setViewMonth] = useState(initialDate.getMonth());

  const todayKey = toDateKey(new Date());
  const tomorrowKey = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return toDateKey(d);
  }, []);

  const cells = useMemo(() => buildMonthCells(viewYear, viewMonth), [viewYear, viewMonth]);

  function openPicker() {
    const base = parseDateKeyLocal(value) || new Date();
    setViewYear(base.getFullYear());
    setViewMonth(base.getMonth());
    setOpen((v) => !v);
  }

  function shiftMonth(delta) {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  }

  function selectDate(key) {
    onChange(key);
    setOpen(false);
  }

  return (
    <div className="custom-picker-wrap">
      <div className="custom-picker-trigger-row">
        <button
          id={id}
          type="button"
          className={open ? 'input custom-picker-trigger is-open' : 'input custom-picker-trigger'}
          aria-expanded={open}
          onClick={openPicker}
        >
          <CalendarIcon size={17} />
          <span className={value ? '' : 'muted'}>
            {value ? formatReadableDate(value) : placeholder}
          </span>
        </button>
        {optional && value && (
          <button
            type="button"
            className="btn btn-subtle btn-icon"
            aria-label="Clear date"
            onClick={() => {
              onChange('');
              setOpen(false);
            }}
          >
            <X size={16} />
          </button>
        )}
      </div>

      {open && (
        <div className="custom-picker-panel" role="dialog" aria-label="Choose date">
          <div className="custom-picker-quick">
            <button
              type="button"
              className={value === todayKey ? 'custom-chip active' : 'custom-chip'}
              onClick={() => selectDate(todayKey)}
            >
              Today
            </button>
            <button
              type="button"
              className={value === tomorrowKey ? 'custom-chip active' : 'custom-chip'}
              onClick={() => selectDate(tomorrowKey)}
            >
              Tomorrow
            </button>
          </div>

          <div className="custom-cal-nav">
            <button
              type="button"
              className="btn btn-subtle btn-icon"
              aria-label="Previous month"
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <div className="custom-cal-month">
              {MONTH_NAMES[viewMonth]} {viewYear}
            </div>
            <button
              type="button"
              className="btn btn-subtle btn-icon"
              aria-label="Next month"
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight size={18} />
            </button>
          </div>

          <div className="custom-cal-weekdays">
            {DAY_NAMES_SHORT.map((d) => (
              <div key={d} className="custom-cal-weekday">
                {d}
              </div>
            ))}
          </div>

          <div className="custom-cal-grid">
            {cells.map((cell, idx) =>
              cell ? (
                <button
                  key={cell.key}
                  type="button"
                  className={
                    cell.key === value
                      ? 'custom-cal-day is-selected'
                      : cell.key === todayKey
                        ? 'custom-cal-day is-today'
                        : 'custom-cal-day'
                  }
                  onClick={() => selectDate(cell.key)}
                >
                  {cell.day}
                </button>
              ) : (
                <span key={`empty-${idx}`} className="custom-cal-empty" />
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function TimePickerField({ id, value = '09:00', onChange }) {
  const [open, setOpen] = useState(false);

  const [curHour, curMin] = useMemo(() => {
    const m = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (m) return [m[1], m[2]];
    return ['09', '00'];
  }, [value]);

  function setHour(h) {
    onChange(`${h}:${curMin}`);
  }

  function setMin(m) {
    onChange(`${curHour}:${m}`);
    setOpen(false);
  }

  return (
    <div className="custom-picker-wrap">
      <button
        id={id}
        type="button"
        className={open ? 'input custom-picker-trigger is-open' : 'input custom-picker-trigger'}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Clock size={17} />
        <span>{`${curHour}:${curMin}`}</span>
      </button>

      {open && (
        <div className="custom-picker-panel" role="dialog" aria-label="Choose time">
          <div className="custom-time-section">
            <div className="custom-time-label">Hour</div>
            <div className="custom-time-grid">
              {HOURS_ORDER.map((h) => (
                <button
                  key={h}
                  type="button"
                  className={curHour === h ? 'custom-time-btn is-selected' : 'custom-time-btn'}
                  onClick={() => setHour(h)}
                >
                  {h}
                </button>
              ))}
            </div>
          </div>

          <div className="custom-time-section">
            <div className="custom-time-label">Minutes</div>
            <div className="custom-time-grid">
              {MINUTES_LIST.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={curMin === m ? 'custom-time-btn is-selected' : 'custom-time-btn'}
                  onClick={() => setMin(m)}
                >
                  :{m}
                </button>
              ))}
            </div>
          </div>

          <div className="custom-picker-done-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setOpen(false)}
            >
              Done ({curHour}:{curMin})
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
