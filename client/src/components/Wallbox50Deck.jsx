import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Disc3,
  ListMusic,
  Music,
  Pause,
  Play,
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

const CARDS_PER_SPREAD = 6; // Authentic Remix 50: 2 columns x 3 album cards per flip-book spread

export function Wallbox50Deck({
  variant = 'amber', // 'amber' | 'neon'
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
  const [spreadIdx, setSpreadIdx] = useState(0);
  const [flipAnim, setFlipAnim] = useState('');
  const [typedCode, setTypedCode] = useState('');
  const codeClearTimerRef = useRef(null);
  const flipTimerRef = useRef(null);

  // Authentic Sound Leisure 50-CD numbering: 100 – 149
  const numberedCds = useMemo(
    () =>
      (shelfCds || []).map((item, idx) => ({
        item,
        code: String(100 + idx),
        idx,
      })),
    [shelfCds]
  );

  const totalSpreads = Math.max(1, Math.ceil((numberedCds.length + 1) / CARDS_PER_SPREAD));

  useEffect(() => {
    setSpreadIdx(0);
  }, [shelfFilter]);

  useEffect(() => {
    if (spreadIdx >= totalSpreads) setSpreadIdx(Math.max(0, totalSpreads - 1));
  }, [spreadIdx, totalSpreads]);

  useEffect(() => {
    return () => {
      if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
      if (flipTimerRef.current) clearTimeout(flipTimerRef.current);
    };
  }, []);

  const spreadStart = spreadIdx * CARDS_PER_SPREAD;
  const leftCards = [0, 1, 2].map((offset) => numberedCds[spreadStart + offset] || null);
  const rightCards = [3, 4, 5].map((offset) => numberedCds[spreadStart + offset] || null);

  const activeEntry = useMemo(
    () => numberedCds.find((c) => c.item.id === jukeboxSession?.item?.id) || null,
    [numberedCds, jukeboxSession?.item?.id]
  );

  const activeDiscSlot = activeEntry ? activeEntry.idx % 34 : 16;

  const ledDisplay = useMemo(() => {
    if (typedCode) return typedCode.padEnd(3, '_');
    if (activeEntry) return activeEntry.code;
    if (Number.isInteger(room?.queueTrackNumber) && room.queueTrackNumber > 0) {
      return String(room.queueTrackNumber).padStart(2, '0');
    }
    return '01';
  }, [typedCode, activeEntry, room?.queueTrackNumber]);

  function triggerFlip(dir) {
    if (totalSpreads <= 1) return;
    if (flipTimerRef.current) clearTimeout(flipTimerRef.current);
    setFlipAnim(dir > 0 ? 'is-flip-next' : 'is-flip-prev');
    setSpreadIdx((p) => (p + dir + totalSpreads) % totalSpreads);
    flipTimerRef.current = setTimeout(() => setFlipAnim(''), 260);
  }

  function handleKeyDigit(digit) {
    if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
    const next = `${typedCode}${digit}`.slice(0, 3);
    setTypedCode(next);

    if (next.length === 3) {
      const match = numberedCds.find((c) => c.code === next);
      if (match) {
        handleSwapCd(match.item, { stopPropagation: () => {} });
        if (onToast) onToast(`Selecting CD ${next}: ${match.item.title}`);
      } else if (onToast) {
        onToast(`No CD in slot ${next} (try 100–${99 + Math.max(1, numberedCds.length)})`);
      }
      codeClearTimerRef.current = setTimeout(() => setTypedCode(''), 1400);
    } else {
      codeClearTimerRef.current = setTimeout(() => setTypedCode(''), 4000);
    }
  }

  function handleKeyClear() {
    if (codeClearTimerRef.current) clearTimeout(codeClearTimerRef.current);
    setTypedCode('');
  }

  const volVal = draftVolume !== null ? draftVolume : Number(room?.volume ?? 0);
  const isNeon = variant === 'neon';

  function renderAlbumCard(entry, slotCode, isFirstEmptySlot) {
    if (!entry) {
      if (isFirstEmptySlot) {
        return (
          <button
            key={`add-${slotCode}`}
            type="button"
            className="wb50-card wb50-card-add"
            onClick={() => {
              if (onOpenAddToShelf) {
                onOpenAddToShelf(shelfFilter !== 'all' ? Number(shelfFilter) : null);
              } else if (onOpenShelf) {
                onOpenShelf();
              }
            }}
          >
            <Plus size={20} />
            <span className="wb50-add-title">ADD CD TO WALLBOX</span>
            <span className="wb50-add-sub">Search Spotify</span>
          </button>
        );
      }
      return (
        <div key={`empty-${slotCode}`} className="wb50-card wb50-card-empty" aria-hidden="true">
          <span className="wb50-empty-slot">SLOT {slotCode}</span>
        </div>
      );
    }

    const { item, code } = entry;
    const isSelected = jukeboxSession?.item?.id === item.id;
    const isLoading = switchingCdId === item.id;
    const art = isSafeLocalArtUrl(item.artProxyUrl) ? item.artProxyUrl : null;
    const tracks = Array.isArray(item.previewTracks) ? item.previewTracks.slice(0, 5) : [];

    return (
      <button
        key={item.id}
        type="button"
        disabled={Boolean(switchingCdId)}
        className={isSelected ? 'wb50-card is-active' : 'wb50-card'}
        onClick={(e) => handleSwapCd(item, e)}
        title={`${code}: ${item.title}${item.artist ? ` — ${item.artist}` : ''}`}
      >
        <div className="wb50-card-sunburst" aria-hidden="true" />
        <div className="wb50-card-head">
          {art && <img src={art} alt="" className="wb50-card-art" loading="lazy" />}
          <div className="wb50-card-titles">
            <div className="wb50-card-artist truncate">{item.artist || 'Various Artists'}</div>
            <div className="wb50-card-album truncate">{item.title}</div>
          </div>
          {isLoading && <Disc3 size={14} className="cd-icon-spin wb50-card-spin" />}
        </div>

        <div className="wb50-card-tracks">
          {tracks.length > 0 ? (
            tracks.map((tr, i) => (
              <div key={i} className="wb50-track-line truncate">
                <span className="wb50-track-num">{String(i + 1).padStart(2, '0')}</span>
                <span>{tr}</span>
              </div>
            ))
          ) : (
            <div className="wb50-track-empty">
              {item.trackCount ? `${item.trackCount} tracks · Tap to spin` : 'Tap card to play on Sonos'}
            </div>
          )}
        </div>
      </button>
    );
  }

  // Locate first empty slot on current spread so "+ Add CD" appears cleanly once
  const firstEmptyOffset = [0, 1, 2, 3, 4, 5].find((off) => !numberedCds[spreadStart + off]);

  return (
    <div className={`wb50-stage ${isNeon ? 'is-neon' : 'is-amber'}`}>
      <div className="wb50-cabinet">
        {/* Compact Cabinet Header Bar: Design Picker + Family Book Tabs + Spread Counter */}
        <div className="wb50-top-strip">
          <div className="wb50-top-tabs">
            {renderDesignPicker()}
            <button
              type="button"
              className={shelfFilter === 'all' ? 'wb50-tab is-active' : 'wb50-tab'}
              onClick={() => setShelfFilter('all')}
            >
              All ({numberedCds.length})
            </button>
            {populatedMembers.length > 1 &&
              populatedMembers.map((m) => {
                const active = Number(shelfFilter) === Number(m.id);
                const cKey = colorKeyFromHex(m.color);
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={active ? 'wb50-tab is-active' : 'wb50-tab'}
                    onClick={() => setShelfFilter(active ? 'all' : Number(m.id))}
                  >
                    <span className={`dot dot-${cKey}`} aria-hidden="true" />
                    <span>{m.name}</span>
                  </button>
                );
              })}
          </div>
          <div className="wb50-spread-meta">
            <span>REMIX 50 WALLBOX</span>
            <span>
              PAGE {spreadIdx + 1} / {totalSpreads}
            </span>
          </div>
        </div>

        {/* 1. TOP WINDOW — Backlit Flip-Book Album Display */}
        <div className={`wb50-book-window ${flipAnim}`}>
          <div className="wb50-book-top-lamp" aria-hidden="true" />

          {/* Left Instruction / Welcome Side Panel */}
          <div className="wb50-side-panel" aria-hidden="true">
            <div className="wb50-side-tile is-inst">
              <strong>HOW TO SELECT</strong>
              <span>1. TAP ANY CD CARD</span>
              <span>2. OR PUNCH 100–149</span>
            </div>
            <div className="wb50-side-tile is-welcome">
              <span>WELCOME TO</span>
              <strong>FAMILY HUB</strong>
              <span>JUKEBOX!</span>
            </div>
            <div className="wb50-side-tile is-free">
              <strong>FREE PLAY!</strong>
            </div>
          </div>

          {/* Left Stacked Hinged Page Edges */}
          <div className="wb50-page-stack is-left" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>

          {/* Left Page Column (3 album cards) */}
          <div className="wb50-page-col">
            {leftCards.map((entry, rowIdx) =>
              renderAlbumCard(
                entry,
                String(100 + spreadStart + rowIdx),
                firstEmptyOffset === rowIdx
              )
            )}
          </div>

          {/* Central Black Vertical Spine with Red-Triangle 3-Digit Disc Numbers */}
          <div className="wb50-spine" aria-hidden="true">
            {[0, 1, 2].map((rowIdx) => {
              const lCode = String(100 + spreadStart + rowIdx);
              const rCode = String(100 + spreadStart + 3 + rowIdx);
              return (
                <div key={rowIdx} className="wb50-spine-pair">
                  <div className="wb50-spine-num is-left">
                    {lCode.split('').map((ch, i) => (
                      <span key={i}>{ch}</span>
                    ))}
                  </div>
                  <div className="wb50-spine-divider" />
                  <div className="wb50-spine-num is-right">
                    {rCode.split('').map((ch, i) => (
                      <span key={i}>{ch}</span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right Page Column (3 album cards) */}
          <div className="wb50-page-col">
            {rightCards.map((entry, rowIdx) =>
              renderAlbumCard(
                entry,
                String(100 + spreadStart + 3 + rowIdx),
                firstEmptyOffset === 3 + rowIdx
              )
            )}
          </div>

          {/* Right Stacked Hinged Page Edges */}
          <div className="wb50-page-stack is-right" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>

          {/* Right Welcome Side Panel */}
          <div className="wb50-side-panel" aria-hidden="true">
            <div className="wb50-side-tile is-inst">
              <strong>50-CD RACK</strong>
              <span>HI-FI STEREO</span>
              <span>SONOS LINKED</span>
            </div>
            <div className="wb50-side-tile is-welcome">
              <span>NOW SPINNING</span>
              <strong>{isPlaying ? 'LIVE' : 'READY'}</strong>
              <span>{roomLabel}</span>
            </div>
            <div className="wb50-side-tile is-free">
              <strong>FREE PLAY!</strong>
            </div>
          </div>
        </div>

        {/* 2. MIDDLE CONTROL STRIP — 3-Digit Amber LED + 11 Square Keys (1-0, C) + 2 Red Flip Buttons */}
        <div className="wb50-ctrl-strip">
          <div className="wb50-led-window" aria-live="polite" title="Selected disc / track">
            <span>{ledDisplay}</span>
          </div>

          <div className="wb50-keypad" role="group" aria-label="Wallbox disc selection keypad">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((d) => (
              <button
                key={d}
                type="button"
                className="wb50-key"
                onClick={() => handleKeyDigit(d)}
                aria-label={`Digit ${d}`}
              >
                {d}
              </button>
            ))}
            <button
              type="button"
              className="wb50-key is-clear"
              onClick={handleKeyClear}
              aria-label="Clear selection"
              title="Clear digits"
            >
              C
            </button>
          </div>

          <div className="wb50-red-flippers" role="group" aria-label="Flip album pages">
            <button
              type="button"
              className="wb50-red-btn"
              disabled={totalSpreads <= 1}
              onClick={() => triggerFlip(-1)}
              aria-label="Previous flip-book page"
              title="Flip page left"
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              className="wb50-red-btn"
              disabled={totalSpreads <= 1}
              onClick={() => triggerFlip(1)}
              aria-label="Next flip-book page"
              title="Flip page right"
            >
              <ChevronRight size={18} />
            </button>
          </div>
        </div>

        {/* 3. BOTTOM WINDOW — Illuminated 50-CD Carousel + Theme Glass + Now Playing Deck */}
        <div className="wb50-carousel-window">
          {/* Theme-specific backlit glass background */}
          {isNeon ? (
            <div className="wb50-glass-neon" aria-hidden="true">
              <div className="wb50-neon-grid" />
              <div className="wb50-neon-sun" />
              <div className="wb50-neon-script">Throwback</div>
            </div>
          ) : (
            <div className="wb50-glass-amber" aria-hidden="true">
              <div className="wb50-amber-pillars" />
              <div className="wb50-amber-glow" />
            </div>
          )}

          {/* Left: Motor Housing ('SOUND' badge + Spinning Metallic Flywheel) + 50-CD Silver Rack */}
          <div className="wb50-mech-wrap" aria-hidden="true">
            <div className="wb50-motor-box">
              <div className="wb50-sound-oval">SOUND</div>
              <div className={isPlaying ? 'wb50-flywheel is-spinning' : 'wb50-flywheel'}>
                <span className="wb50-flywheel-hub" />
              </div>
            </div>

            <div className="wb50-cd-rack">
              {Array.from({ length: 34 }).map((_, idx) => (
                <span
                  key={idx}
                  className={
                    idx === activeDiscSlot && isPlaying
                      ? 'wb50-rack-cd is-pulled'
                      : 'wb50-rack-cd'
                  }
                />
              ))}
            </div>
          </div>

          {/* Right: Integrated Now Playing & Tactile Transport Panel inside the Illuminated Window */}
          <div className="wb50-now-panel">
            <div className="wb50-now-top">
              <div className="wb50-now-cover-wrap">
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt=""
                    className={isPlaying ? 'wb50-now-disc is-spinning' : 'wb50-now-disc'}
                  />
                ) : (
                  <div className="wb50-now-disc wb50-now-disc-empty">
                    <Music size={22} />
                  </div>
                )}
              </div>

              <div className="wb50-now-meta">
                <div className="wb50-now-badges">
                  <div className="cd-speaker-anchor" ref={speakerMenuRef}>
                    <button
                      type="button"
                      className="wb50-speaker-pill"
                      onClick={() => setSpeakerMenuOpen((v) => !v)}
                      aria-expanded={speakerMenuOpen}
                    >
                      <span className={isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'} />
                      <span className="truncate">{roomLabel}</span>
                      {allSpeakerChoices.length > 1 &&
                        (speakerMenuOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />)}
                    </button>
                    {renderSpeakerPopover()}
                  </div>

                  {room && (room.usingQueue || activeQueueItems.length > 0) && (
                    <button type="button" className="wb50-upnext-btn" onClick={onOpenNextUp}>
                      <ListMusic size={13} />
                      <span className="truncate">
                        {nextUpTrack ? nextUpTrack.title : 'Up Next'}
                      </span>
                    </button>
                  )}
                </div>

                <div className="wb50-now-title truncate">{trackTitle}</div>
                <div className="wb50-now-artist truncate">
                  {[trackArtist, albumTitle].filter(Boolean).join(' · ')}
                </div>
              </div>
            </div>

            {durationSec > 0 && (
              <div className="wb50-seek-row">
                <span>{formatSec(displayPos)}</span>
                <input
                  type="range"
                  className="wb50-seek-slider"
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
                <span>{formatSec(durationSec)}</span>
              </div>
            )}

            <div className="wb50-transport-bar">
              <div className="wb50-transport-btns">
                <button
                  type="button"
                  className="wb50-tbtn"
                  disabled={busy}
                  onClick={() => runTransport('previous')}
                  aria-label="Previous track"
                >
                  <SkipBack size={17} />
                </button>
                <button
                  type="button"
                  className="wb50-tbtn is-play"
                  disabled={busy}
                  onClick={() => runTransport('toggle')}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                >
                  {isPlaying ? <Pause size={19} /> : <Play size={19} />}
                </button>
                <button
                  type="button"
                  className="wb50-tbtn"
                  disabled={busy}
                  onClick={() => runTransport('next')}
                  aria-label="Next track"
                >
                  <SkipForward size={17} />
                </button>
              </div>

              {room && (
                <div className="wb50-vol-group">
                  <button
                    type="button"
                    className="wb50-tbtn"
                    onClick={() => handleVolumeDelta(-3)}
                    aria-label="Volume down"
                  >
                    <Volume1 size={16} />
                  </button>
                  <span className="wb50-vol-val">{volVal}%</span>
                  <button
                    type="button"
                    className="wb50-tbtn"
                    onClick={() => handleVolumeDelta(3)}
                    aria-label="Volume up"
                  >
                    <Volume2 size={16} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
