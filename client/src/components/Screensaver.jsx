import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, Music, Pause, Play, SkipForward } from 'lucide-react';
import {
  formatClock,
  formatEventTime,
  formatFullDate,
  formatShortDate,
  isSafeLocalArtUrl,
  isSafePhotoUrl,
  parseEventDate,
} from '../utils';

const PHOTO_INTERVAL_MS = 20000;
const PHOTO_PAUSE_MS = 15 * 60 * 1000; // 15 minutes
const PLAYING_ROTATE_MS = 6000;

function shuffleUrls(urls, avoidFirst = null) {
  const arr = [...urls];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  if (avoidFirst && arr.length > 1 && arr[0] === avoidFirst) {
    [arr[0], arr[1]] = [arr[1], arr[0]];
  }
  return arr;
}

export function Screensaver({
  now,
  settings,
  weather,
  events,
  members,
  sonosState,
  photos = [],
  isParent = true,
  onWake,
  onOpenMusic,
  onOpenCalendar,
}) {
  const timeFormat = settings?.timeFormat || '12h';

  // Deduplicated list of actively PLAYING Sonos rooms / groups
  const playingItems = useMemo(() => {
    const rooms = sonosState?.rooms || [];
    const seenCoords = new Set();
    const active = [];
    for (const r of rooms) {
      if (r.transportState !== 'PLAYING') continue;
      const coordId = r.coordinatorId || r.id;
      if (seenCoords.has(coordId)) continue;
      seenCoords.add(coordId);
      const coord = rooms.find((x) => x.id === coordId) || r;
      const members =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 0
          ? coord.memberNames
          : [coord.name];
      active.push({
        id: coord.id,
        label: members.length > 1 ? members.join(' + ') : coord.name,
        track: coord.track || {},
      });
    }
    return active;
  }, [sonosState]);

  const [playingIdx, setPlayingIdx] = useState(0);

  useEffect(() => {
    setPlayingIdx((prev) => (playingItems.length > 0 ? prev % playingItems.length : 0));
    if (playingItems.length <= 1) return undefined;
    const id = setInterval(() => {
      if (!document.hidden) {
        setPlayingIdx((prev) => (prev + 1) % playingItems.length);
      }
    }, PLAYING_ROTATE_MS);
    return () => clearInterval(id);
  }, [playingItems.length]);

  const activePlaying = playingItems.length > 0 ? playingItems[playingIdx % playingItems.length] : null;
  const artUrl = isSafeLocalArtUrl(activePlaying?.track?.artProxyUrl)
    ? activePlaying.track.artProxyUrl
    : null;

  const safePhotos = useMemo(
    () => (photos || []).filter((p) => p && isSafePhotoUrl(p.url)),
    [photos]
  );
  const photosKey = useMemo(() => safePhotos.map((p) => p.url).join('|'), [safePhotos]);
  const hasPhotos = safePhotos.length > 0;

  const [slots, setSlots] = useState(() => ({
    active: 'A',
    urlA: safePhotos[0]?.url || null,
    urlB: null,
  }));
  const [pausedUntilMs, setPausedUntilMs] = useState(0);
  const [pauseMinutesLeft, setPauseMinutesLeft] = useState(0);

  const orderRef = useRef([]);
  const indexRef = useRef(0);
  const activeSlotRef = useRef('A');
  const pendingImgRef = useRef(null);
  const swapTimerRef = useRef(null);
  const pausedUntilRef = useRef(0);
  const cancelledRef = useRef(false);

  const isPhotoPaused = pausedUntilMs > Date.now();

  useEffect(() => {
    pausedUntilRef.current = pausedUntilMs;
    if (!pausedUntilMs || pausedUntilMs <= Date.now()) {
      setPauseMinutesLeft(0);
      return undefined;
    }
    const updateRemaining = () => {
      const diff = pausedUntilMs - Date.now();
      if (diff <= 0) {
        pausedUntilRef.current = 0;
        setPausedUntilMs(0);
        setPauseMinutesLeft(0);
      } else {
        setPauseMinutesLeft(Math.max(1, Math.ceil(diff / 60000)));
      }
    };
    updateRemaining();
    const id = setInterval(updateRemaining, 10000);
    return () => clearInterval(id);
  }, [pausedUntilMs]);

  const advancePhoto = useCallback((manual = false) => {
    if (cancelledRef.current) return;
    if (!manual && (document.hidden || pausedUntilRef.current > Date.now())) return;
    const list = orderRef.current;
    if (list.length <= 1) return;

    let nextIdx = indexRef.current + 1;
    if (nextIdx >= list.length) {
      const currentUrl = list[indexRef.current];
      orderRef.current = shuffleUrls(list, currentUrl);
      nextIdx = 0;
    }
    indexRef.current = nextIdx;
    const nextUrl = orderRef.current[nextIdx];

    if (pendingImgRef.current) {
      pendingImgRef.current.onload = null;
      pendingImgRef.current.onerror = null;
    }

    const preloader = new Image();
    pendingImgRef.current = preloader;

    preloader.onload = () => {
      if (cancelledRef.current) return;
      const nextSlot = activeSlotRef.current === 'A' ? 'B' : 'A';
      setSlots((prev) =>
        nextSlot === 'B' ? { ...prev, urlB: nextUrl } : { ...prev, urlA: nextUrl }
      );
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      swapTimerRef.current = setTimeout(() => {
        if (cancelledRef.current) return;
        activeSlotRef.current = nextSlot;
        setSlots((prev) => ({ ...prev, active: nextSlot }));
      }, 50);
    };

    preloader.onerror = () => {
      // Leave current photo visible; next interval will advance
    };

    preloader.src = nextUrl;
  }, []);

  useEffect(() => {
    cancelledRef.current = false;

    if (pendingImgRef.current) {
      pendingImgRef.current.onload = null;
      pendingImgRef.current.onerror = null;
      pendingImgRef.current = null;
    }
    if (swapTimerRef.current) {
      clearTimeout(swapTimerRef.current);
      swapTimerRef.current = null;
    }

    if (!photosKey) {
      orderRef.current = [];
      indexRef.current = 0;
      activeSlotRef.current = 'A';
      setSlots({ active: 'A', urlA: null, urlB: null });
      return undefined;
    }

    const urls = shuffleUrls(photosKey.split('|'));
    orderRef.current = urls;
    indexRef.current = 0;
    activeSlotRef.current = 'A';
    setSlots({ active: 'A', urlA: urls[0], urlB: null });

    if (urls.length <= 1) {
      return undefined;
    }

    const intervalId = setInterval(() => advancePhoto(false), PHOTO_INTERVAL_MS);

    return () => {
      cancelledRef.current = true;
      clearInterval(intervalId);
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      if (pendingImgRef.current) {
        pendingImgRef.current.onload = null;
        pendingImgRef.current.onerror = null;
        pendingImgRef.current = null;
      }
    };
  }, [photosKey, advancePhoto]);

  function handleNextPhotoClick(e) {
    e.stopPropagation();
    pausedUntilRef.current = 0;
    setPausedUntilMs(0);
    advancePhoto(true);
  }

  function handleTogglePausePhoto(e) {
    e.stopPropagation();
    if (pausedUntilRef.current > Date.now()) {
      pausedUntilRef.current = 0;
      setPausedUntilMs(0);
    } else {
      const target = Date.now() + PHOTO_PAUSE_MS;
      pausedUntilRef.current = target;
      setPausedUntilMs(target);
    }
  }

  // Find next upcoming event within the next 7 days (including today's all-day events)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAhead = now.getTime() + 7 * 24 * 60 * 60 * 1000;
  const upcoming = (events || [])
    .map((ev) => ({ ev, dt: parseEventDate(ev.startTime) }))
    .filter(({ ev, dt }) => {
      if (!dt) return false;
      const ts = dt.getTime();
      if (ts > sevenDaysAhead) return false;
      return ev.allDay ? ts >= startOfToday : ts >= now.getTime() - 15 * 60000;
    })
    .sort((a, b) => a.dt.getTime() - b.dt.getTime())[0];

  const memberMap = new Map((members || []).map((m) => [m.id, m]));
  const nextMember = upcoming ? memberMap.get(upcoming.ev.memberId) : null;

  if (hasPhotos) {
    return (
      <div
        className="screensaver screensaver-photo-mode"
        role="button"
        tabIndex={0}
        aria-label="Ambient photo screensaver. Tap anywhere to wake."
        onClick={onWake}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') onWake();
        }}
      >
        <div className="ss-photo-stage" aria-hidden="true">
          {slots.urlA && (
            <img
              key="ss-slot-a"
              src={slots.urlA}
              alt=""
              className={
                slots.active === 'A'
                  ? 'ss-photo ss-photo-visible'
                  : 'ss-photo ss-photo-hidden'
              }
            />
          )}
          {slots.urlB && (
            <img
              key="ss-slot-b"
              src={slots.urlB}
              alt=""
              className={
                slots.active === 'B'
                  ? 'ss-photo ss-photo-visible'
                  : 'ss-photo ss-photo-hidden'
              }
            />
          )}
        </div>

        {safePhotos.length > 1 && (
          <div className="ss-photo-controls">
            <button
              type="button"
              className={isPhotoPaused ? 'ss-ctrl-btn is-active' : 'ss-ctrl-btn'}
              aria-pressed={isPhotoPaused}
              onClick={handleTogglePausePhoto}
            >
              {isPhotoPaused ? <Play size={16} /> : <Pause size={16} />}
              <span>
                {isPhotoPaused ? `Paused · ${pauseMinutesLeft}m` : 'Pause 15m'}
              </span>
            </button>
            <button
              type="button"
              className="ss-ctrl-btn"
              onClick={handleNextPhotoClick}
            >
              <SkipForward size={16} />
              <span>Next Photo</span>
            </button>
          </div>
        )}

        <div className="ss-scrim">
          <div className="ss-overlay-row">
            <div className="ss-overlay-clock-block">
              <div className="ss-clock ss-clock-photo">{formatClock(now, timeFormat)}</div>
              <div className="ss-date-weather-row">
                <span className="ss-date-photo">{formatFullDate(now)}</span>
                {weather && typeof weather.temperature === 'number' && (
                  <span className="ss-weather-inline">
                    · {Math.round(weather.temperature)}°{weather.unit === 'F' ? 'F' : 'C'}
                    {weather.condition ? ` ${weather.condition}` : ''}
                  </span>
                )}
              </div>
            </div>

            <div className="ss-overlay-cards">
              <button
                type="button"
                className="ss-card ss-card-photo ss-card-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onOpenCalendar) onOpenCalendar();
                  else onWake();
                }}
              >
                <div className="ss-kicker">Up Next</div>
                {upcoming ? (
                  <>
                    <div className="ss-card-title truncate">{upcoming.ev.title}</div>
                    <div className="ss-card-sub truncate">
                      {formatShortDate(upcoming.dt)} · {formatEventTime(upcoming.ev, timeFormat)}
                      {nextMember ? ` · ${nextMember.name}` : ''}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="ss-card-title">Clear week ahead</div>
                    <div className="ss-card-sub">Nothing in the next 7 days</div>
                  </>
                )}
              </button>

              {activePlaying && (
                <button
                  type="button"
                  className="ss-card ss-card-photo ss-card-btn"
                  aria-label={`Open music controls for ${activePlaying.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onOpenMusic) onOpenMusic(activePlaying.id);
                    else onWake();
                  }}
                >
                  <div className="ss-kicker">
                    <AudioLines size={13} />{' '}
                    {activePlaying.label} · Now Playing
                    {playingItems.length > 1
                      ? ` (${(playingIdx % playingItems.length) + 1}/${playingItems.length})`
                      : ''}
                  </div>
                  <div className="ss-sonos-row">
                    <div className="ss-art">
                      {artUrl ? <img src={artUrl} alt="" /> : <Music size={24} />}
                    </div>
                    <div className="sonos-pill-text">
                      <div className="ss-card-title truncate">
                        {activePlaying.track?.title || 'Playing'}
                      </div>
                      <div className="ss-card-sub truncate">
                        {activePlaying.track?.artist ||
                          activePlaying.track?.album ||
                          activePlaying.track?.source ||
                          'Sonos'}
                      </div>
                    </div>
                  </div>
                </button>
              )}
            </div>
          </div>

          <div className="ss-hint ss-hint-photo">Tap anywhere to wake</div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="screensaver"
      role="button"
      tabIndex={0}
      aria-label="Ambient screensaver. Tap anywhere to wake."
      onClick={onWake}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') onWake();
      }}
    >
      <div className="ss-top">
        <div>
          <div className="ss-clock">{formatClock(now, timeFormat)}</div>
          <div className="ss-date">{formatFullDate(now)}</div>
        </div>

        {weather && typeof weather.temperature === 'number' && (
          <div className="ss-weather">
            <div className="ss-temp">
              {Math.round(weather.temperature)}°{weather.unit === 'F' ? 'F' : 'C'}
            </div>
            <div className="ss-cond">
              {weather.condition}
              {weather.label ? ` · ${weather.label}` : ''}
            </div>
          </div>
        )}
      </div>

      <div>
        <div className="ss-bottom">
          <button
            type="button"
            className="ss-card ss-card-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (onOpenCalendar) onOpenCalendar();
              else onWake();
            }}
          >
            <div className="ss-kicker">Up Next</div>
            {upcoming ? (
              <>
                <div className="ss-card-title">{upcoming.ev.title}</div>
                <div className="ss-card-sub">
                  {formatShortDate(upcoming.dt)} · {formatEventTime(upcoming.ev, timeFormat)}
                  {nextMember ? ` · ${nextMember.name}` : ''}
                </div>
              </>
            ) : (
              <>
                <div className="ss-card-title">Clear week ahead</div>
                <div className="ss-card-sub">No events in the next 7 days</div>
              </>
            )}
          </button>

          {activePlaying && (
            <button
              type="button"
              className="ss-card ss-card-btn"
              aria-label={`Open music controls for ${activePlaying.label}`}
              onClick={(e) => {
                e.stopPropagation();
                if (onOpenMusic) onOpenMusic(activePlaying.id);
                else onWake();
              }}
            >
              <div className="ss-kicker">
                <AudioLines size={13} />{' '}
                {activePlaying.label} · Now Playing
                {playingItems.length > 1
                  ? ` (${(playingIdx % playingItems.length) + 1}/${playingItems.length})`
                  : ''}
              </div>
              <div className="ss-sonos-row">
                <div className="ss-art">
                  {artUrl ? <img src={artUrl} alt="" /> : <Music size={26} />}
                </div>
                <div className="sonos-pill-text">
                  <div className="ss-card-title truncate">
                    {activePlaying.track?.title || 'Playing'}
                  </div>
                  <div className="ss-card-sub truncate">
                    {activePlaying.track?.artist ||
                      activePlaying.track?.album ||
                      activePlaying.track?.source ||
                      'Sonos'}
                  </div>
                </div>
              </div>
            </button>
          )}
        </div>

        <div className="ss-hint">
          {isParent
            ? 'Add a Google Photos album in Settings to show family photos · Tap anywhere to wake'
            : 'Add a Google Photos album from your phone · Tap anywhere to wake'}
        </div>
      </div>
    </div>
  );
}
