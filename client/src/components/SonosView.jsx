import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  ChevronDown,
  ChevronRight,
  Disc3,
  Link2,
  ListMusic,
  Music,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Settings2,
  Shuffle,
  SkipBack,
  SkipForward,
  Speaker,
  Star,
  Trash2,
  Unlink2,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { api } from '../api';
import { ConfirmModal, Modal } from './Modal';
import { SpotifyToSonosCard } from './SpotifyView';
import {
  colorKeyFromHex,
  findSpotlightRoom,
  isSafeLocalArtUrl,
} from '../utils';

function parseHmsToSeconds(raw) {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'NOT_IMPLEMENTED') return 0;
  const parts = trimmed.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function formatSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function SonosView({
  sonosState,
  settings,
  members = [],
  nextUpRequest,
  onRefreshSonos,
  onRefreshBootstrap,
  onJukeboxUpdated,
  onToast,
  onError,
}) {
  const [selectedRoomId, setSelectedRoomId] = useState(null);
  const [optimisticDefaultRoom, setOptimisticDefaultRoom] = useState(null);
  const [savingDefaultRoomId, setSavingDefaultRoomId] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [editFavorites, setEditFavorites] = useState(false);
  const [confirmRemoveFav, setConfirmRemoveFav] = useState(null);
  const [removingFav, setRemovingFav] = useState(false);
  const [jukeboxCandidate, setJukeboxCandidate] = useState(null);
  const [jukeboxPreferAlbum, setJukeboxPreferAlbum] = useState(true);
  const [savingToJukebox, setSavingToJukebox] = useState(false);
  const [draftVolumes, setDraftVolumes] = useState({});
  const volumeTimers = useRef({});
  const [draftSeekSec, setDraftSeekSec] = useState(null);
  const [tickOffset, setTickOffset] = useState(0);
  const seekCommitTimer = useRef(null);

  // Interactive "Next Up" queue state (keyed by roomId)
  const [openQueueRoomId, setOpenQueueRoomId] = useState(null);
  const [queueByRoom, setQueueByRoom] = useState({});
  const [loadingQueueRoomId, setLoadingQueueRoomId] = useState(null);
  const [jumpingTrackKey, setJumpingTrackKey] = useState(null);
  const [searchFocused, setSearchFocused] = useState(false);

  const rooms = sonosState?.rooms || [];
  const favorites = sonosState?.favorites || [];

  const favouriteRoomName =
    optimisticDefaultRoom || settings?.defaultSonosRoom || sonosState?.defaultRoom || 'Dining Room';
  const favouriteRoomKey = favouriteRoomName.trim().toLowerCase();

  useEffect(() => {
    setOptimisticDefaultRoom(null);
  }, [settings?.defaultSonosRoom]);

  const defaultSpotlight = useMemo(
    () => findSpotlightRoom(sonosState, favouriteRoomName),
    [sonosState, favouriteRoomName]
  );

  const spotlight = useMemo(() => {
    if (selectedRoomId) {
      const found = rooms.find((r) => r.id === selectedRoomId);
      if (found) return found;
    }
    return defaultSpotlight;
  }, [rooms, selectedRoomId, defaultSpotlight]);

  useEffect(() => {
    return () => {
      for (const t of Object.values(volumeTimers.current)) {
        clearTimeout(t);
      }
      if (seekCommitTimer.current) {
        clearTimeout(seekCommitTimer.current);
      }
    };
  }, []);

  // Reset smooth local playback tick whenever fresh Sonos state arrives or room changes
  useEffect(() => {
    setTickOffset(0);
    setDraftSeekSec(null);
  }, [sonosState, selectedRoomId]);

  const spotDurationSec = parseHmsToSeconds(spotlight?.track?.duration);
  const spotBasePosSec = parseHmsToSeconds(spotlight?.track?.position);
  const spotPlayingForTick = spotlight?.transportState === 'PLAYING';

  // Smooth 1-second progress tick while playing (zero extra network traffic)
  useEffect(() => {
    if (!spotPlayingForTick || spotDurationSec <= 0) return undefined;
    const id = setInterval(() => {
      if (!document.hidden) {
        setTickOffset((prev) => prev + 1);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [spotPlayingForTick, spotDurationSec]);

  function commitSeek(roomId, sec) {
    const clamped = Math.max(0, Math.floor(sec));
    api
      .sonosSeek(roomId, clamped)
      .then(() => {
        setTimeout(() => onRefreshSonos(), 350);
      })
      .catch((err) => {
        onError(err.message || 'Could not seek playback');
      })
      .finally(() => {
        setDraftSeekSec(null);
      });
  }

  function handleSeekInput(roomId, rawVal) {
    const nextSec = Math.max(0, Math.min(spotDurationSec || 0, Math.round(Number(rawVal) || 0)));
    setDraftSeekSec(nextSec);
    if (seekCommitTimer.current) clearTimeout(seekCommitTimer.current);
    // Fallback debounce in case touch/drag ends without pointerup
    seekCommitTimer.current = setTimeout(() => {
      commitSeek(roomId, nextSec);
    }, 450);
  }

  function handleSeekRelease(roomId) {
    if (draftSeekSec === null) return;
    if (seekCommitTimer.current) {
      clearTimeout(seekCommitTimer.current);
      seekCommitTimer.current = null;
    }
    commitSeek(roomId, draftSeekSec);
  }

  const loadQueue = useCallback(
    async (roomId) => {
      if (!roomId) return;
      setLoadingQueueRoomId(roomId);
      try {
        const data = await api.getSonosQueue(roomId);
        setQueueByRoom((prev) => ({ ...prev, [roomId]: data }));
      } catch (err) {
        onError(err.message || 'Could not load Next Up playlist');
      } finally {
        setLoadingQueueRoomId((prev) => (prev === roomId ? null : prev));
      }
    },
    [onError]
  );

  const toggleQueueForRoom = useCallback(
    (roomId) => {
      if (!roomId) return;
      if (openQueueRoomId === roomId) {
        setOpenQueueRoomId(null);
        return;
      }
      setOpenQueueRoomId(roomId);
      loadQueue(roomId);
    },
    [openQueueRoomId, loadQueue]
  );

  // Respond when user taps "Next Up" on the top-bar pill OR taps music card on Screensaver
  useEffect(() => {
    if (!nextUpRequest?.roomId) return;
    setSelectedRoomId(nextUpRequest.roomId);
    if (nextUpRequest.openQueue !== false) {
      setOpenQueueRoomId(nextUpRequest.roomId);
      loadQueue(nextUpRequest.roomId);
    }
  }, [nextUpRequest, loadQueue]);

  // Auto-close Next Up drawer if the open room switches to a live radio/TV stream
  useEffect(() => {
    if (!openQueueRoomId) return;
    const openRoom = rooms.find((r) => r.id === openQueueRoomId);
    if (openRoom && openRoom.isLiveStream && !openRoom.usingQueue) {
      setOpenQueueRoomId(null);
      return;
    }
    const cached = queueByRoom[openQueueRoomId];
    if (
      openRoom &&
      cached &&
      openRoom.queueTrackNumber &&
      cached.currentTrackNumber !== openRoom.queueTrackNumber
    ) {
      loadQueue(openQueueRoomId);
    }
  }, [rooms, openQueueRoomId, queueByRoom, loadQueue]);

  async function handlePlayQueueTrack(roomId, item) {
    const key = `${roomId}:${item.trackNumber}`;
    setJumpingTrackKey(key);
    try {
      await api.sonosPlayQueueTrack(roomId, item.trackNumber);
      onToast(`Playing "${item.title}"`);
      setTimeout(() => {
        onRefreshSonos();
        loadQueue(roomId);
      }, 450);
    } catch (err) {
      onError(err.message || 'Could not play queued song');
    } finally {
      setJumpingTrackKey(null);
    }
  }

  async function handleToggleShuffle(room) {
    if (!room) return;
    const nextShuffle = !room.shuffle;
    setBusyId(`mode-${room.id}`);
    try {
      await api.sonosPlayMode(room.id, { shuffle: nextShuffle });
      onToast(`Shuffle ${nextShuffle ? 'on' : 'off'} (${room.name})`);
      setTimeout(() => onRefreshSonos(), 300);
    } catch (err) {
      onError(err.message || 'Could not toggle shuffle');
    } finally {
      setBusyId(null);
    }
  }

  async function handleCycleRepeat(room) {
    if (!room) return;
    const nextRepeat = room.repeat === 'off' ? 'all' : room.repeat === 'all' ? 'one' : 'off';
    const label = nextRepeat === 'all' ? 'Repeat all' : nextRepeat === 'one' ? 'Repeat one' : 'Repeat off';
    setBusyId(`mode-${room.id}`);
    try {
      await api.sonosPlayMode(room.id, { repeat: nextRepeat });
      onToast(`${label} (${room.name})`);
      setTimeout(() => onRefreshSonos(), 300);
    } catch (err) {
      onError(err.message || 'Could not change repeat mode');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRediscover() {
    setRefreshing(true);
    try {
      await api.refreshSonos();
      await onRefreshSonos();
      onToast('Sonos speakers refreshed');
    } catch (err) {
      onError(err.message || 'Could not refresh Sonos');
    } finally {
      setRefreshing(false);
    }
  }

  async function handleTransport(roomId, action) {
    setBusyId(roomId);
    try {
      await api.sonosTransport(roomId, action);
      setTimeout(() => onRefreshSonos(), 350);
    } catch (err) {
      onError(err.message || 'Could not control playback');
    } finally {
      setBusyId(null);
    }
  }

  function handleVolumeSlider(roomId, nextVol) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(nextVol) || 0)));
    setDraftVolumes((prev) => ({ ...prev, [roomId]: clamped }));

    if (volumeTimers.current[roomId]) {
      clearTimeout(volumeTimers.current[roomId]);
    }
    volumeTimers.current[roomId] = setTimeout(async () => {
      try {
        await api.sonosVolume(roomId, { volume: clamped });
        await onRefreshSonos();
      } catch (err) {
        onError(err.message || 'Could not set volume');
      } finally {
        setDraftVolumes((prev) => {
          const copy = { ...prev };
          delete copy[roomId];
          return copy;
        });
      }
    }, 180);
  }

  async function handleVolumeDelta(roomId, delta) {
    try {
      await api.sonosVolume(roomId, { delta });
      await onRefreshSonos();
    } catch (err) {
      onError(err.message || 'Could not change volume');
    }
  }

  async function handleMute(room) {
    setBusyId(room.id);
    try {
      await api.sonosMute(room.id, !room.muted);
      await onRefreshSonos();
    } catch (err) {
      onError(err.message || 'Could not toggle mute');
    } finally {
      setBusyId(null);
    }
  }

  async function handlePlayFavorite(fav) {
    if (!spotlight) return;
    setBusyId(`fav-${fav.id}`);
    try {
      await api.sonosFavorite(spotlight.id, fav.id);
      onToast(`Playing "${fav.title}" in ${spotlight.name}`);
      setTimeout(() => onRefreshSonos(), 500);
    } catch (err) {
      onError(err.message || 'Could not start favourite');
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRemoveFavorite() {
    if (!confirmRemoveFav) return;
    setRemovingFav(true);
    try {
      await api.sonosRemoveFavorite(confirmRemoveFav.id);
      onToast(`Removed "${confirmRemoveFav.title}" from Sonos Favourites`);
      setConfirmRemoveFav(null);
      await onRefreshSonos();
    } catch (err) {
      onError(err.message || 'Could not remove Sonos favourite');
    } finally {
      setRemovingFav(false);
    }
  }

  async function handleGroupToggle(room) {
    if (!spotlight) return;
    const isGroupedWithOther =
      !room.isCoordinator || (room.memberNames && room.memberNames.length > 1);
    const inSpotlightGroup =
      room.coordinatorId && spotlight.coordinatorId && room.coordinatorId === spotlight.coordinatorId;

    setBusyId(`grp-${room.id}`);
    try {
      if (inSpotlightGroup && room.id !== spotlight.id) {
        await api.sonosGroup(room.id, 'leave');
        onToast(`${room.name} left ${spotlight.name}`);
      } else if (isGroupedWithOther && room.id === spotlight.id) {
        await api.sonosGroup(room.id, 'leave');
        onToast(`${room.name} ungrouped`);
      } else if (isGroupedWithOther && !inSpotlightGroup) {
        await api.sonosGroup(room.id, 'leave');
        onToast(`${room.name} ungrouped`);
      } else {
        await api.sonosGroup(room.id, 'join', spotlight.id);
        onToast(`Grouped ${room.name} with ${spotlight.name}`);
      }
      setTimeout(() => onRefreshSonos(), 600);
    } catch (err) {
      onError(err.message || 'Could not change speaker group');
    } finally {
      setBusyId(null);
    }
  }

  const spotArt = isSafeLocalArtUrl(spotlight?.track?.artProxyUrl)
    ? spotlight.track.artProxyUrl
    : null;
  const spotVol =
    spotlight && draftVolumes[spotlight.id] !== undefined
      ? draftVolumes[spotlight.id]
      : spotlight?.volume ?? 0;
  const spotPlaying = spotlight?.transportState === 'PLAYING';
  const spotCurrentPosSec =
    draftSeekSec !== null
      ? draftSeekSec
      : spotDurationSec > 0
        ? Math.min(spotDurationSec, spotBasePosSec + tickOffset)
        : 0;
  const playingCount = rooms.filter((r) => r.transportState === 'PLAYING').length;
  const isSpotlightFavourite = Boolean(
    spotlight &&
      ((spotlight.name || '').trim().toLowerCase() === favouriteRoomKey ||
        (!rooms.some((r) => (r.name || '').trim().toLowerCase() === favouriteRoomKey) &&
          defaultSpotlight?.id === spotlight.id))
  );

  async function handleSetFavouriteRoom(room, event) {
    if (event) event.stopPropagation();
    if (!room?.name || savingDefaultRoomId) return;
    setOptimisticDefaultRoom(room.name);
    setSelectedRoomId(room.id);
    setSavingDefaultRoomId(room.id);
    try {
      await api.setDefaultSonosRoom(room.name);
      onToast(`${room.name} set as favourite top speaker`);
      await Promise.all([
        onRefreshBootstrap ? onRefreshBootstrap() : Promise.resolve(),
        onRefreshSonos ? onRefreshSonos() : Promise.resolve(),
      ]);
    } catch (err) {
      setOptimisticDefaultRoom(null);
      onError(err.message || 'Could not save favourite speaker');
    } finally {
      setSavingDefaultRoomId(null);
    }
  }

  async function handleConfirmAddToJukebox(member) {
    if (!jukeboxCandidate || savingToJukebox) return;
    setSavingToJukebox(true);
    try {
      const payload = jukeboxCandidate.fromSpotlight
        ? {
            uri: jukeboxPreferAlbum && jukeboxCandidate.album ? '' : jukeboxCandidate.uri || '',
            title:
              jukeboxPreferAlbum && jukeboxCandidate.album
                ? jukeboxCandidate.album
                : jukeboxCandidate.title,
            artist: jukeboxCandidate.artist || '',
            album: jukeboxCandidate.album || '',
            preferAlbum: Boolean(jukeboxPreferAlbum && jukeboxCandidate.album),
            itemType: jukeboxPreferAlbum && jukeboxCandidate.album ? 'album' : 'track',
            memberId: member.id,
          }
        : {
            uri: jukeboxCandidate.uri,
            title: jukeboxCandidate.title,
            artist: jukeboxCandidate.artist || '',
            itemType: jukeboxCandidate.itemType || 'album',
            artProxyUrl: jukeboxCandidate.artProxyUrl || '',
            trackCount: jukeboxCandidate.trackCount || null,
            previewTracks: jukeboxCandidate.previewTracks || [],
            memberId: member.id,
          };

      const res = await api.addJukeboxItem(payload);
      if (onJukeboxUpdated && Array.isArray(res?.items)) {
        onJukeboxUpdated(res.items);
      }
      const shelfLabel =
        member.role === 'family' || String(member.name || '').toLowerCase() === 'family'
          ? 'Family Shelf'
          : `${member.name}'s Shelf`;
      onToast(`Added "${payload.title}" to ${shelfLabel}`);
      setJukeboxCandidate(null);
    } catch (err) {
      onError(err.message || 'Could not add to Jukebox');
    } finally {
      setSavingToJukebox(false);
    }
  }

  return (
    <section
      className={searchFocused ? 'sonos-layout keyboard-open' : 'sonos-layout'}
      aria-label="House Sonos"
    >
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">House Sonos</h1>
          <span className="secondary">
            {rooms.length > 0
              ? `${rooms.length} room${rooms.length === 1 ? '' : 's'} connected${playingCount > 0 ? ` · ${playingCount} playing` : ''}`
              : 'Discovering speakers on your Wi-Fi…'}
          </span>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={refreshing}
          onClick={handleRediscover}
        >
          <RefreshCw size={17} />
          <span>{refreshing ? 'Refreshing…' : 'Refresh Speakers'}</span>
        </button>
      </div>

      {/* Spotlight Card (Dining Room by default) */}
      {spotlight ? (
        <div className={spotPlaying ? 'card sonos-spotlight is-playing' : 'card sonos-spotlight'}>
          <div className="sonos-art-lg">
            {spotArt ? <img src={spotArt} alt="" /> : <Music size={52} />}
            {spotPlaying && (
              <span className="sonos-art-live-badge" aria-hidden="true">
                <AudioLines size={14} />
              </span>
            )}
          </div>

          <div className="sonos-spot-meta">
            <div className="sonos-room-kicker">
              <Speaker size={15} />
              <span>{spotlight.name}</span>
              <button
                type="button"
                className={isSpotlightFavourite ? 'sonos-spot-star-btn is-starred' : 'sonos-spot-star-btn'}
                disabled={savingDefaultRoomId === spotlight.id}
                aria-pressed={isSpotlightFavourite}
                aria-label={
                  isSpotlightFavourite
                    ? `${spotlight.name} is your favourite top speaker`
                    : `Pin ${spotlight.name} as your favourite top speaker`
                }
                title={isSpotlightFavourite ? 'Favourite top speaker' : 'Pin as favourite top speaker'}
                onClick={(e) => handleSetFavouriteRoom(spotlight, e)}
              >
                <Star size={14} className="room-star-icon" />
                <span>{isSpotlightFavourite ? 'Favourite' : 'Pin to top'}</span>
              </button>
              <span className={spotPlaying ? 'sonos-state-tag live' : 'sonos-state-tag paused'}>
                {spotPlaying && <AudioLines size={13} />}
                <span>{spotPlaying ? 'Playing Now' : spotlight.transportState === 'PAUSED_PLAYBACK' ? 'Paused' : 'Idle'}</span>
              </span>
              {spotlight.track?.source && (
                <span className="sonos-source-tag">{spotlight.track.source}</span>
              )}
              {spotlight.memberNames && spotlight.memberNames.length > 1 && (
                <span className="sonos-state-tag">
                  Group: {spotlight.memberNames.join(' + ')}
                </span>
              )}
            </div>

            <h2 className="sonos-track-title truncate">
              {spotlight.track?.title || 'Ready to play'}
            </h2>
            <p className="sonos-track-artist truncate">
              {spotlight.track?.artist ||
                spotlight.track?.album ||
                spotlight.track?.source ||
                'Search Spotify or pick a Sonos Favourite below'}
            </p>

            {/* Draggable Song Position / Scrub Bar */}
            {spotDurationSec > 0 && (
              <div className="sonos-seek-row">
                <span className="sonos-time-label">{formatSec(spotCurrentPosSec)}</span>
                <input
                  type="range"
                  className="sonos-seek-slider"
                  min={0}
                  max={spotDurationSec}
                  value={spotCurrentPosSec}
                  aria-label="Song position"
                  onChange={(e) => handleSeekInput(spotlight.id, e.target.value)}
                  onPointerUp={() => handleSeekRelease(spotlight.id)}
                  onTouchEnd={() => handleSeekRelease(spotlight.id)}
                  onKeyUp={() => handleSeekRelease(spotlight.id)}
                />
                <span className="sonos-time-label">{formatSec(spotDurationSec)}</span>
              </div>
            )}

            <div className="sonos-transport-row">
              {!spotlight.isLiveStream && (
                <button
                  type="button"
                  className={spotlight.shuffle ? 'sonos-ctrl-btn mode-active' : 'sonos-ctrl-btn'}
                  disabled={busyId === `mode-${spotlight.id}`}
                  aria-pressed={Boolean(spotlight.shuffle)}
                  onClick={() => handleToggleShuffle(spotlight)}
                  aria-label={spotlight.shuffle ? 'Turn shuffle off' : 'Turn shuffle on'}
                  title={spotlight.shuffle ? 'Shuffle on' : 'Shuffle off'}
                >
                  <Shuffle size={19} />
                </button>
              )}

              {!spotlight.isLiveStream && (
                <button
                  type="button"
                  className="sonos-ctrl-btn"
                  disabled={busyId === spotlight.id}
                  onClick={() => handleTransport(spotlight.id, 'previous')}
                  aria-label="Previous track"
                >
                  <SkipBack size={22} />
                </button>
              )}

              <button
                type="button"
                className="sonos-play-btn"
                disabled={busyId === spotlight.id}
                onClick={() => handleTransport(spotlight.id, 'toggle')}
                aria-label={spotPlaying ? 'Pause' : 'Play'}
              >
                {spotPlaying ? <Pause size={26} /> : <Play size={26} />}
              </button>

              {!spotlight.isLiveStream && (
                <button
                  type="button"
                  className="sonos-ctrl-btn"
                  disabled={busyId === spotlight.id}
                  onClick={() => handleTransport(spotlight.id, 'next')}
                  aria-label="Next track"
                >
                  <SkipForward size={22} />
                </button>
              )}

              {!spotlight.isLiveStream && (
                <button
                  type="button"
                  className={
                    spotlight.repeat && spotlight.repeat !== 'off'
                      ? 'sonos-ctrl-btn mode-active'
                      : 'sonos-ctrl-btn'
                  }
                  disabled={busyId === `mode-${spotlight.id}`}
                  aria-pressed={Boolean(spotlight.repeat && spotlight.repeat !== 'off')}
                  onClick={() => handleCycleRepeat(spotlight)}
                  aria-label={`Repeat mode: ${spotlight.repeat || 'off'}`}
                  title={
                    spotlight.repeat === 'one'
                      ? 'Repeat one'
                      : spotlight.repeat === 'all'
                        ? 'Repeat all'
                        : 'Repeat off'
                  }
                >
                  {spotlight.repeat === 'one' ? <Repeat1 size={19} /> : <Repeat size={19} />}
                </button>
              )}

              {spotlight.usingQueue ? (
                <button
                  type="button"
                  className={
                    openQueueRoomId === spotlight.id
                      ? 'btn btn-sage btn-sm nextup-toggle-btn'
                      : 'btn btn-subtle btn-sm nextup-toggle-btn'
                  }
                  aria-expanded={openQueueRoomId === spotlight.id}
                  onClick={() => toggleQueueForRoom(spotlight.id)}
                >
                  <ListMusic size={16} />
                  <span>Next Up</span>
                  {openQueueRoomId === spotlight.id ? (
                    <ChevronDown size={15} />
                  ) : (
                    <ChevronRight size={15} />
                  )}
                </button>
              ) : spotlight.isLiveStream ? (
                <span className="sonos-source-tag">Live {spotlight.track?.source || 'Stream'}</span>
              ) : null}

              {spotlight.track?.title && !spotlight.isLiveStream && (
                <button
                  type="button"
                  className="btn btn-subtle btn-sm sonos-jukebox-add-btn"
                  onClick={() => {
                    setJukeboxPreferAlbum(Boolean(spotlight.track?.album));
                    setJukeboxCandidate({
                      fromSpotlight: true,
                      uri: spotlight.track?.spotifyUri || '',
                      title: spotlight.track.title,
                      artist: spotlight.track.artist || '',
                      album: spotlight.track.album || '',
                      artProxyUrl: spotlight.track.artProxyUrl || '',
                    });
                  }}
                >
                  <Disc3 size={15} />
                  <span>+ Jukebox</span>
                </button>
              )}

              <div className="sonos-volume-bar">
                <button
                  type="button"
                  className="sonos-ctrl-btn"
                  onClick={() => handleMute(spotlight)}
                  aria-label={spotlight.muted ? 'Unmute' : 'Mute'}
                >
                  {spotlight.muted ? <VolumeX size={20} /> : <Volume1 size={20} />}
                </button>
                <input
                  type="range"
                  className="volume-slider"
                  min={0}
                  max={100}
                  value={spotVol}
                  aria-label={`${spotlight.name} volume`}
                  onChange={(e) => handleVolumeSlider(spotlight.id, e.target.value)}
                />
                <span className="volume-num">{spotVol}</span>
                <button
                  type="button"
                  className="sonos-ctrl-btn"
                  onClick={() => handleVolumeDelta(spotlight.id, 2)}
                  aria-label="Volume up"
                >
                  <Volume2 size={20} />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="card empty-state">
          <Speaker size={32} />
          <p>No Sonos speakers found yet. Make sure the server is on the same Wi-Fi as your Sonos speakers, then tap Refresh Speakers.</p>
        </div>
      )}

      {/* All Discovered Rooms Grid */}
      {rooms.length > 0 && (
        <div>
          <h2 className="sonos-section-title">
            <span>All Rooms</span>
            <span className="muted">Tap a room to control · ★ pins it to the top player</span>
          </h2>
          <div className="rooms-grid">
            {rooms.map((room) => {
              const isSelected = spotlight?.id === room.id;
              const isFavourite =
                (room.name || '').trim().toLowerCase() === favouriteRoomKey ||
                (!rooms.some((r) => (r.name || '').trim().toLowerCase() === favouriteRoomKey) &&
                  defaultSpotlight?.id === room.id);
              const isPlaying = room.transportState === 'PLAYING';
              const isPaused = room.transportState === 'PAUSED_PLAYBACK';
              const vol = draftVolumes[room.id] !== undefined ? draftVolumes[room.id] : room.volume ?? 0;
              const roomArt = isSafeLocalArtUrl(room.track?.artProxyUrl) ? room.track.artProxyUrl : null;
              const roomDurSec = parseHmsToSeconds(room.track?.duration);
              const roomPosSec =
                roomDurSec > 0
                  ? Math.min(roomDurSec, parseHmsToSeconds(room.track?.position) + (isPlaying ? tickOffset : 0))
                  : 0;
              const inSpotGroup =
                spotlight &&
                room.coordinatorId &&
                spotlight.coordinatorId &&
                room.coordinatorId === spotlight.coordinatorId;
              const isGrouped =
                !room.isCoordinator || (room.memberNames && room.memberNames.length > 1);

              const cardClasses = [
                'card',
                'room-card',
                isSelected ? 'selected' : '',
                isPlaying ? 'is-playing' : '',
              ]
                .filter(Boolean)
                .join(' ');

              return (
                <div key={room.id} className={cardClasses}>
                  <div className="room-card-top">
                    <button
                      type="button"
                      className="room-art-thumb"
                      onClick={() => setSelectedRoomId(room.id)}
                      aria-label={`Select ${room.name}`}
                    >
                      {roomArt ? <img src={roomArt} alt="" loading="lazy" /> : <Music size={22} />}
                    </button>

                    <button
                      type="button"
                      className="room-name-btn"
                      onClick={() => setSelectedRoomId(room.id)}
                    >
                      <div className="room-name-row">
                        <span className="room-name truncate">{room.name}</span>
                        {isPlaying ? (
                          <span className="room-live-pill">
                            <AudioLines size={12} />
                            <span>Playing</span>
                          </span>
                        ) : isPaused ? (
                          <span className="room-paused-pill">Paused</span>
                        ) : null}
                      </div>
                      <div className="room-now truncate">
                        {room.track?.title
                          ? room.track.title
                          : isPlaying
                            ? 'Playing'
                            : 'Idle'}
                      </div>
                      {(room.track?.artist || room.track?.source) && (
                        <div className="room-artist truncate">
                          {[room.track?.artist, room.track?.source].filter(Boolean).join(' · ')}
                        </div>
                      )}
                      {isGrouped && room.memberNames && room.memberNames.length > 1 && (
                        <div className="room-group-members truncate">
                          Grouped: {room.memberNames.join(' + ')}
                        </div>
                      )}
                    </button>

                    <div className="room-card-top-controls">
                      <button
                        type="button"
                        className={isFavourite ? 'room-star-btn is-starred' : 'room-star-btn'}
                        disabled={savingDefaultRoomId === room.id}
                        aria-pressed={isFavourite}
                        onClick={(e) => handleSetFavouriteRoom(room, e)}
                        aria-label={
                          isFavourite
                            ? `${room.name} is your favourite top speaker`
                            : `Set ${room.name} as favourite top speaker`
                        }
                        title={isFavourite ? 'Favourite top speaker' : 'Set as favourite top speaker'}
                      >
                        <Star size={18} className="room-star-icon" />
                      </button>

                      <button
                        type="button"
                        className={isPlaying ? 'sonos-mini-btn play' : 'sonos-mini-btn'}
                        disabled={busyId === room.id}
                        onClick={() => handleTransport(room.id, 'toggle')}
                        aria-label={`${isPlaying ? 'Pause' : 'Play'} ${room.name}`}
                      >
                        {isPlaying ? <Pause size={18} /> : <Play size={18} />}
                      </button>
                    </div>
                  </div>

                  {roomDurSec > 0 && (
                    <div className="room-progress-row">
                      <span className="room-time-mini">{formatSec(roomPosSec)}</span>
                      <progress
                        className={isPlaying ? 'room-progress playing' : 'room-progress'}
                        value={roomPosSec}
                        max={roomDurSec}
                      />
                      <span className="room-time-mini">{formatSec(roomDurSec)}</span>
                    </div>
                  )}

                  <div className="sonos-volume-bar">
                    <button
                      type="button"
                      className="sonos-mini-btn"
                      onClick={() => handleMute(room)}
                      aria-label={`${room.muted ? 'Unmute' : 'Mute'} ${room.name}`}
                    >
                      {room.muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
                    </button>
                    <input
                      type="range"
                      className="volume-slider"
                      min={0}
                      max={100}
                      value={vol}
                      aria-label={`${room.name} volume`}
                      onChange={(e) => handleVolumeSlider(room.id, e.target.value)}
                    />
                    <span className="volume-num">{vol}</span>
                  </div>

                  <div className="room-card-actions">
                    {room.usingQueue ? (
                      <button
                        type="button"
                        className={
                          openQueueRoomId === room.id
                            ? 'btn btn-sage btn-sm'
                            : 'btn btn-subtle btn-sm'
                        }
                        aria-expanded={openQueueRoomId === room.id}
                        onClick={() => toggleQueueForRoom(room.id)}
                      >
                        <ListMusic size={15} />
                        <span>Next Up</span>
                      </button>
                    ) : room.isLiveStream ? (
                      <span className="sonos-source-tag">Live {room.track?.source || 'Stream'}</span>
                    ) : null}

                    {spotlight && room.id !== spotlight.id && (
                      <button
                        type="button"
                        className={inSpotGroup ? 'btn btn-sage btn-sm' : 'btn btn-subtle btn-sm'}
                        disabled={busyId === `grp-${room.id}`}
                        onClick={() => handleGroupToggle(room)}
                      >
                        {inSpotGroup ? (
                          <>
                            <Unlink2 size={16} />
                            <span>Leave {spotlight.name}</span>
                          </>
                        ) : isGrouped ? (
                          <>
                            <Unlink2 size={16} />
                            <span>Ungroup</span>
                          </>
                        ) : (
                          <>
                            <Link2 size={16} />
                            <span>Group with {spotlight.name}</span>
                          </>
                        )}
                      </button>
                    )}

                    {spotlight && room.id === spotlight.id && isGrouped && (
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        disabled={busyId === `grp-${room.id}`}
                        onClick={() => handleGroupToggle(room)}
                      >
                        <Unlink2 size={16} />
                        <span>Ungroup {room.name}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Spotify -> Play on Sonos */}
      <SpotifyToSonosCard
        sonosState={sonosState}
        members={members}
        onSelectRoomId={setSelectedRoomId}
        onRefreshSonos={onRefreshSonos}
        onJukeboxUpdated={onJukeboxUpdated}
        onAddToJukebox={(candidate) => {
          setJukeboxPreferAlbum(false);
          setJukeboxCandidate(candidate);
        }}
        onSearchFocusChange={setSearchFocused}
        onToast={onToast}
        onError={onError}
      />

      {/* One-Tap Sonos Favourites Grid */}
      {favorites.length > 0 && (
        <div>
          <div className="favorites-header">
            <h2 className="sonos-section-title">
              <span>Sonos Favourites</span>
              {spotlight && !editFavorites && (
                <span className="muted">Tap to play in {spotlight.name}</span>
              )}
              {editFavorites && <span className="muted">Tap trash icon to remove</span>}
            </h2>
            <button
              type="button"
              className={editFavorites ? 'btn btn-secondary btn-sm' : 'btn btn-subtle btn-sm'}
              onClick={() => setEditFavorites((v) => !v)}
            >
              <Settings2 size={15} />
              <span>{editFavorites ? 'Done' : 'Edit'}</span>
            </button>
          </div>
          <div className="favorites-grid">
            {favorites.map((fav) => {
              const favArt = isSafeLocalArtUrl(fav.artProxyUrl) ? fav.artProxyUrl : null;
              return (
                <div
                  key={fav.id}
                  className={editFavorites ? 'favorite-card-wrap is-editing' : 'favorite-card-wrap'}
                >
                  <button
                    type="button"
                    className="favorite-card"
                    disabled={!spotlight || editFavorites || busyId === `fav-${fav.id}`}
                    onClick={() => handlePlayFavorite(fav)}
                  >
                    <div className="favorite-art">
                      {favArt ? <img src={favArt} alt="" /> : <Music size={20} />}
                    </div>
                    <div className="favorite-title">{fav.title}</div>
                  </button>
                  {editFavorites && (
                    <button
                      type="button"
                      className="favorite-del-btn"
                      aria-label={`Remove ${fav.title} from Sonos Favourites`}
                      onClick={() => setConfirmRemoveFav(fav)}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Floating Next Up Playlist Modal (never shifts room cards) */}
      {(() => {
        const queueRoom = openQueueRoomId
          ? rooms.find((r) => r.id === openQueueRoomId) || null
          : null;
        const queueData = queueRoom ? queueByRoom[queueRoom.id] : null;
        const isLoading = Boolean(queueRoom && loadingQueueRoomId === queueRoom.id);
        const trackTotal =
          typeof queueData?.total === 'number' ? ` (${queueData.total})` : '';
        return (
          <Modal
            open={Boolean(queueRoom)}
            title={queueRoom ? `Next Up · ${queueRoom.name}${trackTotal}` : 'Next Up'}
            onClose={() => setOpenQueueRoomId(null)}
            headerAction={
              queueRoom ? (
                <button
                  type="button"
                  className="btn btn-subtle btn-sm"
                  disabled={isLoading}
                  onClick={() => loadQueue(queueRoom.id)}
                >
                  <RefreshCw size={14} />
                  <span>{isLoading ? 'Loading…' : 'Refresh'}</span>
                </button>
              ) : null
            }
          >
            {isLoading && !queueData ? (
              <div className="nextup-empty">Loading playlist…</div>
            ) : (queueData?.items || []).length === 0 ? (
              <div className="nextup-empty">
                No queued songs right now (live radio or empty queue). Play a Spotify playlist or album to browse Next Up.
              </div>
            ) : (
              <div className="nextup-list nextup-list-modal">
                {(queueData?.items || []).map((qItem) => {
                  const qArt = isSafeLocalArtUrl(qItem.artProxyUrl) ? qItem.artProxyUrl : null;
                  const jumpKey = `${queueRoom.id}:${qItem.trackNumber}`;
                  const isJumping = jumpingTrackKey === jumpKey;
                  return (
                    <button
                      key={qItem.id}
                      type="button"
                      className={qItem.isCurrent ? 'nextup-row is-current' : 'nextup-row'}
                      disabled={Boolean(jumpingTrackKey)}
                      onClick={() => handlePlayQueueTrack(queueRoom.id, qItem)}
                    >
                      <span className="nextup-num">
                        {qItem.isCurrent ? <AudioLines size={15} /> : qItem.trackNumber}
                      </span>
                      <span className="nextup-art">
                        {qArt ? <img src={qArt} alt="" loading="lazy" /> : <Music size={15} />}
                      </span>
                      <span className="nextup-meta">
                        <span className="nextup-track truncate">{qItem.title}</span>
                        {qItem.artist && (
                          <span className="nextup-artist truncate">{qItem.artist}</span>
                        )}
                      </span>
                      <span className="nextup-status">
                        {isJumping ? 'Starting…' : qItem.isCurrent ? 'Now Playing' : 'Play'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </Modal>
        );
      })()}

      <Modal
        open={Boolean(jukeboxCandidate)}
        title="Add to Whose Jukebox?"
        onClose={() => !savingToJukebox && setJukeboxCandidate(null)}
      >
        {jukeboxCandidate && (
          <div className="jukebox-pick-modal">
            <div className="jukebox-pick-preview">
              <div className="jukebox-search-art">
                {isSafeLocalArtUrl(jukeboxCandidate.artProxyUrl) ? (
                  <img src={jukeboxCandidate.artProxyUrl} alt="" />
                ) : (
                  <Disc3 size={22} />
                )}
              </div>
              <div className="jukebox-search-info">
                <div className="jukebox-search-name truncate">
                  {jukeboxCandidate.fromSpotlight && jukeboxPreferAlbum && jukeboxCandidate.album
                    ? jukeboxCandidate.album
                    : jukeboxCandidate.title}
                </div>
                {jukeboxCandidate.artist && (
                  <div className="jukebox-search-sub truncate">{jukeboxCandidate.artist}</div>
                )}
              </div>
            </div>

            {jukeboxCandidate.fromSpotlight && jukeboxCandidate.album && (
              <div className="btn-row">
                <button
                  type="button"
                  className={jukeboxPreferAlbum ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                  onClick={() => setJukeboxPreferAlbum(true)}
                >
                  Full Album ({jukeboxCandidate.album})
                </button>
                <button
                  type="button"
                  className={!jukeboxPreferAlbum ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                  onClick={() => setJukeboxPreferAlbum(false)}
                >
                  Just This Song
                </button>
              </div>
            )}

            <div className="field-label">Tap a family member’s shelf:</div>
            <div className="jukebox-pick-member-grid">
              {(members || []).map((m) => {
                const cKey = colorKeyFromHex(m.color);
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`jukebox-pick-member-btn chip-border-${cKey}`}
                    disabled={savingToJukebox}
                    onClick={() => handleConfirmAddToJukebox(m)}
                  >
                    <span className={`dot dot-${cKey}`} aria-hidden="true" />
                    <span>{m.name}</span>
                    <Plus size={15} />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={Boolean(confirmRemoveFav)}
        title="Remove Sonos Favourite"
        message={`Delete "${confirmRemoveFav?.title || ''}" from your Sonos Favourites?`}
        confirmLabel="Remove"
        busy={removingFav}
        onConfirm={handleConfirmRemoveFavorite}
        onCancel={() => setConfirmRemoveFav(null)}
      />
    </section>
  );
}
