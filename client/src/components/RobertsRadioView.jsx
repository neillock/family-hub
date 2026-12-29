import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Disc3,
  LayoutGrid,
  Lock,
  Maximize2,
  Minus,
  Plus,
  Power,
  Radio,
  Search,
  Speaker,
  Sun,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { api } from '../api';
import { formatClock } from '../utils';
import { Modal } from './Modal';
import { useHomeWifiWakeLock } from '../hooks/useHomeWifiWakeLock';

const ROBERTS_COLOURS = [
  { id: 'sunset-orange', label: 'Sunset Orange', swatch: '#EE5D2C' },
  { id: 'duck-egg', label: 'Duck Egg Blue', swatch: '#8AB6BA' },
  { id: 'midnight-black', label: 'Midnight Black', swatch: '#202328' },
  { id: 'cream-gold', label: 'Cream & Gold', swatch: '#ECE2CE' },
  { id: 'berry-red', label: 'Berry Red', swatch: '#9E2B3D' },
];

const COLOUR_STORAGE_KEY = 'familyHub.robertsColour';

function readSavedColour() {
  try {
    const saved = localStorage.getItem(COLOUR_STORAGE_KEY);
    if (saved && ROBERTS_COLOURS.some((c) => c.id === saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return 'sunset-orange';
}

export function RobertsRadioView({
  now,
  authRole = 'parent',
  settings,
  sonosState,
  activeRoomId = '',
  fullscreen = false,
  onSwitchRoom,
  onRadioStarted,
  onOpenFullscreen,
  onRefreshSonos,
  onOpenShelf,
  onClose,
  onToast,
  onError,
}) {
  const [colour, setColour] = useState(readSavedColour);
  const [stations, setStations] = useState([]);
  const [suggested, setSuggested] = useState([]);
  const [loadingStations, setLoadingStations] = useState(true);
  const [selectedRoomId, setSelectedRoomId] = useState(activeRoomId || '');
  const [tuningStationId, setTuningStationId] = useState('');
  const [optimisticStation, setOptimisticStation] = useState(null);
  const [dialAngle, setDialAngle] = useState(0);
  const [oledFlash, setOledFlash] = useState(null); // { type: 'vol' | 'tune', text, pct? }
  const [busy, setBusy] = useState(false);

  // Speaker switcher dropdown
  const [speakerMenuOpen, setSpeakerMenuOpen] = useState(false);
  const speakerMenuRef = useRef(null);
  const oledFlashTimerRef = useRef(null);
  const swipeStartRef = useRef(null);

  // Add Station Search Modal
  const [searchModalOpen, setSearchModalOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [savingKey, setSavingKey] = useState('');

  // Home Wi-Fi Keep Awake (only on Phone/Web fullscreen radio deck)
  const isPhoneOrWeb = authRole === 'parent';
  const {
    enabled: keepAwakeEnabled,
    status: wakeStatus,
    httpsUrl: wakeHttpsUrl,
    toggle: toggleKeepAwake,
    resumeFromTap: resumeKeepAwakeFromTap,
  } = useHomeWifiWakeLock({ active: fullscreen && isPhoneOrWeb });

  useEffect(() => {
    if (activeRoomId) setSelectedRoomId(activeRoomId);
  }, [activeRoomId]);

  const loadStations = useCallback(async () => {
    try {
      const data = await api.getRadioStations();
      if (Array.isArray(data?.stations)) setStations(data.stations);
      if (Array.isArray(data?.suggested)) {
        setSuggested(data.suggested);
        setSearchResults((prev) => (prev.length === 0 ? data.suggested : prev));
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingStations(false);
    }
  }, []);

  useEffect(() => {
    loadStations();
  }, [loadStations]);

  useEffect(() => {
    if (!speakerMenuOpen) return undefined;
    const onPointerDown = (e) => {
      if (speakerMenuRef.current && !speakerMenuRef.current.contains(e.target)) {
        setSpeakerMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [speakerMenuOpen]);

  useEffect(() => {
    return () => {
      if (oledFlashTimerRef.current) clearTimeout(oledFlashTimerRef.current);
    };
  }, []);

  function flashOled(payload, ms = 2200) {
    setOledFlash(payload);
    if (oledFlashTimerRef.current) clearTimeout(oledFlashTimerRef.current);
    oledFlashTimerRef.current = setTimeout(() => setOledFlash(null), ms);
  }

  function handleSelectColour(id) {
    setColour(id);
    try {
      localStorage.setItem(COLOUR_STORAGE_KEY, id);
    } catch {
      // Ignore
    }
  }

  // Deduplicated coordinator rooms
  const allSpeakerChoices = useMemo(() => {
    const rooms = sonosState?.rooms || [];
    const seen = new Set();
    const list = [];
    for (const r of rooms) {
      const coordId = r.coordinatorId || r.id;
      if (seen.has(coordId)) continue;
      seen.add(coordId);
      const coord = rooms.find((x) => x.id === coordId) || r;
      const memberNames =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 0
          ? coord.memberNames
          : [coord.name];
      list.push({
        id: coord.id,
        room: coord,
        label: memberNames.length > 1 ? memberNames.join(' + ') : coord.name,
        isPlaying: coord.transportState === 'PLAYING',
        isRadio: Boolean(coord.track?.isRadio),
        trackTitle: coord.track?.stationName || coord.track?.title || '',
      });
    }
    return list;
  }, [sonosState]);

  const activeChoice = useMemo(() => {
    if (allSpeakerChoices.length === 0) return null;
    if (selectedRoomId) {
      const exact = allSpeakerChoices.find(
        (c) => c.id === selectedRoomId || c.room.id === selectedRoomId
      );
      if (exact) return exact;
    }
    const playingRadio = allSpeakerChoices.find((c) => c.isPlaying && c.isRadio);
    if (playingRadio) return playingRadio;
    const defName = String(settings?.defaultSonosRoom || 'Dining Room').toLowerCase();
    const defMatch = allSpeakerChoices.find((c) => c.label.toLowerCase().includes(defName));
    if (defMatch) return defMatch;
    return allSpeakerChoices.find((c) => c.isPlaying) || allSpeakerChoices[0];
  }, [allSpeakerChoices, selectedRoomId, settings?.defaultSonosRoom]);

  const room = activeChoice?.room || null;
  const roomLabel = activeChoice?.label || settings?.defaultSonosRoom || 'Dining Room';

  const optimisticFresh =
    optimisticStation && Date.now() - optimisticStation.at < 8000 ? optimisticStation : null;
  const isPlayingRadio = Boolean(
    optimisticFresh || (room?.transportState === 'PLAYING' && room?.track?.isRadio)
  );
  const isPlayingAny = Boolean(optimisticFresh || room?.transportState === 'PLAYING');
  const currentVol = Number.isFinite(Number(room?.volume)) ? Number(room.volume) : 0;

  // Match which preset is currently tuned
  const activeStationIndex = useMemo(() => {
    if (stations.length === 0) return -1;
    if (optimisticFresh) {
      const idx = stations.findIndex(
        (s) => s.id === optimisticFresh.id || s.name.toLowerCase() === optimisticFresh.name.toLowerCase()
      );
      if (idx >= 0) return idx;
    }
    const liveName = String(room?.track?.stationName || room?.track?.title || '').toLowerCase();
    const liveUri = String(room?.track?.streamUri || '').toLowerCase();
    if (!liveName && !liveUri) return 0;
    const byUri = stations.findIndex(
      (s) =>
        (s.tuneinId && liveUri.includes(s.tuneinId.toLowerCase())) ||
        (s.uri && liveUri && liveUri === s.uri.toLowerCase())
    );
    if (byUri >= 0) return byUri;
    const byName = stations.findIndex(
      (s) => liveName.includes(s.name.toLowerCase()) || s.name.toLowerCase().includes(liveName)
    );
    return byName >= 0 ? byName : 0;
  }, [stations, optimisticFresh, room?.track?.stationName, room?.track?.title, room?.track?.streamUri]);

  const displayedStation =
    optimisticFresh?.name ||
    (room?.track?.isRadio && (room.track.stationName || room.track.title)) ||
    stations[Math.max(0, activeStationIndex)]?.name ||
    'Heart London';

  // Live song/presenter text on radio streams
  const liveNowPlaying = useMemo(() => {
    if (optimisticFresh) return 'Tuning Sonos Radio…';
    if (!room?.track?.isRadio) {
      return stations[Math.max(0, activeStationIndex)]?.subtitle || '106.2 FM · Ready';
    }
    const stName = String(room.track.stationName || '').trim().toLowerCase();
    const t = String(room.track.title || '').trim();
    const a = String(room.track.artist || '').trim();
    if (a && t && t.toLowerCase() !== stName && a.toLowerCase() !== stName) {
      return `${a} — ${t}`;
    }
    if (t && t.toLowerCase() !== stName) return t;
    if (a && a.toLowerCase() !== stName) return a;
    return isPlayingRadio ? 'Live Broadcast · DAB / Sonos Radio' : 'Standby · Tap Power to Play';
  }, [optimisticFresh, room?.track, stations, activeStationIndex, isPlayingRadio]);

  const timeStr = formatClock(now || new Date(), settings?.timeFormat || '24h');

  function selectRoom(nextId) {
    setSelectedRoomId(nextId);
    setSpeakerMenuOpen(false);
    if (onSwitchRoom) onSwitchRoom(nextId);
  }

  async function handleTuneStation(station) {
    if (!station) return;
    const targetRoomId = room?.id || activeChoice?.id;
    if (!targetRoomId) {
      onError?.('No Sonos speaker found');
      return;
    }
    setTuningStationId(station.id || station.key || station.name);
    setOptimisticStation({ id: station.id, name: station.name, at: Date.now() });
    setDialAngle((prev) => prev + 36);
    flashOled({ type: 'tune', text: `TUNING · ${station.name.toUpperCase()}` }, 2600);
    try {
      await api.playRadioStation({
        roomId: targetRoomId,
        favoriteId: station.favoriteId || '',
        tuneinId: station.tuneinId || '',
        streamUrl: station.streamUrl || '',
        name: station.name,
        artUrl: station.artUrl || '',
      });
      if (onRadioStarted) onRadioStarted(targetRoomId);
      if (onRefreshSonos) {
        onRefreshSonos();
        setTimeout(() => onRefreshSonos(), 900);
        setTimeout(() => onRefreshSonos(), 2400);
      }
    } catch (err) {
      setOptimisticStation(null);
      onError?.(err.message || `Could not tune ${station.name}`);
    } finally {
      setTuningStationId('');
    }
  }

  async function handlePowerToggle() {
    if (!room) {
      onError?.('No Sonos speaker found');
      return;
    }
    // If speaker is NOT currently tuned to radio (e.g. stopped or playing Spotify),
    // tapping Power tunes straight into Heart London (first preset)!
    if (!room.track?.isRadio && !optimisticFresh) {
      const target = stations[Math.max(0, activeStationIndex)] || stations[0];
      if (target) {
        await handleTuneStation(target);
        return;
      }
    }
    setBusy(true);
    try {
      const action = isPlayingAny ? 'pause' : 'play';
      setOptimisticStation(null);
      await api.sonosTransport(room.id, action);
      if (action === 'play' && onRadioStarted) onRadioStarted(room.id);
      flashOled(
        { type: 'tune', text: action === 'pause' ? 'STANDBY' : `ON AIR · ${displayedStation.toUpperCase()}` },
        1800
      );
      if (onRefreshSonos) {
        onRefreshSonos();
        setTimeout(() => onRefreshSonos(), 650);
      }
    } catch (err) {
      onError?.(err.message || 'Could not toggle radio playback');
    } finally {
      setBusy(false);
    }
  }

  async function handleVolumeDelta(delta) {
    if (!room) return;
    const nextVol = Math.max(0, Math.min(100, currentVol + delta));
    flashOled({ type: 'vol', text: `VOLUME ${nextVol}%`, pct: nextVol }, 2000);
    try {
      await api.sonosVolume(room.id, { delta });
      if (onRefreshSonos) onRefreshSonos();
    } catch (err) {
      onError?.(err.message || 'Could not adjust volume');
    }
  }

  async function handleCycleStation(step = 1) {
    if (stations.length === 0) return;
    const baseIdx = activeStationIndex >= 0 ? activeStationIndex : 0;
    const nextIdx = (baseIdx + step + stations.length) % stations.length;
    await handleTuneStation(stations[nextIdx]);
  }

  // Swipe left/right to switch Sonos rooms
  function handleStageTouchStart(e) {
    if (e.touches.length !== 1) return;
    swipeStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }

  function handleStageTouchEnd(e) {
    if (!swipeStartRef.current || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - swipeStartRef.current.x;
    const dy = e.changedTouches[0].clientY - swipeStartRef.current.y;
    swipeStartRef.current = null;
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4 && allSpeakerChoices.length > 1) {
      const idx = allSpeakerChoices.findIndex((c) => c.id === activeChoice?.id);
      const nextIdx =
        dx < 0
          ? (idx + 1) % allSpeakerChoices.length
          : (idx - 1 + allSpeakerChoices.length) % allSpeakerChoices.length;
      selectRoom(allSpeakerChoices[nextIdx].id);
    }
  }

  async function handleSearchSubmit(e) {
    e?.preventDefault();
    setSearching(true);
    try {
      const data = await api.searchRadioStations(searchQuery.trim());
      setSearchResults(Array.isArray(data?.results) ? data.results : []);
    } catch (err) {
      onError?.(err.message || 'Station search failed');
    } finally {
      setSearching(false);
    }
  }

  async function handleSavePreset(st) {
    const key = st.key || st.name;
    setSavingKey(key);
    try {
      await api.addRadioPreset({
        name: st.name,
        subtitle: st.subtitle || 'Saved Station',
        tuneinId: st.tuneinId || '',
        streamUrl: st.streamUrl || '',
        artUrl: st.artUrl || '',
      });
      await loadStations();
      onToast?.(`Added ${st.name} to Radio presets`);
    } catch (err) {
      onError?.(err.message || 'Could not save station');
    } finally {
      setSavingKey('');
    }
  }

  async function handleDeletePreset(st, e) {
    e.stopPropagation();
    if (!st.presetId) return;
    try {
      await api.deleteRadioPreset(st.presetId);
      await loadStations();
      onToast?.(`Removed ${st.name}`);
    } catch (err) {
      onError?.(err.message || 'Could not remove station');
    }
  }

  const savedKeys = useMemo(() => {
    const set = new Set();
    for (const s of stations) {
      if (s.tuneinId) set.add(`ti:${s.tuneinId.toLowerCase()}`);
      if (s.streamUrl) set.add(`url:${s.streamUrl}`);
      set.add(`name:${s.name.toLowerCase()}`);
    }
    return set;
  }, [stations]);

  const radioBody = (
    <div
      className={fullscreen ? 'roberts-stage is-fullscreen' : 'roberts-stage'}
      onTouchStart={handleStageTouchStart}
      onTouchEnd={handleStageTouchEnd}
    >
      {/* Photorealistic Roberts Revival Petite Cabinet */}
      <div className={`roberts-cabinet-wrap colour-${colour}`}>
        <div className={isPlayingRadio ? 'roberts-cabinet is-playing' : 'roberts-cabinet'}>
          <div className="roberts-leather-grain" aria-hidden="true" />
          <div className="roberts-face">
            {/* LEFT: Perforated Metal Speaker Grille + Classic Script Badge */}
            <div className="roberts-grille">
              <div className="roberts-grille-mesh" aria-hidden="true" />
              <div className="roberts-grille-sheen" aria-hidden="true" />
              <div className="roberts-badge" aria-label="Roberts Revival">
                <svg viewBox="0 0 210 72" className="roberts-badge-svg" aria-hidden="true">
                  <defs>
                    <linearGradient id="robertsChrome" x1="0" y1="0" x2="0.2" y2="1">
                      <stop offset="0%" stopColor="#FFFFFF" />
                      <stop offset="35%" stopColor="#E6DCC6" />
                      <stop offset="68%" stopColor="#C8B692" />
                      <stop offset="100%" stopColor="#F5EFE2" />
                    </linearGradient>
                  </defs>
                  <text
                    x="105"
                    y="51"
                    textAnchor="middle"
                    className="roberts-script-text"
                    fill="url(#robertsChrome)"
                  >
                    Roberts
                  </text>
                </svg>
              </div>
            </div>

            {/* RIGHT: Glossy Black OLED Screen + Brushed Gold 4-Quadrant Control Plate */}
            <div className="roberts-right-col">
              {/* Top-Right Glossy Black OLED Dot-Matrix Display */}
              <div className="roberts-oled" aria-live="polite">
                <div className="roberts-oled-glass" aria-hidden="true" />
                <div className="roberts-oled-status">
                  <span className="roberts-oled-onair">
                    <span
                      className={isPlayingRadio ? 'roberts-onair-dot is-live' : 'roberts-onair-dot'}
                      aria-hidden="true"
                    />
                    <span>{isPlayingRadio ? 'ON AIR' : 'STANDBY'}</span>
                  </span>
                  <span className="roberts-oled-room truncate">{roomLabel.toUpperCase()}</span>
                  <span className="roberts-oled-vol">{currentVol}%</span>
                </div>

                {oledFlash?.type === 'vol' ? (
                  <div className="roberts-oled-flash">
                    <div className="roberts-oled-flash-label">{oledFlash.text}</div>
                    <div className="roberts-oled-volbar">
                      <div
                        className="roberts-oled-volbar-fill"
                        style={{ width: `${Math.max(0, Math.min(100, oledFlash.pct || 0))}%` }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="roberts-oled-clock">{timeStr}</div>
                )}

                <div className="roberts-oled-station-block">
                  <div className="roberts-oled-station truncate">
                    {oledFlash?.type === 'tune' ? oledFlash.text : displayedStation}
                  </div>
                  <div className="roberts-oled-meta truncate">{liveNowPlaying}</div>
                </div>
              </div>

              {/* Bottom-Right Brushed Champagne-Gold 4-Quadrant Controls + Rotary Brass Dial */}
              <div className="roberts-controls-plate">
                <button
                  type="button"
                  className="roberts-quad roberts-q-tl"
                  disabled={busy}
                  onClick={handlePowerToggle}
                  aria-label={isPlayingRadio ? 'Pause radio' : 'Play radio'}
                  title={isPlayingRadio ? 'Pause radio' : `Play ${displayedStation}`}
                >
                  <Power size={22} strokeWidth={2.1} />
                </button>

                <button
                  type="button"
                  className="roberts-quad roberts-q-tr"
                  onClick={() => handleVolumeDelta(3)}
                  aria-label="Volume up"
                  title="Volume up"
                >
                  <Plus size={24} strokeWidth={2.1} />
                </button>

                <button
                  type="button"
                  className="roberts-quad roberts-q-bl"
                  onClick={() => handleCycleStation(1)}
                  aria-label="Next radio preset"
                  title="Cycle saved stations"
                >
                  <Radio size={21} strokeWidth={2} />
                </button>

                <button
                  type="button"
                  className="roberts-quad roberts-q-br"
                  onClick={() => handleVolumeDelta(-3)}
                  aria-label="Volume down"
                  title="Volume down"
                >
                  <Minus size={24} strokeWidth={2.1} />
                </button>

                {/* Iconic Colour-Rimmed Brushed-Brass Centre Tuning Dial */}
                <button
                  type="button"
                  className="roberts-dial-ring"
                  onClick={() => handleCycleStation(1)}
                  aria-label="Turn tuning dial to next station"
                  title="Tap dial to tune next station"
                >
                  <span
                    className="roberts-dial-cap"
                    style={{ transform: `rotate(${dialAngle}deg)` }}
                  >
                    <span className="roberts-dial-notch" aria-hidden="true" />
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Little Rounded Rubber Feet */}
        <div className="roberts-feet" aria-hidden="true">
          <span className="roberts-foot" />
          <span className="roberts-foot" />
        </div>
      </div>

      {/* Controls Strip beneath the Radio: Speaker Picker + Leatherette Colour Swatches */}
      <div className="roberts-meta-strip">
        <div ref={speakerMenuRef} className="cd-speaker-anchor">
          <button
            type="button"
            className="cd-deck-room-pill is-switchable"
            aria-expanded={speakerMenuOpen}
            onClick={() => {
              if (allSpeakerChoices.length > 0) setSpeakerMenuOpen((v) => !v);
            }}
          >
            <span
              className={isPlayingRadio ? 'cd-room-dot is-playing' : 'cd-room-dot'}
              aria-hidden="true"
            />
            <span className="truncate">{roomLabel}</span>
            <span className="cd-room-sep">·</span>
            <span>{isPlayingRadio ? 'ON AIR' : 'READY'}</span>
            {allSpeakerChoices.length > 1 &&
              (speakerMenuOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
          </button>

          {allSpeakerChoices.length > 0 && (
            <div
              className={speakerMenuOpen ? 'cd-speaker-popover is-open' : 'cd-speaker-popover'}
              role="dialog"
              aria-label="Choose Sonos speaker for radio"
              aria-hidden={!speakerMenuOpen}
            >
              <div className="cd-speaker-pop-head">
                <div className="cd-speaker-pop-title">
                  <Speaker size={15} />
                  <span>Play Radio On</span>
                </div>
                <button
                  type="button"
                  className="cd-speaker-close-btn"
                  aria-label="Close speaker picker"
                  onClick={() => setSpeakerMenuOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>
              <div className="cd-speaker-pop-list">
                {allSpeakerChoices.map((choice) => {
                  const isAct = choice.id === activeChoice?.id;
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      className={isAct ? 'cd-speaker-pick-row is-active' : 'cd-speaker-pick-row'}
                      onClick={() => selectRoom(choice.id)}
                    >
                      <span
                        className={choice.isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'}
                        aria-hidden="true"
                      />
                      <span className="cd-speaker-row-meta">
                        <span className="cd-speaker-row-name truncate">{choice.label}</span>
                        <span className="cd-speaker-row-sub truncate">
                          {choice.isPlaying && choice.trackTitle
                            ? `Playing · ${choice.trackTitle}`
                            : choice.isPlaying
                              ? 'Playing'
                              : 'Idle'}
                        </span>
                      </span>
                      {isAct && <Check size={16} className="cd-speaker-active-check" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 5 Classic Roberts Leatherette Colourways + optional Fullscreen toggle */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="roberts-swatches" role="group" aria-label="Roberts cabinet colour">
            {ROBERTS_COLOURS.map((c) => (
              <button
                key={c.id}
                type="button"
                className={colour === c.id ? 'roberts-swatch is-active' : 'roberts-swatch'}
                style={{ backgroundColor: c.swatch }}
                aria-label={`Cabinet colour: ${c.label}`}
                title={c.label}
                onClick={() => handleSelectColour(c.id)}
              />
            ))}
          </div>
          {!fullscreen && onOpenFullscreen && (
            <button
              type="button"
              className="cd-deck-top-btn"
              onClick={() => onOpenFullscreen(room?.id || activeChoice?.id || '')}
              aria-label="Fullscreen Roberts Radio"
              title="Fullscreen Radio"
            >
              <Maximize2 size={15} />
              <span>Fullscreen</span>
            </button>
          )}
        </div>
      </div>

      {/* Station Presets Strip (Heart London #1, Absolute Radio, + Add Station) */}
      <div className="roberts-presets-bar">
        <div className="roberts-presets-scroll" role="list" aria-label="Radio stations">
          {loadingStations && stations.length === 0 ? (
            <span className="roberts-preset-loading">Loading Sonos Radio favourites…</span>
          ) : (
            stations.map((st, idx) => {
              const isSelected = idx === activeStationIndex && isPlayingRadio;
              const isTuning = tuningStationId === (st.id || st.key || st.name);
              return (
                <div key={st.id || st.name} className="roberts-preset-wrap" role="listitem">
                  <button
                    type="button"
                    className={
                      isSelected
                        ? 'roberts-preset-pill is-active'
                        : 'roberts-preset-pill'
                    }
                    disabled={Boolean(tuningStationId)}
                    onClick={() => handleTuneStation(st)}
                  >
                    <span
                      className={isSelected ? 'roberts-preset-dot is-live' : 'roberts-preset-dot'}
                      aria-hidden="true"
                    />
                    <span className="roberts-preset-name truncate">
                      {isTuning ? `Tuning ${st.name}…` : st.name}
                    </span>
                  </button>
                  {st.removable && (
                    <button
                      type="button"
                      className="roberts-preset-del"
                      aria-label={`Remove ${st.name}`}
                      onClick={(e) => handleDeletePreset(st, e)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              );
            })
          )}

          <button
            type="button"
            className="roberts-preset-pill is-add"
            onClick={() => {
              setSearchModalOpen(true);
              if (searchResults.length === 0 && suggested.length > 0) {
                setSearchResults(suggested);
              }
            }}
          >
            <Plus size={15} />
            <span>Add Station</span>
          </button>
        </div>
      </div>

      {/* UK & Global Radio Station Search Modal */}
      <Modal
        open={searchModalOpen}
        title="Add Radio Station"
        onClose={() => setSearchModalOpen(false)}
      >
        <form onSubmit={handleSearchSubmit} className="list-add-form" style={{ marginBottom: 14 }}>
          <input
            type="search"
            className="input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search UK & global stations (e.g. Heart 80s, Smooth, BBC…)"
            aria-label="Search radio stations"
          />
          <button type="submit" className="btn btn-primary" disabled={searching}>
            <Search size={16} />
            <span>{searching ? 'Searching…' : 'Search'}</span>
          </button>
        </form>

        <div className="roberts-search-list">
          {searchResults.length === 0 ? (
            <p className="secondary" style={{ textAlign: 'center', padding: '16px 0' }}>
              {searching ? 'Searching stations…' : 'No matching stations found.'}
            </p>
          ) : (
            searchResults.map((st) => {
              const key = st.key || st.name;
              const alreadySaved =
                (st.tuneinId && savedKeys.has(`ti:${st.tuneinId.toLowerCase()}`)) ||
                (st.streamUrl && savedKeys.has(`url:${st.streamUrl}`)) ||
                savedKeys.has(`name:${st.name.toLowerCase()}`);
              return (
                <div key={key} className="roberts-search-row">
                  <div className="roberts-search-info">
                    <div className="roberts-search-name truncate">{st.name}</div>
                    <div className="roberts-search-sub truncate">{st.subtitle}</div>
                  </div>
                  <div className="roberts-search-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setSearchModalOpen(false);
                        handleTuneStation(st);
                      }}
                    >
                      Play
                    </button>
                    <button
                      type="button"
                      className={alreadySaved ? 'btn btn-subtle btn-sm' : 'btn btn-primary btn-sm'}
                      disabled={alreadySaved || savingKey === key}
                      onClick={() => handleSavePreset(st)}
                    >
                      {alreadySaved ? (
                        <>
                          <Check size={14} />
                          <span>Saved</span>
                        </>
                      ) : (
                        <span>{savingKey === key ? '…' : 'Save'}</span>
                      )}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </Modal>
    </div>
  );

  if (fullscreen) {
    return (
      <div
        className="cd-deck-overlay roberts-fullscreen-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="Roberts Radio"
        onPointerDown={isPhoneOrWeb ? resumeKeepAwakeFromTap : undefined}
      >
        <div className="cd-deck-topbar">
          <div className="cd-deck-clock">{timeStr}</div>
          <div className="cd-deck-top-actions">
            {isPhoneOrWeb && (
              <button
                type="button"
                className={
                  wakeStatus === 'home'
                    ? 'cd-deck-top-btn cd-awake-btn is-home'
                    : wakeStatus === 'away'
                      ? 'cd-deck-top-btn cd-awake-btn is-away'
                      : wakeStatus === 'needs-tap' || wakeStatus === 'needs-https'
                        ? 'cd-deck-top-btn cd-awake-btn is-pending'
                        : 'cd-deck-top-btn cd-awake-btn'
                }
                aria-pressed={keepAwakeEnabled && wakeStatus === 'home'}
                onClick={async () => {
                  const nowOn = await toggleKeepAwake();
                  if (onToast && wakeStatus !== 'needs-https') {
                    onToast(
                      nowOn
                        ? 'Keep Awake ON (auto-locks if you leave home Wi-Fi)'
                        : 'Keep Awake OFF — normal phone auto-lock'
                    );
                  }
                }}
              >
                {wakeStatus === 'away' || wakeStatus === 'needs-https' ? (
                  <Lock size={15} />
                ) : (
                  <Sun size={15} />
                )}
                <span>
                  {wakeStatus === 'home'
                    ? 'Awake'
                    : wakeStatus === 'away'
                      ? 'Away'
                      : wakeStatus === 'needs-https'
                        ? 'Use HTTPS'
                        : 'Keep Awake'}
                </span>
                {wakeStatus === 'home' && <span className="cd-awake-dot" aria-hidden="true" />}
              </button>
            )}
            {onOpenShelf && (
              <button type="button" className="cd-deck-top-btn" onClick={onOpenShelf}>
                <Disc3 size={16} />
                <span>CD Shelf</span>
              </button>
            )}
            {onClose && (
              <button type="button" className="cd-deck-top-btn" onClick={onClose}>
                <X size={17} />
                <span>Hub</span>
              </button>
            )}
          </div>
        </div>

        {isPhoneOrWeb && wakeStatus === 'away' && (
          <div className="cd-away-banner" role="status">
            <WifiOff size={14} />
            <span>Off home Wi-Fi — wake lock released so your iPhone can auto-lock</span>
          </div>
        )}

        {isPhoneOrWeb && wakeStatus === 'needs-https' && wakeHttpsUrl && (
          <div className="cd-away-banner cd-https-banner" role="status">
            <Lock size={14} />
            <span>iOS requires HTTPS to keep the screen awake:</span>
            <a href={wakeHttpsUrl} className="cd-https-link">
              Open HTTPS (:3443)
            </a>
          </div>
        )}

        {radioBody}
      </div>
    );
  }

  return (
    <section aria-label="Radio" className="roberts-view">
      {radioBody}
    </section>
  );
}
