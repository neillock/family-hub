import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Disc3,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Square,
  Zap,
} from 'lucide-react';
import { isSafeLocalArtUrl } from '../utils';

const EQ_BANDS = ['60', '170', '310', '600', '1K', '3K', '6K', '12K', '14K', '16K'];

const EQ_PRESETS = {
  Rock: [4, 3, 2, -1, -2, 0, 3, 5, 6, 6],
  Pop: [-1, 2, 4, 4, 2, -1, -2, -1, 2, 3],
  Jazz: [3, 2, 1, 2, -2, -2, 0, 2, 3, 4],
  Club: [0, 0, 3, 4, 4, 4, 2, 0, 0, 0],
  Bass: [7, 6, 5, 2, 0, -2, -3, -3, -2, -1],
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

const PRESET_NAMES = Object.keys(EQ_PRESETS);

const EQ_STORAGE_KEY = 'familyHub.winampEq';

function readStoredEq() {
  try {
    const raw = localStorage.getItem(EQ_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.bands) && parsed.bands.length === 10) {
        return {
          on: parsed.on !== false,
          preamp: Number.isFinite(parsed.preamp) ? parsed.preamp : 0,
          bands: parsed.bands.map((n) => Math.max(-12, Math.min(12, Number(n) || 0))),
          preset: typeof parsed.preset === 'string' ? parsed.preset : 'Rock',
        };
      }
    }
  } catch {
    // Ignore storage errors
  }
  return { on: true, preamp: 2, bands: [...EQ_PRESETS.Rock], preset: 'Rock' };
}

function formatWinampClock(totalSec, remaining = false, durationSec = 0) {
  const s = remaining && durationSec > 0
    ? Math.max(0, Math.floor(durationSec - totalSec))
    : Math.max(0, Math.floor(Number(totalSec) || 0));
  const mins = Math.min(99, Math.floor(s / 60));
  const secs = s % 60;
  return {
    sign: remaining && durationSec > 0 ? '-' : '',
    mm: String(mins).padStart(2, '0'),
    ss: String(secs).padStart(2, '0'),
  };
}

