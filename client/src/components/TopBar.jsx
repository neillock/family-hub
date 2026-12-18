import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  Disc3,
  ListMusic,
  Moon,
  Music,
  Pause,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Sun,
  Volume1,
  Volume2,
} from 'lucide-react';
import { findSpotlightRoom, formatClock, formatShortDate, isSafeLocalArtUrl } from '../utils';

const PLAYING_ROTATE_MS = 6000;
const INTERACTION_HOLD_MS = 8000;

function WeatherIcon({ code, isDay }) {
  if (code === undefined || code === null) return <Sun size={18} />;
  if (code === 0) return isDay === false ? <Moon size={18} /> : <Sun size={18} />;
  if (code <= 3) return <Cloud size={18} />;
  if (code === 45 || code === 48) return <CloudFog size={18} />;
  if (code >= 51 && code <= 57) return <CloudDrizzle size={18} />;
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return <CloudRain size={18} />;
  if (code >= 71 && code <= 77) return <CloudSnow size={18} />;
  if (code >= 95) return <CloudLightning size={18} />;
  return <Cloud size={18} />;
}

export function TopBar({
  now,
  settings,
  weather,
  sonosState,
  isParent = true,
  onOpenSonos,
  onOpenNextUp,
  onOpenJukebox,
  onSonosTogglePlay,
  onSonosVolumeDelta,
  onQuickAdd,
  onOpenQr,
  onStartScreensaver,
}) {
  const timeStr = formatClock(now, settings?.timeFormat || '12h');
  const dateStr = formatShortDate(now);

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
      const memberNames =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 0
          ? coord.memberNames
          : [coord.name];
      active.push({
        room: coord,
        label: memberNames.length > 1 ? memberNames.join(' + ') : coord.name,
      });
    }
    return active;
  }, [sonosState]);

  const [playingIdx, setPlayingIdx] = useState(0);
  const pauseRotateUntilRef = useRef(0);

  useEffect(() => {
    setPlayingIdx((prev) => (playingItems.length > 0 ? prev % playingItems.length : 0));
    if (playingItems.length <= 1) return undefined;
    const id = setInterval(() => {
      if (document.hidden || Date.now() < pauseRotateUntilRef.current) return;
      setPlayingIdx((prev) => (prev + 1) % playingItems.length);
    }, PLAYING_ROTATE_MS);
    return () => clearInterval(id);
  }, [playingItems.length]);

  const activeItem =
    playingItems.length > 0 ? playingItems[playingIdx % playingItems.length] : null;
  const fallbackRoom = useMemo(
    () => (activeItem ? null : findSpotlightRoom(sonosState, settings?.defaultSonosRoom)),
    [activeItem, sonosState, settings?.defaultSonosRoom]
  );

  const room = activeItem ? activeItem.room : fallbackRoom;
  const roomLabel = activeItem
    ? `${activeItem.label}${
        playingItems.length > 1
          ? ` · ${(playingIdx % playingItems.length) + 1}/${playingItems.length}`
          : ''
      }`
    : room?.name || settings?.defaultSonosRoom || 'Dining Room';

  const isPlaying = room?.transportState === 'PLAYING';
  const trackTitle = room?.track?.title || (room ? 'Ready to play' : 'Sonos');
  const trackArtist = room?.track?.artist || room?.track?.source || '';
  const artUrl = isSafeLocalArtUrl(room?.track?.artProxyUrl) ? room.track.artProxyUrl : null;

  function holdRotation() {
    pauseRotateUntilRef.current = Date.now() + INTERACTION_HOLD_MS;
  }

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="clock-block">
          <span className="clock-time">{timeStr}</span>
          <span className="clock-date">{dateStr}</span>
        </div>

        {weather && typeof weather.temperature === 'number' && (
          <div className="weather-pill" title={weather.label || ''}>
            <WeatherIcon code={weather.weatherCode} isDay={weather.isDay} />
            <span className="weather-temp">
              {Math.round(weather.temperature)}°{weather.unit === 'F' ? 'F' : 'C'}
            </span>
            {weather.condition && <span className="weather-cond">{weather.condition}</span>}
          </div>
        )}
      </div>

      <div className="topbar-center">
        <div className={isPlaying ? 'sonos-pill is-playing' : 'sonos-pill'}>
          <button
            type="button"
            className="sonos-pill-info"
            onClick={() => onOpenSonos && onOpenSonos(room?.id)}
            aria-label={`Open House Sonos (${roomLabel})`}
          >
            <div className="sonos-pill-art">
              {artUrl ? <img src={artUrl} alt="" /> : <Music size={20} />}
            </div>
            <div className="sonos-pill-text">
              <div className="sonos-pill-room">
                {isPlaying && <span className="sonos-live-dot" aria-hidden="true" />}
                <span className="truncate">{roomLabel}</span>
              </div>
              <div className="sonos-pill-track truncate">{trackTitle}</div>
              {trackArtist && <div className="sonos-pill-artist truncate">{trackArtist}</div>}
            </div>
          </button>

          {room && (
            <div className="sonos-pill-controls">
              <button
                type="button"
                className="sonos-mini-btn"
                onClick={() => {
                  holdRotation();
                  onSonosVolumeDelta(room.id, -2);
                }}
                aria-label="Volume down"
              >
                <Volume1 size={18} />
              </button>
              <button
                type="button"
                className="sonos-mini-btn play"
                onClick={() => {
                  holdRotation();
                  onSonosTogglePlay(room.id);
                }}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause size={18} /> : <Play size={18} />}
              </button>
              <button
                type="button"
                className="sonos-mini-btn"
                onClick={() => {
                  holdRotation();
                  onSonosVolumeDelta(room.id, 2);
                }}
                aria-label="Volume up"
              >
                <Volume2 size={18} />
              </button>
              {room.usingQueue && (
                <button
                  type="button"
                  className="sonos-nextup-pill"
                  onClick={() => onOpenNextUp && onOpenNextUp(room.id)}
                  aria-label={`Next Up queue for ${room.name}`}
                  title="Next Up"
                >
                  <ListMusic size={15} />
                  <span>Next Up</span>
                </button>
              )}
              {onOpenJukebox && (
                <button
                  type="button"
                  className="sonos-jukebox-pill"
                  onClick={() => onOpenJukebox(room.id)}
                  aria-label={`Open Jukebox for ${room.name}`}
                  title="Open Jukebox"
                >
                  <Disc3 size={15} className={isPlaying ? 'cd-icon-spin' : ''} />
                  <span>Jukebox</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="topbar-right">
        <button type="button" className="btn btn-primary btn-sm" onClick={onQuickAdd}>
          <Plus size={18} />
          <span>{isParent ? 'Add' : 'Event'}</span>
        </button>
        {onOpenQr && (
          <button
            type="button"
            className="btn btn-subtle btn-icon"
            onClick={onOpenQr}
            aria-label="Phone Settings QR code"
            title="Phone Settings Admin QR"
          >
            <QrCode size={18} />
          </button>
        )}
        <button
          type="button"
          className="btn btn-subtle btn-icon"
          onClick={() => window.location.reload()}
          aria-label="Reload hub"
          title="Reload hub"
        >
          <RefreshCw size={18} />
        </button>
        <button
          type="button"
          className="btn btn-subtle btn-icon"
          onClick={onStartScreensaver}
          aria-label="Ambient screensaver"
          title="Ambient screensaver"
        >
          <Moon size={20} />
        </button>
      </div>
    </header>
  );
}
