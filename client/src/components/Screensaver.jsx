import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  Calendar as CalendarIcon,
  ChevronRight,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Disc3,
  Home,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Lightbulb,
  Maximize2,
  Menu,
  Music,
  Palette,
  Pause,
  Play,
  Radio,
  SkipBack,
  SkipForward,
  Sun,
  Volume2,
  Wind,
} from 'lucide-react';
import { api } from '../api';
import {
  colorKeyFromHex,
  findSpotlightRoom,
  formatClock,
  formatEventTime,
  formatFullDate,
  formatShortDate,
  getEventDateKeys,
  isSafeLocalArtUrl,
  isSafePhotoUrl,
  parseEventDate,
  toDateKey,
} from '../utils';

const PHOTO_INTERVAL_MS = 20000;
const PHOTO_PAUSE_MS = 15 * 60 * 1000; // 15 minutes
const PLAYING_ROTATE_MS = 6000;

const AMBIENT_THEMES = [
  { id: 'stone', label: 'Warm Stone' },
  { id: 'slate', label: 'Deep Slate' },
  { id: 'sage', label: 'Soft Sage' },
];
const AMBIENT_THEME_KEY = 'familyHub.ambientTheme';

function readStoredAmbientTheme() {
  try {
    const saved = localStorage.getItem(AMBIENT_THEME_KEY);
    if (saved && AMBIENT_THEMES.some((t) => t.id === saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return null;
}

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

function WeatherGlyph({ code, size = 22, className = '' }) {
  const c = Number(code);
  if (c === 0 || c === 1) return <Sun size={size} className={className} />;
  if (c === 2) return <CloudSun size={size} className={className} />;
  if (c === 3) return <Cloud size={size} className={className} />;
  if (c === 45 || c === 48) return <CloudFog size={size} className={className} />;
  if (c >= 51 && c <= 57) return <CloudDrizzle size={size} className={className} />;
  if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) {
    return <CloudRain size={size} className={className} />;
  }
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) {
    return <CloudSnow size={size} className={className} />;
  }
  if (c >= 95) return <CloudLightning size={size} className={className} />;
  return <CloudSun size={size} className={className} />;
}

function buildTempWaveGeometry(points, width = 540, height = 104) {
  if (!points || points.length < 2) return null;
  const temps = points.map((p) => p.temp);
  const rawMin = Math.min(...temps);
  const rawMax = Math.max(...temps);
  const span = Math.max(3, rawMax - rawMin);
  const minVal = rawMin - span * 0.25;
  const maxVal = rawMax + span * 0.35;
  const padX = 26;
  const padTop = 24;
  const padBot = 26;
  const innerW = width - padX * 2;
  const innerH = height - padTop - padBot;

  const coords = points.map((pt, idx) => {
    const x = padX + (innerW * idx) / (points.length - 1);
    const norm = (pt.temp - minVal) / (maxVal - minVal || 1);
    const y = padTop + innerH * (1 - norm);
    return { x, y, ...pt };
  });

  let linePath = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i += 1) {
    const p0 = coords[Math.max(0, i - 1)];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[Math.min(coords.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    linePath += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }

  const baseY = height - padBot + 6;
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${coords[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;

  return { coords, linePath, areaPath, width, height };
}

function parseClockSeconds(str) {
  if (!str || typeof str !== 'string') return 0;
  const parts = str.trim().split(':').map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

export function Screensaver({
  now,
  settings,
  weather,
  events,
  members,
  sonosState,
  tapoState,
  allowedLights = [],
  photos = [],
  isParent = true,
  onWake,
  onOpenMusic,
  onOpenJukebox,
  onOpenRadio,
  onOpenLights,
  onOpenCalendar,
  onOpenCalendarEvent,
  onRefreshSonos,
  onRefreshTapo,
}) {
  const timeFormat = settings?.timeFormat || '24h';
  const defaultStyle = settings?.screensaverStyle === 'photos' ? 'photos' : 'ambient';
  const defaultTheme = AMBIENT_THEMES.some((t) => t.id === settings?.ambientTheme)
    ? settings.ambientTheme
    : 'stone';
  const [localStyleOverride, setLocalStyleOverride] = useState(null);
  const [localThemeOverride, setLocalThemeOverride] = useState(readStoredAmbientTheme);
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const [busyLightHost, setBusyLightHost] = useState(null);
  const [optimisticLightOn, setOptimisticLightOn] = useState({});
  const [transportBusy, setTransportBusy] = useState(false);

  const ambientTheme = localThemeOverride || defaultTheme;

  function handleSelectTheme(nextId, e) {
    if (e) e.stopPropagation();
    setLocalThemeOverride(nextId);
    setThemePickerOpen(false);
    try {
      localStorage.setItem(AMBIENT_THEME_KEY, nextId);
    } catch {
      // Ignore storage errors
    }
  }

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
      const roomMembers =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 0
          ? coord.memberNames
          : [coord.name];
      active.push({
        id: coord.id,
        label: roomMembers.length > 1 ? roomMembers.join(' + ') : coord.name,
        isPlaying: true,
        volume: coord.volume,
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

  const activePlaying =
    playingItems.length > 0 ? playingItems[playingIdx % playingItems.length] : null;

  const spotlightRoom = useMemo(() => {
    if (activePlaying) return activePlaying;
    const fallback = findSpotlightRoom(sonosState, settings?.defaultSonosRoom);
    if (!fallback) return null;
    const roomMembers =
      Array.isArray(fallback.memberNames) && fallback.memberNames.length > 0
        ? fallback.memberNames
        : [fallback.name];
    return {
      id: fallback.coordinatorId || fallback.id,
      label: roomMembers.length > 1 ? roomMembers.join(' + ') : fallback.name,
      isPlaying: fallback.transportState === 'PLAYING',
      volume: fallback.volume,
      track: fallback.track || {},
    };
  }, [activePlaying, sonosState, settings?.defaultSonosRoom]);

  const artUrl = isSafeLocalArtUrl(activePlaying?.track?.artProxyUrl)
    ? activePlaying.track.artProxyUrl
    : null;
  const dockArtUrl = isSafeLocalArtUrl(spotlightRoom?.track?.artProxyUrl)
    ? spotlightRoom.track.artProxyUrl
    : null;

  const safePhotos = useMemo(
    () => (photos || []).filter((p) => p && isSafePhotoUrl(p.url)),
    [photos]
  );
  const photosKey = useMemo(() => safePhotos.map((p) => p.url).join('|'), [safePhotos]);
  const hasPhotos = safePhotos.length > 0;

  const effectiveStyle =
    (localStyleOverride || defaultStyle) === 'photos' && hasPhotos ? 'photos' : 'ambient';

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
    const id = setInterval(updateRemaining, 15000);
    return () => clearInterval(id);
  }, [pausedUntilMs]);

  // Run photo deck whenever photos exist (powers BOTH Fullscreen Photo mode AND the Ambient Photo Square!)
  useEffect(() => {
    if (!hasPhotos) {
      orderRef.current = [];
      indexRef.current = 0;
      activeSlotRef.current = 'A';
      setSlots({ active: 'A', urlA: null, urlB: null });
      return undefined;
    }

    const urls = safePhotos.map((p) => p.url);
    const shuffled = shuffleUrls(urls);
    orderRef.current = shuffled;
    indexRef.current = 0;
    activeSlotRef.current = 'A';
    setSlots({ active: 'A', urlA: shuffled[0], urlB: null });
    return undefined;
  }, [hasPhotos, photosKey]);

  const advancePhoto = useCallback(() => {
    const order = orderRef.current;
    if (!order || order.length <= 1) return;

    let nextIdx = indexRef.current + 1;
    let nextOrder = order;
    if (nextIdx >= order.length) {
      nextOrder = shuffleUrls(order, order[indexRef.current]);
      orderRef.current = nextOrder;
      nextIdx = 0;
    }
    const nextUrl = nextOrder[nextIdx];
    indexRef.current = nextIdx;

    if (pendingImgRef.current) {
      pendingImgRef.current.onload = null;
      pendingImgRef.current.onerror = null;
    }

    const img = new Image();
    pendingImgRef.current = img;

    const commitSwap = () => {
      if (cancelledRef.current) return;
      const targetSlot = activeSlotRef.current === 'A' ? 'B' : 'A';
      activeSlotRef.current = targetSlot;
      setSlots((prev) =>
        targetSlot === 'A'
          ? { active: 'A', urlA: nextUrl, urlB: prev.urlB }
          : { active: 'B', urlA: prev.urlA, urlB: nextUrl }
      );
    };

    img.onload = commitSwap;
    img.onerror = commitSwap;
    img.src = nextUrl;
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    if (!hasPhotos || safePhotos.length <= 1) {
      return () => {
        cancelledRef.current = true;
      };
    }

    const id = setInterval(() => {
      if (document.hidden) return;
      if (pausedUntilRef.current > Date.now()) return;
      advancePhoto();
    }, PHOTO_INTERVAL_MS);

    return () => {
      cancelledRef.current = true;
      clearInterval(id);
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      if (pendingImgRef.current) {
        pendingImgRef.current.onload = null;
        pendingImgRef.current.onerror = null;
      }
    };
  }, [hasPhotos, safePhotos.length, advancePhoto]);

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

  useEffect(() => {
    setOptimisticLightOn({});
  }, [tapoState]);

  const quickLights = useMemo(() => {
    const rawDevices = Array.isArray(tapoState?.devices) ? tapoState.devices : [];
    const rawGroups = Array.isArray(tapoState?.groups) ? tapoState.groups : [];
    const byHost = new Map(rawDevices.map((d) => [d.host, d]));
    const byGroupId = new Map(rawGroups.map((g) => [String(g.id), g]));

    if (Array.isArray(allowedLights) && allowedLights.length > 0) {
      const items = [];
      for (const token of allowedLights) {
        if (typeof token !== 'string') continue;
        if (token.startsWith('group:')) {
          const g = byGroupId.get(token.slice(6));
          if (!g) continue;
          const memberDevs = (g.hosts || []).map((h) => byHost.get(h)).filter(Boolean);
          if (memberDevs.length === 0) continue;
          items.push({
            kind: 'group',
            key: token,
            label: g.name,
            hosts: memberDevs.map((d) => d.host),
            isOn: memberDevs.some((d) => Boolean(d.isOn)),
          });
        } else {
          const dev = byHost.get(token);
          if (!dev) continue;
          items.push({
            kind: 'device',
            key: dev.host,
            host: dev.host,
            label: dev.alias || dev.room || 'Light',
            isOn: Boolean(dev.isOn),
          });
        }
        if (items.length >= 5) break;
      }
      return items;
    }

    return rawDevices.slice(0, 4).map((dev) => ({
      kind: 'device',
      key: dev.host,
      host: dev.host,
      label: dev.alias || dev.room || 'Light',
      isOn: Boolean(dev.isOn),
    }));
  }, [tapoState, allowedLights]);

  async function handleQuickToggleLight(item, e) {
    e.stopPropagation();
    if (!item?.key || busyLightHost) return;
    const currentOn =
      optimisticLightOn[item.key] !== undefined ? optimisticLightOn[item.key] : Boolean(item.isOn);
    const nextOn = !currentOn;
    setOptimisticLightOn((prev) => ({ ...prev, [item.key]: nextOn }));
    setBusyLightHost(item.key);
    try {
      if (item.kind === 'group') {
        await api.tapoRoomPower(item.hosts, nextOn);
      } else {
        await api.tapoToggle(item.host);
      }
      if (onRefreshTapo) setTimeout(() => onRefreshTapo(), 350);
    } catch {
      setOptimisticLightOn((prev) => {
        const next = { ...prev };
        delete next[item.key];
        return next;
      });
    } finally {
      setBusyLightHost(null);
    }
  }

  async function handleQuickSonos(action, e) {
    e.stopPropagation();
    if (!spotlightRoom?.id || transportBusy) return;
    setTransportBusy(true);
    try {
      await api.sonosTransport(spotlightRoom.id, action);
      if (onRefreshSonos) setTimeout(() => onRefreshSonos(), 350);
    } catch {
      // Non-fatal
    } finally {
      setTransportBusy(false);
    }
  }

  // Upcoming events within the next 7 days (including ongoing multi-day events!)
  const todayKey = toDateKey(now);
  const upcomingList = useMemo(() => {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const sevenDaysAhead = now.getTime() + 7 * 24 * 60 * 60 * 1000;
    const list = [];
    for (const ev of events || []) {
      const dt = parseEventDate(ev.startTime);
      if (!dt) continue;
      const keys = getEventDateKeys(ev);
      const isOngoingToday = keys.includes(todayKey);
      const ts = dt.getTime();
      if (isOngoingToday) {
        const sortTs = ev.allDay ? startOfToday : Math.max(startOfToday, ts);
        list.push({ ev, dt: new Date(startOfToday), isOngoingToday: true, sortTs });
      } else if (ts >= startOfToday && ts <= sevenDaysAhead) {
        if (ev.allDay || ts >= now.getTime() - 15 * 60000) {
          list.push({ ev, dt, isOngoingToday: false, sortTs: ts });
        }
      }
    }
    list.sort((a, b) => a.sortTs - b.sortTs);
    return list;
  }, [events, now, todayKey]);

  const upcoming = upcomingList[0] || null;
  const memberMap = useMemo(() => new Map((members || []).map((m) => [m.id, m])), [members]);
  const nextMember = upcoming ? memberMap.get(upcoming.ev.memberId) : null;

  const wavePoints = useMemo(() => {
    const rawHourly = Array.isArray(weather?.hourly) ? weather.hourly : [];
    if (rawHourly.length >= 6) {
      const picked = [];
      for (let i = 0; i < rawHourly.length && picked.length < 6; i += 2) {
        picked.push({
          label: i === 0 ? 'Now' : rawHourly[i].hourLabel || `+${i}h`,
          temp: Number(rawHourly[i].temp),
        });
      }
      if (picked.length >= 4) return picked;
    }
    if (weather && typeof weather.temperature === 'number') {
      const base = weather.temperature;
      const hi = typeof weather.high === 'number' ? weather.high : base + 2;
      const lo = typeof weather.low === 'number' ? weather.low : base - 2;
      const curH = now.getHours();
      const offsets = [0, 2, 4, 6, 8, 10];
      const curve = [base, (base + hi) / 2, hi, (hi + base) / 2, (base + lo) / 2, lo];
      return offsets.map((off, idx) => ({
        label: idx === 0 ? 'Now' : `${String((curH + off) % 24).padStart(2, '0')}:00`,
        temp: Math.round(curve[idx]),
      }));
    }
    return [];
  }, [weather, now]);

  const waveGeom = useMemo(() => buildTempWaveGeometry(wavePoints), [wavePoints]);

  const dailyForecast = useMemo(() => {
    if (Array.isArray(weather?.daily) && weather.daily.length > 0) {
      return weather.daily.slice(0, 4);
    }
    return [];
  }, [weather]);

  // ---------------------------------------------------------------------------
  // Mode 1: Fullscreen Photo Slideshow Screensaver
  // ---------------------------------------------------------------------------
  if (effectiveStyle === 'photos' && hasPhotos) {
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
            <>
              <img
                key="ss-slot-a-bg"
                src={slots.urlA}
                alt=""
                className={
                  slots.active === 'A'
                    ? 'ss-photo-bg ss-photo-visible'
                    : 'ss-photo-bg ss-photo-hidden'
                }
              />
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
            </>
          )}
          {slots.urlB && (
            <>
              <img
                key="ss-slot-b-bg"
                src={slots.urlB}
                alt=""
                className={
                  slots.active === 'B'
                    ? 'ss-photo-bg ss-photo-visible'
                    : 'ss-photo-bg ss-photo-hidden'
                }
              />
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
            </>
          )}
        </div>

        <div className="ss-photo-controls">
          <button
            type="button"
            className="ss-ctrl-btn"
            onClick={(e) => {
              e.stopPropagation();
              setLocalStyleOverride('ambient');
            }}
            title="Switch to Ambient Home Dashboard"
          >
            <LayoutGrid size={16} />
            <span>Dashboard</span>
          </button>
          {safePhotos.length > 1 && (
            <>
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
                onClick={(e) => {
                  e.stopPropagation();
                  pausedUntilRef.current = 0;
                  setPausedUntilMs(0);
                  advancePhoto();
                }}
              >
                <SkipForward size={16} />
                <span>Next</span>
              </button>
            </>
          )}
        </div>

        <div className="ss-photo-scrim" aria-hidden="true" />

        <div className="ss-photo-hud">
          <div className="ss-photo-bottom-row">
            <div className="ss-photo-clock-block">
              <div className="ss-photo-clock">{formatClock(now, timeFormat)}</div>
              <div className="ss-photo-date">
                {formatFullDate(now)}
                {weather && typeof weather.temperature === 'number'
                  ? ` · ${Math.round(weather.temperature)}°${weather.unit === 'F' ? 'F' : 'C'} ${weather.condition || ''}`
                  : ''}
              </div>
            </div>

            <div className="ss-photo-widgets">
              {upcoming && (
                <button
                  type="button"
                  className="ss-glass-card ss-card-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onOpenCalendarEvent) onOpenCalendarEvent(upcoming.ev);
                    else if (onOpenCalendar) onOpenCalendar();
                    else onWake();
                  }}
                >
                  <div className="ss-kicker">Up Next</div>
                  <div className="ss-card-title">{upcoming.ev.title}</div>
                  <div className="ss-card-sub">
                    {upcoming.isOngoingToday ? 'Today' : formatShortDate(upcoming.dt)} ·{' '}
                    {formatEventTime(upcoming.ev, timeFormat)}
                    {nextMember ? ` · ${nextMember.name}` : ''}
                  </div>
                </button>
              )}

              {activePlaying && (
                <button
                  type="button"
                  className="ss-glass-card ss-card-btn"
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

  // ---------------------------------------------------------------------------
  // Mode 2: Architectural Frosted-Glass Ambient Home Dashboard (Slate / Stone / Sage)
  // ---------------------------------------------------------------------------
  const unitLabel = weather?.unit === 'F' ? 'F' : 'C';
  const trackDur = parseClockSeconds(spotlightRoom?.track?.duration);
  const trackPos = parseClockSeconds(spotlightRoom?.track?.position);
  const progressPct =
    trackDur > 0 ? Math.max(0, Math.min(100, Math.round((trackPos / trackDur) * 100))) : 0;
  const currentThemeLabel =
    AMBIENT_THEMES.find((t) => t.id === ambientTheme)?.label || 'Deep Slate';
  const isLightTheme = ambientTheme === 'stone';

  return (
    <div
      className={`screensaver screensaver-ambient-mode theme-${ambientTheme}`}
      role="button"
      tabIndex={0}
      aria-label="Ambient Home Dashboard. Tap anywhere to wake."
      onClick={onWake}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') onWake();
      }}
    >
      <div className="ss-amb-glow ss-amb-glow-1" aria-hidden="true" />
      <div className="ss-amb-glow ss-amb-glow-2" aria-hidden="true" />

      <div className="ss-amb-shell">
        {/* Slim Frosted Left Icon Rail */}
        <nav
          className="ss-amb-rail"
          aria-label="Quick Hub Shortcuts"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="ss-amb-rail-btn is-active"
            aria-label="Ambient Home Dashboard"
            onClick={onWake}
          >
            <Home size={20} />
          </button>
          <button
            type="button"
            className="ss-amb-rail-btn"
            aria-label="Open Calendar"
            onClick={() => (onOpenCalendar ? onOpenCalendar() : onWake())}
          >
            <CalendarIcon size={20} />
          </button>
          <button
            type="button"
            className="ss-amb-rail-btn"
            aria-label="Open Lights"
            onClick={() => (onOpenLights ? onOpenLights() : onWake())}
          >
            <Lightbulb size={20} />
          </button>
          <button
            type="button"
            className="ss-amb-rail-btn"
            aria-label="Open Jukebox"
            onClick={() => (onOpenJukebox ? onOpenJukebox() : onOpenMusic?.(spotlightRoom?.id))}
          >
            <Disc3 size={20} />
          </button>
          <button
            type="button"
            className="ss-amb-rail-btn"
            aria-label="Open Radio"
            onClick={() => (onOpenRadio ? onOpenRadio() : onWake())}
          >
            <Radio size={20} />
          </button>

          <div className="ss-amb-rail-spacer" />

          <div className="ss-amb-theme-anchor">
            <button
              type="button"
              className={themePickerOpen ? 'ss-amb-rail-btn is-active' : 'ss-amb-rail-btn'}
              aria-expanded={themePickerOpen}
              aria-label={`Choose dashboard palette (${currentThemeLabel})`}
              title={`Palette: ${currentThemeLabel}`}
              onClick={(e) => {
                e.stopPropagation();
                setThemePickerOpen((v) => !v);
              }}
            >
              <Palette size={18} />
            </button>

            {themePickerOpen && (
              <div
                className="ss-amb-theme-pop"
                role="group"
                aria-label="Ambient dashboard palette"
                onClick={(e) => e.stopPropagation()}
              >
                {AMBIENT_THEMES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={
                      ambientTheme === t.id ? 'ss-amb-theme-opt is-active' : 'ss-amb-theme-opt'
                    }
                    onClick={(e) => handleSelectTheme(t.id, e)}
                  >
                    <span className={`ss-amb-swatch is-${t.id}`} aria-hidden="true" />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {hasPhotos && (
            <button
              type="button"
              className="ss-amb-rail-btn"
              aria-label="Fullscreen Photo Slideshow"
              title="Fullscreen Photos"
              onClick={() => setLocalStyleOverride('photos')}
            >
              <ImageIcon size={18} />
            </button>
          )}
          <button
            type="button"
            className="ss-amb-rail-btn"
            aria-label="Wake full hub"
            title="Open Hub"
            onClick={onWake}
          >
            <Menu size={20} />
          </button>
        </nav>

        {/* Main Balanced Bento Canvas */}
        <div className="ss-amb-main">
          <div className="ss-amb-grid">
            {/* LEFT COLUMN: Hero Clock + Wave -> Upcoming (clickable!) -> Smart Lights */}
            <div className="ss-amb-col-left">
              <div className="ss-amb-card ss-amb-hero-card">
                <div className="ss-amb-hero-head">
                  <div>
                    <div className="ss-amb-clock">{formatClock(now, timeFormat)}</div>
                    <div className="ss-amb-date">{formatFullDate(now)}</div>
                  </div>
                  {weather && typeof weather.temperature === 'number' && (
                    <div className="ss-amb-hero-temp-pill">
                      <WeatherGlyph code={weather.weatherCode} size={17} />
                      <span>
                        {Math.round(weather.temperature)}°{unitLabel}
                      </span>
                      {typeof weather.high === 'number' && typeof weather.low === 'number' && (
                        <span className="ss-amb-hilo">
                          H:{weather.high}° L:{weather.low}°
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {waveGeom && (
                  <div className="ss-amb-wave-wrap" aria-label="Hourly temperature forecast">
                    <svg
                      viewBox={`0 0 ${waveGeom.width} ${waveGeom.height}`}
                      className="ss-amb-wave-svg"
                      preserveAspectRatio="none"
                    >
                      <defs>
                        <linearGradient id="ambWaveFill" x1="0" y1="0" x2="0" y2="1">
                          <stop
                            offset="0%"
                            stopColor={isLightTheme ? '#3b495e' : '#93c5fd'}
                            stopOpacity={isLightTheme ? '0.20' : '0.32'}
                          />
                          <stop
                            offset="100%"
                            stopColor={isLightTheme ? '#3b495e' : '#93c5fd'}
                            stopOpacity="0.01"
                          />
                        </linearGradient>
                      </defs>
                      <path d={waveGeom.areaPath} fill="url(#ambWaveFill)" />
                      <path
                        d={waveGeom.linePath}
                        fill="none"
                        stroke={isLightTheme ? 'rgba(34, 42, 56, 0.78)' : 'rgba(226, 238, 255, 0.92)'}
                        strokeWidth="2.5"
                        strokeLinecap="round"
                      />
                      {waveGeom.coords.map((pt, idx) => (
                        <g key={`${pt.label}-${idx}`}>
                          <circle
                            cx={pt.x}
                            cy={pt.y}
                            r={idx === 0 ? 4.4 : 3.1}
                            fill={isLightTheme ? '#1f2937' : '#ffffff'}
                            stroke={isLightTheme ? '#e8e4dc' : 'rgba(96, 165, 250, 0.85)'}
                            strokeWidth="1.8"
                          />
                          <text
                            x={pt.x}
                            y={pt.y - 10}
                            textAnchor="middle"
                            className="ss-amb-wave-temp"
                          >
                            {Math.round(pt.temp)}°
                          </text>
                          <text
                            x={pt.x}
                            y={waveGeom.height - 5}
                            textAnchor="middle"
                            className="ss-amb-wave-time"
                          >
                            {pt.label}
                          </text>
                        </g>
                      ))}
                    </svg>
                  </div>
                )}
              </div>

              {/* Upcoming Schedule Card (each row clicks straight into that calendar event!) */}
              <div
                className="ss-amb-card ss-amb-agenda-card"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="ss-amb-card-head ss-amb-card-head-btn"
                  onClick={() => (onOpenCalendar ? onOpenCalendar() : onWake())}
                >
                  <span className="ss-amb-card-title">Upcoming</span>
                  <span className="ss-amb-card-sub">
                    Next 7 days <ChevronRight size={13} />
                  </span>
                </button>

                {upcomingList.length === 0 ? (
                  <button
                    type="button"
                    className="ss-amb-agenda-empty"
                    onClick={() => (onOpenCalendar ? onOpenCalendar() : onWake())}
                  >
                    Clear week ahead · Tap to open Calendar
                  </button>
                ) : (
                  <div className="ss-amb-agenda-list">
                    {upcomingList.slice(0, 3).map(({ ev, dt, isOngoingToday }) => {
                      const mem = memberMap.get(ev.memberId);
                      const cKey = colorKeyFromHex(mem?.color);
                      return (
                        <button
                          key={`${ev.id}-${ev.startTime}`}
                          type="button"
                          className="ss-amb-agenda-row"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (onOpenCalendarEvent) onOpenCalendarEvent(ev);
                            else if (onOpenCalendar) onOpenCalendar();
                            else onWake();
                          }}
                        >
                          <span className={`ss-amb-agenda-dot swatch-${cKey}`} aria-hidden="true" />
                          <span className="ss-amb-agenda-title truncate">{ev.title}</span>
                          <span className="ss-amb-agenda-time">
                            {isOngoingToday ? 'Today' : formatShortDate(dt).replace(/,\s*/, ' ')}
                            {!ev.allDay
                              ? ` · ${formatEventTime(ev, timeFormat).split(' – ')[0]}`
                              : ''}
                          </span>
                          <ChevronRight size={14} className="ss-amb-agenda-chev" aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Quick Interactive Smart Lights Strip */}
              <div
                className="ss-amb-card ss-amb-lights-card"
                onClick={(e) => e.stopPropagation()}
              >
                {quickLights.length > 0 ? (
                  <div className="ss-amb-light-row">
                    {quickLights.map((item) => {
                      const isOn =
                        optimisticLightOn[item.key] !== undefined
                          ? optimisticLightOn[item.key]
                          : Boolean(item.isOn);
                      const isBusy = busyLightHost === item.key;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          disabled={isBusy}
                          className={isOn ? 'ss-amb-light-btn is-on' : 'ss-amb-light-btn'}
                          aria-pressed={isOn}
                          onClick={(e) => handleQuickToggleLight(item, e)}
                        >
                          <span className="ss-amb-light-circle">
                            {item.kind === 'group' ? <Layers size={20} /> : <Lightbulb size={20} />}
                          </span>
                          <span className="ss-amb-light-label truncate">{item.label}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="ss-amb-light-btn is-more"
                      aria-label="Open All Lights"
                      title="Open All Lights"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onOpenLights) onOpenLights();
                        else onWake();
                      }}
                    >
                      <span className="ss-amb-light-circle">
                        <ChevronRight size={20} />
                      </span>
                      <span className="ss-amb-light-label truncate">All Lights</span>
                    </button>
                  </div>
                ) : (
                  <div className="ss-amb-light-row">
                    <button
                      type="button"
                      className="ss-amb-light-btn"
                      onClick={() => (onOpenCalendar ? onOpenCalendar() : onWake())}
                    >
                      <span className="ss-amb-light-circle">
                        <CalendarIcon size={20} />
                      </span>
                      <span className="ss-amb-light-label">Calendar</span>
                    </button>
                    <button
                      type="button"
                      className="ss-amb-light-btn"
                      onClick={() => (onOpenJukebox ? onOpenJukebox() : onWake())}
                    >
                      <span className="ss-amb-light-circle">
                        <Disc3 size={20} />
                      </span>
                      <span className="ss-amb-light-label">Jukebox</span>
                    </button>
                    <button
                      type="button"
                      className="ss-amb-light-btn"
                      onClick={() => (onOpenRadio ? onOpenRadio() : onWake())}
                    >
                      <span className="ss-amb-light-circle">
                        <Radio size={20} />
                      </span>
                      <span className="ss-amb-light-label">Radio</span>
                    </button>
                    <button
                      type="button"
                      className="ss-amb-light-btn"
                      onClick={() => (onOpenLights ? onOpenLights() : onWake())}
                    >
                      <span className="ss-amb-light-circle">
                        <Lightbulb size={20} />
                      </span>
                      <span className="ss-amb-light-label">Lights</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: Compact Weather + Big Family Photo Square */}
            <div className="ss-amb-col-right">
              <div className="ss-amb-card ss-amb-weather-card">
                <div className="ss-amb-weather-top">
                  <div className="ss-amb-weather-icon-badge">
                    <WeatherGlyph code={weather?.weatherCode} size={24} />
                  </div>
                  <div className="ss-amb-weather-meta">
                    <div className="ss-amb-weather-loc">
                      {weather?.label || 'Home'}
                      {weather && typeof weather.temperature === 'number'
                        ? ` · ${Math.round(weather.temperature)}°${unitLabel}`
                        : ''}
                    </div>
                    <div className="ss-amb-weather-cond">
                      {weather?.condition || 'Local weather'}
                      {typeof weather?.windSpeed === 'number' ? (
                        <span className="ss-amb-wind">
                          {' '}
                          · <Wind size={12} /> {weather.windSpeed} km/h
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                {dailyForecast.length > 0 && (
                  <div className="ss-amb-forecast-row">
                    {dailyForecast.map((day) => (
                      <div key={day.date || day.dayLabel} className="ss-amb-fc-tile">
                        <div className="ss-amb-fc-day">{day.dayLabel}</div>
                        <WeatherGlyph code={day.weatherCode} size={18} className="ss-amb-fc-ico" />
                        <div className="ss-amb-fc-temps">
                          <span className="ss-amb-fc-hi">
                            {typeof day.high === 'number' ? `${day.high}°` : '--'}
                          </span>
                          <span className="ss-amb-fc-lo">
                            {typeof day.low === 'number' ? `${day.low}°` : ''}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Family Photo Square Card */}
              <div
                className="ss-amb-card ss-amb-photo-card"
                onClick={(e) => {
                  e.stopPropagation();
                  if (hasPhotos) {
                    setLocalStyleOverride('photos');
                  } else {
                    onWake();
                  }
                }}
              >
                {hasPhotos ? (
                  <>
                    <div className="ss-amb-photo-stage">
                      {slots.urlA && (
                        <>
                          <img
                            key="amb-photo-a-bg"
                            src={slots.urlA}
                            alt=""
                            aria-hidden="true"
                            className={
                              slots.active === 'A'
                                ? 'ss-amb-photo-bg is-visible'
                                : 'ss-amb-photo-bg'
                            }
                          />
                          <img
                            key="amb-photo-a"
                            src={slots.urlA}
                            alt="Family photo"
                            className={
                              slots.active === 'A'
                                ? 'ss-amb-photo-img is-visible'
                                : 'ss-amb-photo-img'
                            }
                          />
                        </>
                      )}
                      {slots.urlB && (
                        <>
                          <img
                            key="amb-photo-b-bg"
                            src={slots.urlB}
                            alt=""
                            aria-hidden="true"
                            className={
                              slots.active === 'B'
                                ? 'ss-amb-photo-bg is-visible'
                                : 'ss-amb-photo-bg'
                            }
                          />
                          <img
                            key="amb-photo-b"
                            src={slots.urlB}
                            alt="Family photo"
                            className={
                              slots.active === 'B'
                                ? 'ss-amb-photo-img is-visible'
                                : 'ss-amb-photo-img'
                            }
                          />
                        </>
                      )}
                    </div>
                    <div className="ss-amb-photo-scrim" aria-hidden="true" />
                    <div className="ss-amb-photo-overlay">
                      <span className="ss-amb-photo-badge">
                        <ImageIcon size={12} />
                        <span>Photos</span>
                      </span>
                      <div className="ss-amb-photo-actions">
                        {safePhotos.length > 1 && (
                          <button
                            type="button"
                            className="ss-amb-photo-mini-btn"
                            aria-label="Next photo"
                            title="Next photo"
                            onClick={(e) => {
                              e.stopPropagation();
                              advancePhoto();
                            }}
                          >
                            <SkipForward size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="ss-amb-photo-mini-btn"
                          aria-label="Expand photos fullscreen"
                          title="Fullscreen photos"
                          onClick={(e) => {
                            e.stopPropagation();
                            setLocalStyleOverride('photos');
                          }}
                        >
                          <Maximize2 size={13} />
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="ss-amb-photo-empty">
                    <div className="ss-amb-photo-empty-ico">
                      <ImageIcon size={28} />
                    </div>
                    <div className="ss-amb-photo-empty-title">Family Photos</div>
                    <div className="ss-amb-photo-empty-sub">
                      {isParent
                        ? 'Connect a Google Photos album or upload snaps in Settings'
                        : 'Add family photos from your phone in Settings'}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* BOTTOM FROSTED NOW PLAYING BAR */}
          <div
            className="ss-amb-card ss-amb-player-bar"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="ss-amb-player-info"
              onClick={() => {
                if (spotlightRoom?.track?.isRadio && onOpenRadio) {
                  onOpenRadio();
                } else if (onOpenJukebox) {
                  onOpenJukebox(spotlightRoom?.id);
                } else if (onOpenMusic) {
                  onOpenMusic(spotlightRoom?.id);
                } else {
                  onWake();
                }
              }}
            >
              <div className="ss-amb-art">
                {dockArtUrl ? (
                  <img src={dockArtUrl} alt="" />
                ) : spotlightRoom?.track?.isRadio ? (
                  <Radio size={20} />
                ) : (
                  <Music size={20} />
                )}
              </div>
              <div className="ss-amb-track-meta">
                <div className="ss-amb-track-title truncate">
                  {spotlightRoom?.track?.title ||
                    spotlightRoom?.track?.stationName ||
                    'Tap to spin a record'}
                </div>
                <div className="ss-amb-track-sub truncate">
                  {spotlightRoom?.label ? `${spotlightRoom.label}` : 'Sonos'}
                  {spotlightRoom?.track?.artist ? ` · ${spotlightRoom.track.artist}` : ''}
                  {!spotlightRoom?.track?.artist && spotlightRoom?.isPlaying ? ' · Playing' : ''}
                </div>
              </div>
            </button>

            <div className="ss-amb-transport">
              <button
                type="button"
                className="ss-amb-tbtn"
                disabled={!spotlightRoom || transportBusy}
                aria-label="Previous track"
                onClick={(e) => handleQuickSonos('previous', e)}
              >
                <SkipBack size={18} />
              </button>
              <button
                type="button"
                className="ss-amb-tbtn is-primary"
                disabled={!spotlightRoom || transportBusy}
                aria-label={spotlightRoom?.isPlaying ? 'Pause' : 'Play'}
                onClick={(e) => handleQuickSonos('toggle', e)}
              >
                {spotlightRoom?.isPlaying ? <Pause size={20} /> : <Play size={20} />}
              </button>
              <button
                type="button"
                className="ss-amb-tbtn"
                disabled={!spotlightRoom || transportBusy}
                aria-label="Next track"
                onClick={(e) => handleQuickSonos('next', e)}
              >
                <SkipForward size={18} />
              </button>
            </div>

            <div className="ss-amb-player-right">
              {typeof spotlightRoom?.volume === 'number' && (
                <div className="ss-amb-vol">
                  <Volume2 size={15} />
                  <span>{spotlightRoom.volume}%</span>
                </div>
              )}
              <div className="ss-amb-progress-track" aria-hidden="true">
                <div
                  className="ss-amb-progress-fill"
                  style={{
                    width: `${spotlightRoom?.isPlaying ? Math.max(8, progressPct) : progressPct}%`,
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