function formatTrackDur(secOrStr) {
  if (typeof secOrStr === 'string' && /^\d+:\d{2}/.test(secOrStr.trim())) {
    const parts = secOrStr.trim().split(':');
    if (parts.length === 3 && parts[0] === '0') {
      return `${Number(parts[1])}:${parts[2]}`;
    }
    return secOrStr.trim();
  }
  const n = Math.max(0, Math.floor(Number(secOrStr) || 0));
  if (!n) return '';
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

function buildEqCurvePath(bands, preamp = 0, w = 114, h = 22) {
  const padX = 4;
  const innerW = w - padX * 2;
  const pts = bands.map((db, i) => {
    const clamped = Math.max(-12, Math.min(12, db + preamp * 0.35));
    const x = padX + (innerW * i) / (bands.length - 1);
    const y = h / 2 - (clamped / 12) * (h * 0.42);
    return [x, y];
  });
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const mx = ((prev[0] + cur[0]) / 2).toFixed(1);
    d += ` Q ${prev[0].toFixed(1)} ${prev[1].toFixed(1)}, ${mx} ${((prev[1] + cur[1]) / 2).toFixed(1)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  return d;
}

export function WinampDeck({
  room,
  roomLabel,
  isPlaying,
  busy,
  switchingCdId,
  coverUrl,
  trackTitle,
  trackArtist,
  albumTitle,
  durationSec,
  displayPos,
  setDisplayPos,
  setSeeking,
  handleSeekCommit,
  draftVolume,
  handleVolumeSlider,
  runTransport,
  items = [],
  shelfCds = [],
  shelfFilter,
  setShelfFilter,
  populatedMembers = [],
  jukeboxSession,
  handleSwapCd,
  handlePlayQueueTrack,
  handleToggleShuffle,
  handleCycleRepeat,
  onSwitchRoom,
  onOpenAddToShelf,
  allSpeakerChoices = [],
  speakerMenuOpen = false,
  setSpeakerMenuOpen,
  speakerMenuRef,
  renderSpeakerPopover,
  activeQueueItems = [],
  renderDesignPicker,
}) {
  const [showEq, setShowEq] = useState(true);
  const [showPl, setShowPl] = useState(true);
  const [plMode, setPlMode] = useState('playlist'); // 'playlist' | 'shelf' | 'speakers'
  const [showRemaining, setShowRemaining] = useState(false);
  const [eqState, setEqState] = useState(readStoredEq);
  const [flashStatus, setFlashStatus] = useState('');
  const [bars, setBars] = useState(() => Array(16).fill(2));
  const [peaks, setPeaks] = useState(() => Array(16).fill(2));

  const flashTimerRef = useRef(null);
  const phaseRef = useRef(0);

  function flashTicker(msg, ms = 1600) {
    setFlashStatus(msg);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashStatus(''), ms);
  }

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  // Persist EQ visual state
  useEffect(() => {
    try {
      localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(eqState));
    } catch {
      // Ignore storage errors
    }
  }, [eqState]);

  // Smooth Winamp 16-bar spectrum analyser + falling white peaks (gentle 14fps while playing, zero cost when paused)
  useEffect(() => {
    if (!isPlaying) {
      setBars(Array(16).fill(0));
      setPeaks(Array(16).fill(0));
      return undefined;
    }
    const id = setInterval(() => {
      if (document.hidden) return;
      phaseRef.current += 0.42;
      const t = phaseRef.current;
      const eqBoost = eqState.on ? eqState.bands : null;
      const nextBars = [];
      for (let i = 0; i < 16; i += 1) {
        const bandIdx = Math.min(9, Math.floor((i * 10) / 16));
        const boost = eqBoost ? (eqBoost[bandIdx] + eqState.preamp * 0.4) * 0.25 : 0;
        const bassWeight = i < 4 ? 2.4 : i < 10 ? 1.5 : 0.7;
        const wave =
          Math.sin(t * (1.1 + i * 0.17) + i * 0.9) * 3.4 +
          Math.cos(t * (2.3 - i * 0.08) + i * 1.4) * 2.4 +
          (Math.random() * 4.4 - 1.2);
        const h = Math.max(1, Math.min(12, Math.round(4.6 + bassWeight + wave * 0.55 + boost)));
        nextBars.push(h);
      }
      setBars(nextBars);
      setPeaks((prev) =>
        nextBars.map((val, i) => {
          const curPeak = prev[i] || 0;
          if (val >= curPeak) return val;
          return Math.max(0, curPeak - 0.55);
        })
      );
    }, 75);
    return () => clearInterval(id);
  }, [isPlaying, eqState.on, eqState.bands, eqState.preamp]);

  const currentVol = draftVolume !== null ? draftVolume : Number(room?.volume ?? 25);
  const trackNo =
    Number.isInteger(room?.queueTrackNumber) && room.queueTrackNumber > 0
      ? room.queueTrackNumber
      : 1;
  const clock = formatWinampClock(displayPos, showRemaining, durationSec);

  const marqueeText = useMemo(() => {
    if (flashStatus) return flashStatus;
    const durStr = durationSec > 0 ? ` (${formatTrackDur(durationSec)})` : '';
    const artistPart = trackArtist ? `${trackArtist} - ` : '';
    const albumPart = albumTitle ? `  ***  ${albumTitle}` : '';
    const roomPart = roomLabel ? `  ***  ${roomLabel.toUpperCase()}` : '';
    return `${trackNo}. ${artistPart}${trackTitle || 'Winamp 2.91'}${durStr}${albumPart}${roomPart}  ***  `;
  }, [flashStatus, trackNo, trackArtist, trackTitle, durationSec, albumTitle, roomLabel]);

  const eqCurveD = useMemo(
    () => buildEqCurvePath(eqState.on ? eqState.bands : EQ_PRESETS.Flat, eqState.on ? eqState.preamp : 0),
    [eqState.on, eqState.bands, eqState.preamp]
  );

  function handleBandChange(index, rawVal) {
    const val = Math.max(-12, Math.min(12, Number(rawVal) || 0));
    setEqState((prev) => {
      const nextBands = [...prev.bands];
      nextBands[index] = val;
      return { ...prev, on: true, bands: nextBands, preset: 'Custom' };
    });
    flashTicker(`EQ ${EQ_BANDS[index]}Hz: ${val > 0 ? '+' : ''}${val} dB`);
  }

  function handlePreampChange(rawVal) {
    const val = Math.max(-12, Math.min(12, Number(rawVal) || 0));
    setEqState((prev) => ({ ...prev, on: true, preamp: val, preset: 'Custom' }));
    flashTicker(`PREAMP: ${val > 0 ? '+' : ''}${val} dB`);
  }

  function applyPreset(name) {
    const vals = EQ_PRESETS[name];
    if (!vals) return;
    setEqState((prev) => ({ ...prev, on: true, bands: [...vals], preset: name }));
    flashTicker(`EQ PRESET: ${name.toUpperCase()}`);
  }

  const shelfList = shelfCds.length > 0 ? shelfCds : items;
  const repeatOn = room?.repeat && room.repeat !== 'off';
  const shuffleOn = Boolean(room?.shuffle);

  const safeCover = isSafeLocalArtUrl(coverUrl) ? coverUrl : null;

  return (
    <div className="wa-stage">
      <div className="wa-center-stage">
        <div className="wa-stack">
          {/* ==========================================================
              WINDOW 1: CLASSIC WINAMP 2.91 MAIN PLAYER
             ========================================================== */}
          <section className="wa-win wa-main-win" aria-label="Winamp Main Player">
            <div className="wa-titlebar">
              <span className="wa-tb-bolt" aria-hidden="true">
                <Zap size={10} fill="currentColor" />
              </span>
              <span className="wa-tb-lines" aria-hidden="true" />
              <span className="wa-tb-title">WINAMP</span>
              <span className="wa-tb-lines" aria-hidden="true" />
              <div className="wa-tb-btns">
                <button
                  type="button"
                  className="wa-tb-btn"
                  title="Toggle Equalizer"
                  aria-label="Toggle Equalizer window"
                  onClick={() => setShowEq((v) => !v)}
                >
                  _
                </button>
                <button
                  type="button"
                  className="wa-tb-btn"
                  title="Toggle Playlist"
                  aria-label="Toggle Playlist window"
                  onClick={() => setShowPl((v) => !v)}
                >
                  ≡
                </button>
              </div>
            </div>

            <div className="wa-main-body">
              <div className="wa-top-grid">
                {/* Left Recessed Black LED: Play state + 7-seg clock + Live Spectrum Analyser */}
                <div className="wa-led-box">
                  <div className="wa-led-top">
                    <span
                      className={isPlaying ? 'wa-play-glyph is-playing' : 'wa-play-glyph'}
                      aria-hidden="true"
                    >
                      {isPlaying ? '▶' : '❚❚'}
                    </span>
                    <button
                      type="button"
                      className="wa-clock-btn"
                      title="Tap to toggle elapsed / remaining time"
                      onClick={() => setShowRemaining((v) => !v)}
                    >
                      <span className="wa-clock-sign">{clock.sign}</span>
                      <span>{clock.mm}</span>
                      <span className={isPlaying ? 'wa-clock-colon is-blink' : 'wa-clock-colon'}>
                        :
                      </span>
                      <span>{clock.ss}</span>
                    </button>
                  </div>

                  {/* Classic 16-bar green/yellow/red spectrum analyser with falling white peaks */}
                  <div className="wa-vis" aria-hidden="true">
                    {bars.map((level, idx) => {
                      const peakLevel = Math.round(peaks[idx] || 0);
                      return (
                        <div key={idx} className="wa-vis-col">
                          {Array.from({ length: 12 }, (_, rowIdx) => {
                            const segNum = 12 - rowIdx; // top=12 .. bottom=1
                            const isPeak = isPlaying && peakLevel > 0 && segNum === peakLevel;
                            const isLit = segNum <= level;
                            const colorCls =
                              segNum >= 10 ? 'is-red' : segNum >= 7 ? 'is-yel' : 'is-grn';
                            return (
                              <span
                                key={rowIdx}
                                className={
                                  isPeak
                                    ? 'wa-vis-seg is-peak'
                                    : isLit
                                      ? `wa-vis-seg ${colorCls}`
                                      : 'wa-vis-seg'
                                }
                              />
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Right Readout: Marquee + Bitrate/Stereo/Cover + Volume + EQ/PL toggles */}
                <div className="wa-info-col">
                  <div className="wa-marquee-box" title={marqueeText}>
                    <div
                      className={
                        flashStatus
                          ? 'wa-marquee-track is-static'
                          : 'wa-marquee-track is-scrolling'
                      }
                    >
                      <span>{marqueeText}</span>
                      {!flashStatus && <span aria-hidden="true">{marqueeText}</span>}
                    </div>
                  </div>

                  <div className="wa-meta-row">
                    <div className="wa-badges">
                      <span className="wa-led-chip">
                        <span className="wa-led-num">320</span>
                        <span className="wa-led-unit">kbps</span>
                      </span>
                      <span className="wa-led-chip">
                        <span className="wa-led-num">44</span>
                        <span className="wa-led-unit">kHz</span>
                      </span>
                      <span className="wa-stereo-flags">
                        <span className="wa-flag">mono</span>
                        <span className="wa-flag is-lit">stereo</span>
                      </span>
                    </div>

                    {safeCover && (
                      <div className="wa-mini-cover" title={albumTitle || trackTitle}>
                        <img src={safeCover} alt="" />
                      </div>
                    )}
                  </div>

                  <div className="wa-sliders-row">
                    <div className="wa-vol-wrap">
                      <span className="wa-micro-lbl">VOL</span>
                      <input
                        type="range"
                        className="wa-vol-slider"
                        min={0}
                        max={100}
                        value={currentVol}
                        aria-label="Sonos Volume"
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          flashTicker(`VOLUME: ${v}%`);
                          if (handleVolumeSlider) handleVolumeSlider(v);
                        }}
                      />
                    </div>

                    <div className="wa-win-toggles">
                      <button
                        type="button"
                        className={showEq ? 'wa-led-toggle is-on' : 'wa-led-toggle'}
                        aria-pressed={showEq}
                        onClick={() => setShowEq((v) => !v)}
                      >
                        EQ
                      </button>
                      <button
                        type="button"
                        className={showPl ? 'wa-led-toggle is-on' : 'wa-led-toggle'}
                        aria-pressed={showPl}
                        onClick={() => setShowPl((v) => !v)}
                      >
                        PL
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Recessed Seek Bar */}
              <div className="wa-seek-row">
                <input
                  type="range"
                  className="wa-seek-slider"
                  min={0}
                  max={Math.max(1, durationSec)}
                  value={Math.min(displayPos, Math.max(1, durationSec))}
                  disabled={durationSec <= 0}
                  aria-label="Seek track position"
                  onMouseDown={() => setSeeking && setSeeking(true)}
                  onTouchStart={() => setSeeking && setSeeking(true)}
                  onChange={(e) => {
                    const sec = Number(e.target.value);
                    if (setDisplayPos) setDisplayPos(sec);
                    flashTicker(`SEEK TO: ${formatTrackDur(sec)} / ${formatTrackDur(durationSec)}`);
                  }}
                  onMouseUp={(e) => handleSeekCommit && handleSeekCommit(Number(e.currentTarget.value))}
                  onTouchEnd={(e) => handleSeekCommit && handleSeekCommit(Number(e.currentTarget.value))}
                />
              </div>

              {/* Classic Chunky 3D Bevelled Transport Buttons + Shuffle/Repeat */}
              <div className="wa-transport-row">
                <div className="wa-transport-group">
                  <button
                    type="button"
                    className="wa-tbtn"
                    disabled={busy}
                    aria-label="Previous track"
                    title="Previous"
                    onClick={() => {
                      flashTicker('PREVIOUS TRACK');
                      runTransport('previous');
                    }}
                  >
                    <SkipBack size={13} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className={isPlaying ? 'wa-tbtn is-active' : 'wa-tbtn'}
                    disabled={busy}
                    aria-label="Play"
                    title="Play"
                    onClick={() => {
                      flashTicker('PLAY');
                      runTransport('play');
                    }}
                  >
                    <Play size={13} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className={!isPlaying ? 'wa-tbtn is-active' : 'wa-tbtn'}
                    disabled={busy}
                    aria-label="Pause"
                    title="Pause"
                    onClick={() => {
                      flashTicker('PAUSE');
                      runTransport('pause');
                    }}
                  >
                    <Pause size={13} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className="wa-tbtn"
                    disabled={busy}
                    aria-label="Stop"
                    title="Stop"
                    onClick={() => {
                      flashTicker('STOP');
                      runTransport('pause');
                    }}
                  >
                    <Square size={11} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className="wa-tbtn"
                    disabled={busy}
                    aria-label="Next track"
                    title="Next"
                    onClick={() => {
                      flashTicker('NEXT TRACK');
                      runTransport('next');
                    }}
                  >
                    <SkipForward size={13} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className={showPl && plMode === 'shelf' ? 'wa-tbtn wa-eject is-active' : 'wa-tbtn wa-eject'}
                    aria-label="Open CD Shelf"
                    title="Open Family CD Shelf"
                    onClick={() => {
                      setShowPl(true);
                      setPlMode((m) => (m === 'shelf' ? 'playlist' : 'shelf'));
                    }}
                  >
                    ⏏
                  </button>
                </div>

                <div className="wa-mode-group">
                  <button
                    type="button"
                    className={shuffleOn ? 'wa-pill-led is-on' : 'wa-pill-led'}
                    aria-pressed={shuffleOn}
                    onClick={handleToggleShuffle}
                  >
                    <span className="wa-led-dot" aria-hidden="true" />
                    <span>SHUFFLE</span>
                  </button>
                  <button
                    type="button"
                    className={repeatOn ? 'wa-pill-led is-on' : 'wa-pill-led'}
                    aria-pressed={repeatOn}
                    onClick={handleCycleRepeat}
                  >
                    <span className="wa-led-dot" aria-hidden="true" />
                    <span>{room?.repeat === 'one' ? 'REP 1' : 'REPEAT'}</span>
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* ==========================================================
              WINDOW 2: CLASSIC WINAMP 10-BAND GRAPHIC EQUALIZER
             ========================================================== */}
          {showEq && (
            <section className="wa-win wa-eq-win" aria-label="Winamp Graphic Equalizer">
              <div className="wa-titlebar">
                <span className="wa-tb-lines" aria-hidden="true" />
                <span className="wa-tb-title">WINAMP EQUALIZER</span>
                <span className="wa-tb-lines" aria-hidden="true" />
                <div className="wa-tb-btns">
                  <button
                    type="button"
                    className="wa-tb-btn"
                    aria-label="Hide Equalizer"
                    onClick={() => setShowEq(false)}
                  >
                    ×
                  </button>
                </div>
              </div>

              <div className="wa-eq-body">
                <div className="wa-eq-top">
                  <div className="wa-eq-switches">
                    <button
                      type="button"
                      className={eqState.on ? 'wa-pill-led is-on' : 'wa-pill-led'}
                      aria-pressed={eqState.on}
                      onClick={() => {
                        setEqState((prev) => ({ ...prev, on: !prev.on }));
                        flashTicker(eqState.on ? 'EQ: OFF' : 'EQ: ON');
                      }}
                    >
                      <span className="wa-led-dot" aria-hidden="true" />
                      <span>ON</span>
                    </button>

                    <div className="wa-eq-graph" aria-hidden="true">
                      <svg viewBox="0 0 114 22" preserveAspectRatio="none">
                        <line x1="0" y1="11" x2="114" y2="11" stroke="rgba(0,255,90,0.22)" strokeWidth="1" />
                        <path
                          d={eqCurveD}
                          fill="none"
                          stroke={eqState.on ? '#39ff6a' : '#4a6652'}
                          strokeWidth="1.6"
                        />
                      </svg>
                    </div>
                  </div>

                  <div className="wa-eq-presets" role="group" aria-label="EQ Presets">
                    {PRESET_NAMES.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className={
                          eqState.on && eqState.preset === name
                            ? 'wa-preset-btn is-active'
                            : 'wa-preset-btn'
                        }
                        onClick={() => applyPreset(name)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="wa-eq-sliders">
                  {/* Preamp fader */}
                  <div className="wa-fader-col is-preamp">
                    <div className="wa-fader-slot">
                      <input
                        type="range"
                        className="wa-vslider"
                        min={-12}
                        max={12}
                        value={eqState.preamp}
                        aria-label="Preamp"
                        onChange={(e) => handlePreampChange(e.target.value)}
                      />
                    </div>
                    <span className="wa-fader-lbl">PRE</span>
                  </div>

                  <div className="wa-eq-divider" aria-hidden="true" />

                  {EQ_BANDS.map((label, idx) => (
                    <div key={label} className="wa-fader-col">
                      <div className="wa-fader-slot">
                        <input
                          type="range"
                          className="wa-vslider"
                          min={-12}
                          max={12}
                          value={eqState.bands[idx]}
                          aria-label={`${label} Hz`}
                          onChange={(e) => handleBandChange(idx, e.target.value)}
                        />
                      </div>
                      <span className="wa-fader-lbl">{label}</span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* ==========================================================
              WINDOW 3: CLASSIC WINAMP PLAYLIST / SHELF / SPEAKERS
             ========================================================== */}
          {showPl && (
            <section className="wa-win wa-pl-win" aria-label="Winamp Playlist Editor">
              <div className="wa-titlebar">
                <span className="wa-tb-lines" aria-hidden="true" />
                <span className="wa-tb-title">WINAMP PLAYLIST</span>
                <span className="wa-tb-lines" aria-hidden="true" />
                <div className="wa-tb-btns">
                  <button
                    type="button"
                    className="wa-tb-btn"
                    aria-label="Hide Playlist"
                    onClick={() => setShowPl(false)}
                  >
                    ×
                  </button>
                </div>
              </div>

              <div className="wa-pl-body">
                {/* Mode Tabs inside Winamp Chrome */}
                <div className="wa-pl-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={plMode === 'playlist'}
                    className={plMode === 'playlist' ? 'wa-pl-tab is-active' : 'wa-pl-tab'}
                    onClick={() => setPlMode('playlist')}
                  >
                    PLAYLIST ({activeQueueItems.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={plMode === 'shelf'}
                    className={plMode === 'shelf' ? 'wa-pl-tab is-active' : 'wa-pl-tab'}
                    onClick={() => setPlMode('shelf')}
                  >
                    CD SHELF ({items.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={plMode === 'speakers'}
                    className={plMode === 'speakers' ? 'wa-pl-tab is-active' : 'wa-pl-tab'}
                    onClick={() => setPlMode('speakers')}
                  >
                    SPEAKERS ({allSpeakerChoices.length})
                  </button>
                </div>

                {/* Classic Black Terminal List */}
                <div className="wa-pl-screen">
                  {plMode === 'playlist' ? (
                    activeQueueItems.length === 0 ? (
                      <div className="wa-pl-empty">
                        <span>No queued tracks on {roomLabel}.</span>
                        <button
                          type="button"
                          className="wa-pl-empty-btn"
                          onClick={() => setPlMode('shelf')}
                        >
                          OPEN CD SHELF →
                        </button>
                      </div>
                    ) : (
                      activeQueueItems.map((qt, idx) => {
                        const isCur = Boolean(qt.isCurrent);
                        const num = qt.trackNumber || idx + 1;
                        return (
                          <button
                            key={`${num}-${qt.title || idx}`}
                            type="button"
                            className={isCur ? 'wa-pl-row is-current' : 'wa-pl-row'}
                            onClick={() => {
                              flashTicker(`PLAYING TRACK ${num}`);
                              if (handlePlayQueueTrack) handlePlayQueueTrack(num);
                            }}
                          >
                            <span className="wa-pl-text truncate">
                              {num}. {qt.artist ? `${qt.artist} - ` : ''}
                              {qt.title || 'Untitled'}
                            </span>
                            <span className="wa-pl-dur">{formatTrackDur(qt.duration)}</span>
                          </button>
                        );
                      })
                    )
                  ) : plMode === 'shelf' ? (
                    <>
                      {populatedMembers.length > 0 && setShelfFilter && (
                        <div className="wa-shelf-filter-bar">
                          <button
                            type="button"
                            className={shelfFilter === 'all' ? 'wa-sf-chip is-active' : 'wa-sf-chip'}
                            onClick={() => setShelfFilter('all')}
                          >
                            ALL
                          </button>
                          {populatedMembers.map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              className={
                                String(shelfFilter) === String(m.id)
                                  ? 'wa-sf-chip is-active'
                                  : 'wa-sf-chip'
                              }
                              onClick={() => setShelfFilter(String(m.id))}
                            >
                              {m.name.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      )}
                      {shelfList.length === 0 ? (
                        <div className="wa-pl-empty">No CDs on this shelf yet.</div>
                      ) : (
                        shelfList.map((cd, idx) => {
                          const isLoaded = jukeboxSession?.item?.id === cd.id;
                          const isSwitching = switchingCdId === cd.id;
                          const cdArt = isSafeLocalArtUrl(cd.artProxyUrl) ? cd.artProxyUrl : null;
                          return (
                            <button
                              key={cd.id}
                              type="button"
                              disabled={Boolean(switchingCdId)}
                              className={isLoaded ? 'wa-pl-row is-current' : 'wa-pl-row'}
                              onClick={(e) => {
                                flashTicker(`LOADING: ${String(cd.title || '').toUpperCase()}`);
                                if (handleSwapCd) handleSwapCd(cd, e);
                              }}
                            >
                              <span className="wa-pl-thumb">
                                {cdArt ? <img src={cdArt} alt="" /> : <Disc3 size={13} />}
                              </span>
                              <span className="wa-pl-text truncate">
                                {idx + 1}. {cd.artist ? `${cd.artist} - ` : ''}
                                {cd.title}
                              </span>
                              <span className="wa-pl-dur">
                                {isSwitching ? 'LOAD' : cd.trackCount ? `${cd.trackCount}T` : 'CD'}
                              </span>
                            </button>
                          );
                        })
                      )}
                    </>
                  ) : (
                    allSpeakerChoices.map((ch, idx) => (
                      <button
                        key={ch.id}
                        type="button"
                        className={ch.isActive ? 'wa-pl-row is-current' : 'wa-pl-row'}
                        onClick={() => {
                          flashTicker(`SPEAKER: ${String(ch.label || '').toUpperCase()}`);
                          if (!ch.isActive && onSwitchRoom) onSwitchRoom(ch.id);
                        }}
                      >
                        <span className="wa-pl-text truncate">
                          {idx + 1}. {ch.label}
                          {ch.isPlaying && ch.trackTitle ? ` - ${ch.trackTitle}` : ''}
                        </span>
                        <span className="wa-pl-dur">{ch.isPlaying ? 'PLAY' : 'IDLE'}</span>
                      </button>
                    ))
                  )}
                </div>

                {/* Classic Bottom Winamp Playlist Command Bar */}
                <div className="wa-pl-footer">
                  <div className="wa-pl-cmd-btns">
                    {onOpenAddToShelf && (
                      <button
                        type="button"
                        className="wa-pl-mini-btn"
                        onClick={() =>
                          onOpenAddToShelf(shelfFilter !== 'all' ? Number(shelfFilter) : null)
                        }
                      >
                        + ADD
                      </button>
                    )}
                    <button
                      type="button"
                      className="wa-pl-mini-btn"
                      onClick={() => setPlMode('shelf')}
                    >
                      SHELF
                    </button>
                    <button
                      type="button"
                      className="wa-pl-mini-btn"
                      onClick={() => setPlMode('speakers')}
                    >
                      ROOM
                    </button>
                  </div>
                  <div className="wa-pl-stat-box">
                    <span>{roomLabel.toUpperCase()}</span>
                    <span>·</span>
                    <span>
                      {clock.mm}:{clock.ss}
                      {durationSec > 0 ? ` / ${formatTrackDur(durationSec)}` : ''}
                    </span>
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>

      {/* Bottom-Docked Bar (Design Picker + Upward-Opening Speaker Switcher) */}
      <div className="ipod-footer-bar wa-footer-bar">
        {renderDesignPicker && renderDesignPicker()}
        <div ref={speakerMenuRef} className="cd-speaker-anchor ipod-speaker-anchor">
          <button
            type="button"
            className={
              speakerMenuOpen
                ? 'cd-deck-room-pill is-switchable is-active'
                : 'cd-deck-room-pill is-switchable'
            }
            aria-expanded={speakerMenuOpen}
            aria-label={`Speaker: ${roomLabel}. Tap to switch speakers.`}
            onClick={() => {
              if (allSpeakerChoices.length > 0 && setSpeakerMenuOpen) {
                setSpeakerMenuOpen((v) => !v);
              }
            }}
          >
            <span
              className={isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'}
              aria-hidden="true"
            />
            <span className="truncate">{roomLabel}</span>
            <span className="cd-room-sep">·</span>
            <span>{isPlaying ? 'PLAYING' : 'PAUSED'}</span>
            {allSpeakerChoices.length > 1 &&
              (speakerMenuOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />)}
          </button>
          {renderSpeakerPopover && renderSpeakerPopover()}
        </div>
      </div>
    </div>
  );
}
