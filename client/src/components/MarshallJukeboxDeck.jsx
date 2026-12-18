import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Disc3,
  ListMusic,
  Music,
  Plus,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
} from 'lucide-react';
import { colorKeyFromHex, isSafeLocalArtUrl } from '../utils';

function formatSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

const STRIPS_PER_PAGE = 10; // 2 rows x 5 classic jukebox title strips per drum face

export function MarshallJukeboxDeck({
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
  handleVolumeDelta,
  runTransport,
  shelfCds,
  shelfFilter,
  setShelfFilter,
  populatedMembers,
  jukeboxSession,
  handleSwapCd,
  onOpenAddToShelf,
  onOpenShelf,
  allSpeakerChoices,
  speakerMenuOpen,
  setSpeakerMenuOpen,
  speakerMenuRef,
  renderSpeakerPopover,
  activeQueueItems,
  nextUpTrack,
  onOpenNextUp,
  onToast,
  renderDesignPicker,
}) {
  const [drumPage, setDrumPage] = useState(0);
  const [typedCode, setTypedCode] = useState('');
  const codeClearTimerRef = useRef(null);

  // Assign authentic 3-digit Sound Leisure / Marshall selection numbers (101, 102, ...)
  const numberedRecords = useMemo(
    () =>
      (shelfCds || []).map((item, idx) => ({
        item,
        code: String(101 + idx),
      })),
    [shelfCds]
  );

  const totalPages = Math.max(1, Math.ceil((numberedRecords.length + 1) / STRIPS_PER_PAGE));

  useEffect(() => {
    setDrumPage(0);
  }, [shelfFilter]);

  useEffect(() => {
    if (drumPage >= totalPages) setDrumPage(Math.max(0, totalPages - 1));
  }, [drumPage, totalPages]);

  useEffect(() => {
    return () => {
      if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
    };
  }, []);

  const visibleRecords = useMemo(() => {
    const start = drumPage * STRIPS_PER_PAGE;
    return numberedRecords.slice(start, start + STRIPS_PER_PAGE);
  }, [numberedRecords, drumPage]);

  const activeRecordEntry = useMemo(
    () => numberedRecords.find((r) => r.item.id === jukeboxSession?.item?.id) || null,
    [numberedRecords, jukeboxSession?.item?.id]
  );

  const ledDisplay = useMemo(() => {
    if (typedCode) return typedCode.padEnd(3, '_');
    if (activeRecordEntry) return activeRecordEntry.code;
    if (Number.isInteger(room?.queueTrackNumber) && room.queueTrackNumber > 0) {
      return String(100 + room.queueTrackNumber).slice(0, 3);
    }
    return '100';
  }, [typedCode, activeRecordEntry, room?.queueTrackNumber]);

  function handleDigitKnob(digit) {
    if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
    const next = `${typedCode}${digit}`.slice(0, 3);
    setTypedCode(next);

    if (next.length === 3) {
      const match = numberedRecords.find((r) => r.code === next);
      if (match) {
        handleSwapCd(match.item, { stopPropagation: () => {} });
        if (onToast) onToast(`Loading selection ${next}: ${match.item.title}`);
      } else if (onToast) {
        onToast(`No record in slot ${next} (try 101–${100 + Math.max(1, numberedRecords.length)})`);
      }
      codeClearTimerRef.current = setTimeout(() => setTypedCode(''), 1400);
    } else {
      codeClearTimerRef.current = setTimeout(() => setTypedCode(''), 4000);
    }
  }

  function handleClearCode() {
    if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
    setTypedCode('');
  }

  const volVal = draftVolume !== null ? draftVolume : Number(room?.volume ?? 0);

  return (
    <div className="mjb-stage">
      <div className="mjb-cabinet">
        {/* 1. Top Brushed-Gold Canopy Header */}
        <div className="mjb-canopy-head">
          <div className="mjb-header-rule">
            <span className="mjb-lines" aria-hidden="true" />
            <span className="mjb-header-text">HI-FIDELITY</span>
            <span className="mjb-lines" aria-hidden="true" />
          </div>
          <div className="mjb-sound-crest" aria-hidden="true">
            <span className="mjb-crest-main">SOUND</span>
            <span className="mjb-crest-sub">FAMILY JUKEBOX</span>
          </div>
          <div className="mjb-header-rule">
            <span className="mjb-lines" aria-hidden="true" />
            <span className="mjb-header-text">SELECTIONS</span>
            <span className="mjb-lines" aria-hidden="true" />
          </div>
        </div>

        {/* 2. Illuminated Glass Showcase Window (Gold Diamond Mesh + 45 RPM Vinyl Mechanism) */}
        <div className="mjb-showcase">
          <div className="mjb-mesh-bg" aria-hidden="true" />
          <div className="mjb-arch-glow" aria-hidden="true" />

          {/* Left Deck Info Plate: Speaker selector + Up Next + Live Time */}
          <div className="mjb-deck-side mjb-deck-left">
            <div className="cd-speaker-anchor" ref={speakerMenuRef}>
              <button
                type="button"
                className="mjb-brass-pill"
                onClick={() => setSpeakerMenuOpen((v) => !v)}
                aria-expanded={speakerMenuOpen}
                aria-label="Choose Sonos speaker"
              >
                <span className={isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'} />
                <span className="truncate">{roomLabel}</span>
                {allSpeakerChoices.length > 1 &&
                  (speakerMenuOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />)}
              </button>
              {renderSpeakerPopover()}
            </div>

            {room && (room.usingQueue || activeQueueItems.length > 0) && (
              <button type="button" className="mjb-upnext-chip" onClick={onOpenNextUp}>
                <ListMusic size={13} />
                <span className="truncate">
                  {nextUpTrack ? `Next: ${nextUpTrack.title}` : 'Up Next Queue'}
                </span>
              </button>
            )}

            <div className="mjb-deck-meta-plate">
              <span>45 RPM AUTO-CHANGER</span>
              <span>
                {durationSec > 0
                  ? `${formatSec(displayPos)} / ${formatSec(durationSec)}`
                  : isPlaying
                    ? 'SPINNING'
                    : 'STANDBY'}
              </span>
            </div>
          </div>

          {/* Centre: Brushed-Gold Semicircular Shroud + Spinning 7" 45 RPM Vinyl + Pivoting Tonearm */}
          <div className="mjb-mechanism-center">
            <div className="mjb-shroud-arch" aria-hidden="true">
              {/* Stacked 45 RPM vinyl carousel edges visible inside shroud */}
              <div className="mjb-carousel-stack">
                {Array.from({ length: 11 }).map((_, idx) => (
                  <span key={idx} className="mjb-stack-disc" />
                ))}
              </div>
              {/* Signature green belt-drive wheel on right loader */}
              <div className="mjb-drive-pulley">
                <span className={isPlaying ? 'mjb-belt is-spinning' : 'mjb-belt'} />
              </div>
            </div>

            <button
              type="button"
              className="mjb-vinyl-btn"
              onClick={() => runTransport('toggle')}
              aria-label={isPlaying ? 'Pause record' : 'Play record'}
              title={isPlaying ? 'Tap to pause' : 'Tap to spin'}
            >
              <div className={isPlaying ? 'mjb-vinyl-disc is-spinning' : 'mjb-vinyl-disc'}>
                <div className="mjb-vinyl-grooves" aria-hidden="true" />
                <div className="mjb-vinyl-sheen" aria-hidden="true" />
                <div className="mjb-vinyl-label">
                  {coverUrl ? (
                    <img src={coverUrl} alt="" className="mjb-vinyl-label-img" />
                  ) : (
                    <div className="mjb-vinyl-label-fallback">
                      <Music size={24} />
                    </div>
                  )}
                  <span className="mjb-vinyl-spindle" aria-hidden="true" />
                </div>
              </div>
            </button>

            {/* Pivoting SL 45 RPM Tonearm */}
            <div
              className={isPlaying ? 'mjb-tonearm is-engaged' : 'mjb-tonearm'}
              aria-hidden="true"
            >
              <div className="mjb-tonearm-pivot" />
              <div className="mjb-tonearm-rod" />
              <div className="mjb-tonearm-head">
                <span>SL 45</span>
              </div>
            </div>

            {/* Central Black Deck Shield with oval Marshall badge */}
            <div className="mjb-deck-cover-badge" aria-hidden="true">
              <span>Marshall</span>
            </div>
          </div>

          {/* Right Deck Plate: Glowing 3-digit Amber 7-Segment LED + Volume readout */}
          <div className="mjb-deck-side mjb-deck-right">
            <div className="mjb-led-housing">
              <div className="mjb-led-label">SELECTION</div>
              <div className="mjb-led-digits" aria-live="polite">
                {ledDisplay}
              </div>
            </div>
            <div className="mjb-coin-plate" aria-hidden="true">
              <span>FREE PLAY</span>
              <span>VOL {volVal}%</span>
            </div>
          </div>
        </div>

        {/* 3. Revolving Red-and-White Title-Strip Rack */}
        <div className="mjb-rack-section">
          <div className="mjb-rack-topbar">
            <div className="mjb-rack-tabs">
              {renderDesignPicker()}
              <button
                type="button"
                className={shelfFilter === 'all' ? 'mjb-shelf-tab is-active' : 'mjb-shelf-tab'}
                onClick={() => setShelfFilter('all')}
              >
                All ({numberedRecords.length})
              </button>
              {populatedMembers.length > 1 &&
                populatedMembers.map((m) => {
                  const active = Number(shelfFilter) === Number(m.id);
                  const cKey = colorKeyFromHex(m.color);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={active ? 'mjb-shelf-tab is-active' : 'mjb-shelf-tab'}
                      onClick={() => setShelfFilter(active ? 'all' : Number(m.id))}
                    >
                      <span className={`dot dot-${cKey}`} aria-hidden="true" />
                      <span>{m.name}</span>
                    </button>
                  );
                })}
            </div>

            {totalPages > 1 && (
              <div className="mjb-drum-pager">
                <button
                  type="button"
                  className="mjb-drum-btn"
                  onClick={() => setDrumPage((p) => (p - 1 + totalPages) % totalPages)}
                  aria-label="Previous title drum page"
                >
                  <ChevronLeft size={15} />
                </button>
                <span className="mjb-drum-page-num">
                  {drumPage + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  className="mjb-drum-btn"
                  onClick={() => setDrumPage((p) => (p + 1) % totalPages)}
                  aria-label="Next title drum page"
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            )}
          </div>

          <div className="mjb-strip-grid" role="list" aria-label="Jukebox title strips">
            {visibleRecords.map(({ item, code }) => {
              const isSelected = jukeboxSession?.item?.id === item.id;
              const isLoading = switchingCdId === item.id;
              const itemArt = isSafeLocalArtUrl(item.artProxyUrl) ? item.artProxyUrl : null;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  disabled={Boolean(switchingCdId)}
                  className={isSelected ? 'mjb-title-strip is-active' : 'mjb-title-strip'}
                  onClick={(e) => handleSwapCd(item, e)}
                  title={`${code}: ${item.title}${item.artist ? ` — ${item.artist}` : ''}`}
                >
                  <div className="mjb-strip-code">{code}</div>
                  <div className="mjb-strip-card">
                    <div className="mjb-strip-top truncate">
                      {item.artist || 'Various Artists'}
                    </div>
                    <div className="mjb-strip-bottom truncate">{item.title}</div>
                  </div>
                  {itemArt && (
                    <img src={itemArt} alt="" className="mjb-strip-thumb" loading="lazy" />
                  )}
                  {isLoading && (
                    <span className="mjb-strip-spin">
                      <Disc3 size={14} className="cd-icon-spin" />
                    </span>
                  )}
                </button>
              );
            })}

            {visibleRecords.length < STRIPS_PER_PAGE && (
              <button
                type="button"
                role="listitem"
                className="mjb-title-strip mjb-strip-add"
                onClick={() => {
                  if (onOpenAddToShelf) {
                    onOpenAddToShelf(shelfFilter !== 'all' ? Number(shelfFilter) : null);
                  } else if (onOpenShelf) {
                    onOpenShelf();
                  }
                }}
              >
                <div className="mjb-strip-code">+</div>
                <div className="mjb-strip-card">
                  <div className="mjb-strip-top">ADD RECORD</div>
                  <div className="mjb-strip-bottom">Browse Spotify</div>
                </div>
                <Plus size={16} className="mjb-strip-add-ic" />
              </button>
            )}
          </div>
        </div>

        {/* 4. Sloped Brushed-Gold Control Deck (Red Rocker + Gold-Capped Fluted Marshall Knobs) */}
        <div className="mjb-control-deck">
          <button
            type="button"
            className={isPlaying ? 'mjb-red-rocker is-on' : 'mjb-red-rocker'}
            disabled={busy}
            onClick={() => runTransport('toggle')}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            title={isPlaying ? 'Pause playback' : 'Start playback'}
          >
            <span>{isPlaying ? 'ON' : 'PLAY'}</span>
          </button>

          <div className="mjb-knobs-row" role="group" aria-label="Jukebox selection and playback knobs">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((d) => (
              <button
                key={d}
                type="button"
                className="mjb-knob-col"
                onClick={() => handleDigitKnob(d)}
                aria-label={`Select digit ${d}`}
              >
                <span className="mjb-knob-legend">{d}</span>
                <span className="mjb-knob-cap" />
              </button>
            ))}

            <button
              type="button"
              className="mjb-knob-col"
              onClick={handleClearCode}
              aria-label="Clear selection"
              title="Clear selection digits"
            >
              <span className="mjb-knob-legend">C</span>
              <span className="mjb-knob-cap is-clear" />
            </button>

            <span className="mjb-knob-divider" aria-hidden="true" />

            <button
              type="button"
              className="mjb-knob-col"
              disabled={busy}
              onClick={() => runTransport('previous')}
              aria-label="Previous track"
              title="Previous track"
            >
              <span className="mjb-knob-legend">
                <SkipBack size={11} />
              </span>
              <span className="mjb-knob-cap" />
            </button>

            <button
              type="button"
              className="mjb-knob-col"
              disabled={busy}
              onClick={() => runTransport('next')}
              aria-label="Next track"
              title="Next track"
            >
              <span className="mjb-knob-legend">
                <SkipForward size={11} />
              </span>
              <span className="mjb-knob-cap" />
            </button>

            <span className="mjb-knob-divider" aria-hidden="true" />

            <button
              type="button"
              className="mjb-knob-col"
              onClick={() => handleVolumeDelta(-3)}
              aria-label="Volume down"
              title="Volume down"
            >
              <span className="mjb-knob-legend">
                <Volume1 size={12} />
              </span>
              <span className="mjb-knob-cap is-vol" />
            </button>

            <button
              type="button"
              className="mjb-knob-col"
              onClick={() => handleVolumeDelta(3)}
              aria-label="Volume up"
              title="Volume up"
            >
              <span className="mjb-knob-legend">
                <Volume2 size={12} />
              </span>
              <span className="mjb-knob-cap is-vol" />
            </button>
          </div>
        </div>

        {/* 5. Black Pebble-Grain Tolex Apron with Backlit Script Logo + Now Playing */}
        <div className="mjb-apron">
          <div className="mjb-apron-left">
            <div className="mjb-now-title truncate">{trackTitle}</div>
            <div className="mjb-now-sub truncate">
              {[trackArtist, albumTitle].filter(Boolean).join(' · ') || 'Select a title strip above'}
            </div>
          </div>

          <div className="mjb-script-logo" aria-label="Marshall Vinyl Jukebox">
            Marshall
          </div>

          <div className="mjb-apron-right">
            {durationSec > 0 ? (
              <div className="mjb-seek-wrap">
                <span className="mjb-seek-time">{formatSec(displayPos)}</span>
                <input
                  type="range"
                  className="mjb-seek-slider"
                  min={0}
                  max={durationSec}
                  value={Math.min(displayPos, durationSec)}
                  aria-label="Track position"
                  onMouseDown={() => setSeeking(true)}
                  onTouchStart={() => setSeeking(true)}
                  onChange={(e) => setDisplayPos(Number(e.target.value))}
                  onMouseUp={(e) => handleSeekCommit(Number(e.currentTarget.value))}
                  onTouchEnd={(e) => handleSeekCommit(Number(e.currentTarget.value))}
                />
                <span className="mjb-seek-time">{formatSec(durationSec)}</span>
              </div>
            ) : (
              <div className="mjb-status-badge">{isPlaying ? 'NOW SPINNING' : 'READY'}</div>
            )}
          </div>
        </div>

        {/* 6. Warm-White Downlit Woven Marshall Speaker Grille Base */}
        <div className="mjb-grille-base" aria-hidden="true">
          <div className="mjb-grille-light" />
        </div>
      </div>
    </div>
  );
}
