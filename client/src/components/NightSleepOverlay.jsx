import React, { useEffect, useRef, useState } from 'react';
import { formatClock } from '../utils';

const TAPS_REQUIRED = 5;
const TAP_WINDOW_MS = 3000;

export function NightSleepOverlay({ now, settings, paused = false, onWake }) {
  const style = settings?.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock';
  const timeStr = formatClock(now, settings?.timeFormat || '24h');
  const driftSlot = now.getMinutes() % 4;
  const [tapCount, setTapCount] = useState(0);
  const resetTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  function handleTap() {
    if (paused) return;
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    const next = tapCount + 1;
    if (next >= TAPS_REQUIRED) {
      setTapCount(0);
      onWake();
      return;
    }
    setTapCount(next);
    resetTimerRef.current = setTimeout(() => {
      setTapCount(0);
    }, TAP_WINDOW_MS);
  }

  const remaining = TAPS_REQUIRED - tapCount;

  if (paused) {
    return (
      <div
        className="night-overlay"
        role="dialog"
        aria-label="Display paused by hub admin"
      >
        <div className={`night-clock-wrap night-drift-${driftSlot}`}>
          <div className="night-clock">{timeStr}</div>
          <div className="night-hint">Display paused from Hub Admin</div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="night-overlay"
      role="dialog"
      aria-label="Overnight sleep mode — tap 5 times to wake"
      onClick={handleTap}
    >
      {style === 'dim-clock' ? (
        <div className={`night-clock-wrap night-drift-${driftSlot}`}>
          <div className="night-clock">{timeStr}</div>
          <div className="night-hint">
            {tapCount > 0
              ? `Tap ${remaining} more ${remaining === 1 ? 'time' : 'times'} to wake`
              : 'Night mode · Tap 5 times to wake'}
          </div>
        </div>
      ) : tapCount > 0 ? (
        <div className="night-wake-whisper">
          Tap {remaining} more {remaining === 1 ? 'time' : 'times'} to wake
        </div>
      ) : null}
    </div>
  );
}
