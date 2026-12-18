import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Disc3,
  ExternalLink,
  Library,
  ListMusic,
  Music,
  Play,
  RefreshCw,
  Search,
  Speaker,
  X,
} from 'lucide-react';
import { api } from '../api';
import { Modal } from './Modal';
import { colorKeyFromHex, formatDuration, isSafeSpotifyArtUrl } from '../utils';

export function buildPlayTargets(rooms) {
  const seen = new Set();
  const list = [];
  for (const room of rooms || []) {
    const coordId = room.coordinatorId || room.id;
    if (seen.has(coordId)) continue;
    seen.add(coordId);
    const coord = (rooms || []).find((r) => r.id === coordId) || room;
    const memberNames =
      Array.isArray(coord.memberNames) && coord.memberNames.length > 0
        ? coord.memberNames
        : [coord.name];
    list.push({
      id: coord.id,
      label: memberNames.length > 1 ? memberNames.join(' + ') : coord.name,
      isGroup: memberNames.length > 1,
      isPlaying: coord.transportState === 'PLAYING',
    });
  }
  return list;
}

export function SpotifyToSonosCard({
  sonosState,
  members = [],
  onSelectRoomId,
  onRefreshSonos,
  onJukeboxUpdated,
  onAddToJukebox,
  onSearchFocusChange,
  onToast,
  onError,
  standalone = false,
}) {
  const [spotifyStatus, setSpotifyStatus] = useState({
    loading: true,
    configured: false,
    authenticated: false,
    error: false,
  });
  const [spotifyQuery, setSpotifyQuery] = useState('');
  const [spotifyFilter, setSpotifyFilter] = useState('albums');
  const [spotifySearching, setSpotifySearching] = useState(false);
  const [spotifyResults, setSpotifyResults] = useState(null);
  const [playingUri, setPlayingUri] = useState(null);
  const [expandedPlayUri, setExpandedPlayUri] = useState(null);
  const [jukeboxCandidate, setJukeboxCandidate] = useState(null);
  const [savingToJukebox, setSavingToJukebox] = useState(false);

  const searchAbortRef = useRef(null);
  const lastSearchedQueryRef = useRef('');
  const spotifyCardRef = useRef(null);
  const scrollTimerRef = useRef(null);

  const rooms = sonosState?.rooms || [];
  const playTargets = useMemo(() => buildPlayTargets(rooms), [rooms]);

  const loadSpotifyStatus = useCallback(async () => {
    setSpotifyStatus((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const status = await api.getSpotifyStatus();
      setSpotifyStatus({
        loading: false,
        configured: Boolean(status?.configured),
        authenticated: Boolean(status?.authenticated),
        error: false,
      });
    } catch {
      setSpotifyStatus({
        loading: false,
        configured: false,
        authenticated: false,
        error: true,
      });
    }
  }, []);

  useEffect(() => {
    loadSpotifyStatus();
  }, [loadSpotifyStatus]);

  const runSpotifySearch = useCallback(
    async (rawQuery, { silentError = false } = {}) => {
      const q = rawQuery.trim();
      if (!q) return;

      if (searchAbortRef.current) {
        searchAbortRef.current.abort();
      }
      const controller = new AbortController();
      searchAbortRef.current = controller;
      lastSearchedQueryRef.current = q;

      setSpotifySearching(true);
      try {
        const data = await api.searchSpotify(q, 10, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setSpotifyResults(data);
        setSpotifyFilter((prevFilter) => {
          const currentList = data?.[prevFilter] || [];
          if (currentList.length > 0) return prevFilter;
          if ((data?.albums || []).length > 0) return 'albums';
          if ((data?.playlists || []).length > 0) return 'playlists';
          if ((data?.tracks || []).length > 0) return 'tracks';
          return prevFilter;
        });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (!silentError) {
          onError && onError(err.message || 'Spotify search failed');
        }
      } finally {
        if (searchAbortRef.current === controller) {
          setSpotifySearching(false);
        }
      }
    },
    [onError]
  );

  // Auto-suggest / live search after 3 characters typed
  useEffect(() => {
    if (!spotifyStatus.authenticated) return undefined;
    const q = spotifyQuery.trim();
    if (q.length === 0) {
      if (searchAbortRef.current) searchAbortRef.current.abort();
      lastSearchedQueryRef.current = '';
      setSpotifyResults(null);
      setSpotifySearching(false);
      return undefined;
    }
    if (q.length < 3 || q === lastSearchedQueryRef.current) {
      return undefined;
    }
    const timer = setTimeout(() => {
      runSpotifySearch(q, { silentError: true });
    }, 350);
    return () => clearTimeout(timer);
  }, [spotifyQuery, spotifyStatus.authenticated, runSpotifySearch]);

  useEffect(() => {
    return () => {
      if (searchAbortRef.current) searchAbortRef.current.abort();
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  function handleSearchFocus() {
    if (onSearchFocusChange) onSearchFocusChange(true);
    if (!standalone) {
      const scrollToSearch = () => {
        if (spotifyCardRef.current) {
          spotifyCardRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      };
      requestAnimationFrame(scrollToSearch);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = setTimeout(scrollToSearch, 320);
    }
  }

  function handleSearchBlur() {
    if (scrollTimerRef.current) {
      clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = null;
    }
    scrollTimerRef.current = setTimeout(() => {
      if (onSearchFocusChange) onSearchFocusChange(false);
    }, 250);
  }

  async function handleSpotifySearch(e) {
    e.preventDefault();
    const q = spotifyQuery.trim();
    if (!q) return;
    await runSpotifySearch(q, { silentError: false });
  }

  async function handlePlaySpotify(item, target) {
    if (!target || !item?.uri) return;
    setExpandedPlayUri(null);
    setPlayingUri(item.uri);
    if (onSelectRoomId) onSelectRoomId(target.id);
    const artistLabel = item.artist || item.owner || '';
    try {
      await api.playSpotifyOnSonos(target.id, item.uri, item.name, artistLabel);
      onToast && onToast(`Playing "${item.name}" on ${target.label}`);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 600);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 1800);
    } catch (err) {
      onError && onError(err.message || `Could not play on ${target.label}`);
    } finally {
      setPlayingUri(null);
    }
  }

  async function handleConfirmLocalAddToJukebox(member) {
    if (!jukeboxCandidate || savingToJukebox) return;
    setSavingToJukebox(true);
    try {
      const payload = {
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
      onToast && onToast(`Added "${payload.title}" to ${shelfLabel}`);
      setJukeboxCandidate(null);
    } catch (err) {
      onError && onError(err.message || 'Could not add to Jukebox');
    } finally {
      setSavingToJukebox(false);
    }
  }

  return (
    <>
      <div ref={spotifyCardRef} className="card spotify-card">
        <div className="spotify-header">
          <div className="spotify-title-wrap">
            <div className="spotify-badge" aria-hidden="true">
              <Music size={20} />
            </div>
            <div>
              <h2 className="spotify-title">Spotify to Sonos</h2>
              <p className="spotify-sub">
                Search songs, albums, or playlists — tap Play on to pick any room or group
              </p>
            </div>
          </div>
        </div>

        {spotifyStatus.loading ? (
          <div className="spotify-hint">Checking Spotify connection…</div>
        ) : !spotifyStatus.authenticated ? (
          <div className="spotify-hint-box">
            <div className="spotify-hint-text">
              <strong>Spotify isn&apos;t connected yet.</strong>{' '}
              {spotifyStatus.configured
                ? 'Complete Spotify sign-in on the server to search and play music straight to any Sonos room.'
                : 'Add Spotify credentials on the server to enable Spotify search and direct Sonos playback.'}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={loadSpotifyStatus}
            >
              <RefreshCw size={16} />
              <span>Check Again</span>
            </button>
          </div>
        ) : (
          <>
            <form className="spotify-search-form" onSubmit={handleSpotifySearch}>
              <div className="spotify-input-wrap">
                <Search size={18} className="spotify-search-icon" />
                <input
                  type="text"
                  className="input spotify-search-input"
                  value={spotifyQuery}
                  onFocus={handleSearchFocus}
                  onBlur={handleSearchBlur}
                  onChange={(e) => setSpotifyQuery(e.target.value)}
                  placeholder="Search songs, albums, playlists — or paste any Spotify link..."
                  maxLength={320}
                  aria-label="Search Spotify or paste link"
                />
                {spotifyQuery && (
                  <button
                    type="button"
                    className="spotify-clear-btn"
                    aria-label="Clear search"
                    onClick={() => {
                      setSpotifyQuery('');
                      setSpotifyResults(null);
                    }}
                  >
                    <X size={18} />
                  </button>
                )}
              </div>
              <button
                type="submit"
                className="btn btn-sage spotify-search-btn"
                disabled={spotifySearching || !spotifyQuery.trim()}
              >
                <Search size={18} />
                <span>{spotifySearching ? 'Searching…' : 'Search'}</span>
              </button>
            </form>

            <div className="spotify-toolbar">
              <div className="pill-group" role="tablist" aria-label="Spotify result type">
                {[
                  {
                    id: 'albums',
                    label: 'Albums',
                    count: spotifyResults?.albums?.length,
                  },
                  {
                    id: 'tracks',
                    label: 'Tracks',
                    count: spotifyResults?.tracks?.length,
                  },
                  {
                    id: 'playlists',
                    label: 'Playlists',
                    count: spotifyResults?.playlists?.length,
                  },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={spotifyFilter === tab.id}
                    className={spotifyFilter === tab.id ? 'pill-tab active' : 'pill-tab'}
                    onClick={() => setSpotifyFilter(tab.id)}
                  >
                    {tab.label}
                    {typeof tab.count === 'number' ? ` (${tab.count})` : ''}
                  </button>
                ))}
              </div>
            </div>

            {spotifyResults && (() => {
              const activeItems = spotifyResults[spotifyFilter] || [];
              if (activeItems.length === 0) {
                return (
                  <div className="spotify-empty">
                    No {spotifyFilter} found for &ldquo;{spotifyResults.query || spotifyQuery}&rdquo;.
                  </div>
                );
              }
              return (
                <div className="spotify-results">
                  {activeItems.map((item) => {
                    const artUrl = isSafeSpotifyArtUrl(item.artProxyUrl)
                      ? item.artProxyUrl
                      : null;
                    const isBusy = playingUri === item.uri;
                    const dur =
                      spotifyFilter === 'tracks' ? formatDuration(item.durationMs) : '';
                    const subParts = [];
                    if (spotifyFilter === 'tracks') {
                      if (item.artist) subParts.push(item.artist);
                      if (item.album) subParts.push(item.album);
                      if (dur) subParts.push(dur);
                    } else if (spotifyFilter === 'albums') {
                      if (item.artist) subParts.push(item.artist);
                      if (item.trackCount) subParts.push(`${item.trackCount} songs`);
                    } else {
                      if (item.owner) subParts.push(`By ${item.owner}`);
                      if (item.trackCount) subParts.push(`${item.trackCount} songs`);
                    }
                    const previewList =
                      spotifyFilter !== 'tracks' && Array.isArray(item.previewTracks)
                        ? item.previewTracks.slice(0, 4)
                        : [];
                    const FallbackIcon =
                      spotifyFilter === 'albums'
                        ? Disc3
                        : spotifyFilter === 'playlists'
                          ? ListMusic
                          : Music;

                    const isExpanded = expandedPlayUri === item.uri;

                    return (
                      <div
                        key={item.uri}
                        className={isExpanded ? 'spotify-item is-expanded' : 'spotify-item'}
                      >
                        <div className="spotify-item-art">
                          {artUrl ? (
                            <img src={artUrl} alt="" loading="lazy" />
                          ) : (
                            <FallbackIcon size={22} />
                          )}
                        </div>
                        <div className="spotify-item-info">
                          <div className="spotify-item-title truncate">{item.name}</div>
                          <div className="spotify-item-sub truncate">
                            {subParts.join(' · ') || 'Spotify'}
                          </div>
                          {previewList.length > 0 && (
                            <div className="spotify-item-tracks truncate">
                              {previewList.join(' · ')}
                            </div>
                          )}
                        </div>

                        {isExpanded ? (
                          <div
                            className="play-in-tray"
                            role="group"
                            aria-label={`Choose speaker or group for ${item.name}`}
                          >
                            <span className="play-in-label">Play on:</span>
                            <div className="play-in-options">
                              {playTargets.map((target) => (
                                <button
                                  key={target.id}
                                  type="button"
                                  className={
                                    target.isPlaying
                                      ? 'play-in-room-btn is-playing'
                                      : 'play-in-room-btn'
                                  }
                                  disabled={Boolean(playingUri)}
                                  onClick={() => handlePlaySpotify(item, target)}
                                >
                                  <Speaker size={14} />
                                  <span>{target.label}</span>
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              className="play-in-close"
                              aria-label="Cancel room picker"
                              onClick={() => setExpandedPlayUri(null)}
                            >
                              <X size={16} />
                            </button>
                          </div>
                        ) : (
                          <div className="spotify-item-actions">
                            <button
                              type="button"
                              className="btn btn-subtle btn-sm sonos-jukebox-add-btn"
                              onClick={() => {
                                const candidate = {
                                  fromSpotlight: false,
                                  uri: item.uri,
                                  title: item.name,
                                  artist: item.artist || item.owner || '',
                                  itemType:
                                    spotifyFilter === 'albums'
                                      ? 'album'
                                      : spotifyFilter === 'playlists'
                                        ? 'playlist'
                                        : 'track',
                                  artProxyUrl: item.artProxyUrl || '',
                                  trackCount: item.trackCount || null,
                                  previewTracks: item.previewTracks || [],
                                };
                                if (onAddToJukebox) {
                                  onAddToJukebox(candidate);
                                } else {
                                  setJukeboxCandidate(candidate);
                                }
                              }}
                              aria-label={`Add ${item.name} to Jukebox`}
                            >
                              <Disc3 size={15} />
                              <span>+ Jukebox</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm spotify-play-btn"
                              disabled={playTargets.length === 0 || Boolean(playingUri)}
                              aria-expanded={false}
                              onClick={() => setExpandedPlayUri(item.uri)}
                            >
                              <Play size={14} />
                              <span>
                                {isBusy
                                  ? 'Starting…'
                                  : playTargets.length === 0
                                    ? 'No Room'
                                    : 'Play on'}
                              </span>
                              {!isBusy && playTargets.length > 0 && <ChevronRight size={14} />}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </>
        )}
      </div>

      {!onAddToJukebox && (
        <Modal
          open={Boolean(jukeboxCandidate)}
          title="Add to Whose Jukebox?"
          onClose={() => {
            if (!savingToJukebox) setJukeboxCandidate(null);
          }}
        >
          {jukeboxCandidate && (
            <div className="jukebox-pick-body">
              <div className="jukebox-pick-preview">
                <div className="jukebox-pick-title">{jukeboxCandidate.title}</div>
                {jukeboxCandidate.artist && (
                  <div className="jukebox-pick-sub">{jukeboxCandidate.artist}</div>
                )}
              </div>

              <div className="jukebox-pick-label">Choose a family shelf:</div>
              <div className="jukebox-pick-members">
                {(members || []).map((m) => {
                  const cKey = colorKeyFromHex(m.color);
                  const shelfLabel =
                    m.role === 'family' || String(m.name || '').toLowerCase() === 'family'
                      ? 'Family Shelf'
                      : `${m.name}'s Shelf`;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className="jukebox-pick-member-btn"
                      disabled={savingToJukebox}
                      onClick={() => handleConfirmLocalAddToJukebox(m)}
                    >
                      <span className={`dot dot-${cKey}`} aria-hidden="true" />
                      <span>{shelfLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Modal>
      )}
    </>
  );
}

export function SpotifyView({
  sonosState,
  members = [],
  isParent = false,
  onRefreshSonos,
  onJukeboxUpdated,
  onToast,
  onError,
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [library, setLibrary] = useState({
    loading: true,
    authenticated: false,
    hasLibraryScope: false,
    playlists: [],
    albums: [],
    recent: [],
  });
  const [libraryTab, setLibraryTab] = useState('playlists'); // 'playlists' | 'albums' | 'recent'
  const [expandedLibUri, setExpandedLibUri] = useState(null);
  const [playingLibUri, setPlayingLibUri] = useState(null);
  const [libJukeboxCandidate, setLibJukeboxCandidate] = useState(null);
  const [savingLibJukebox, setSavingLibJukebox] = useState(false);
  const [connectingUrl, setConnectingUrl] = useState('');
  const [callbackInput, setCallbackInput] = useState('');
  const [completingAuth, setCompletingAuth] = useState(false);

  const rooms = sonosState?.rooms || [];
  const playingCount = rooms.filter((r) => r.transportState === 'PLAYING').length;
  const playTargets = useMemo(() => buildPlayTargets(rooms), [rooms]);

  const loadLibrary = useCallback(async (force = false) => {
    setLibrary((prev) => ({ ...prev, loading: true }));
    try {
      const data = await api.getSpotifyLibrary(force);
      setLibrary({
        loading: false,
        authenticated: Boolean(data?.authenticated),
        hasLibraryScope: Boolean(data?.hasLibraryScope),
        playlists: Array.isArray(data?.playlists) ? data.playlists : [],
        albums: Array.isArray(data?.albums) ? data.albums : [],
        recent: Array.isArray(data?.recent) ? data.recent : [],
      });
    } catch {
      setLibrary((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  useEffect(() => {
    loadLibrary(false);
  }, [loadLibrary]);

  async function handleRefreshSpeakers() {
    setRefreshing(true);
    try {
      await api.refreshSonos();
      if (onRefreshSonos) await onRefreshSonos();
      onToast && onToast('Refreshed Sonos speakers');
    } catch (err) {
      onError && onError(err.message || 'Could not refresh Sonos speakers');
    } finally {
      setRefreshing(false);
    }
  }

  async function handleStartReconnect() {
    try {
      const res = await api.getSpotifyAuthUrl();
      if (res?.url) {
        setConnectingUrl(res.url);
        window.open(res.url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      onError && onError(err.message || 'Could not start Spotify sign-in');
    }
  }

  async function handleCompleteReconnect(e) {
    e.preventDefault();
    if (!callbackInput.trim() || completingAuth) return;
    setCompletingAuth(true);
    try {
      await api.completeSpotifyAuth(callbackInput.trim());
      setCallbackInput('');
      setConnectingUrl('');
      onToast && onToast('Spotify Library unlocked!');
      await loadLibrary(true);
    } catch (err) {
      onError && onError(err.message || 'Could not complete Spotify reconnect');
    } finally {
      setCompletingAuth(false);
    }
  }

  async function handlePlayLibItem(item, target) {
    if (!target || !item?.uri) return;
    setExpandedLibUri(null);
    setPlayingLibUri(item.uri);
    try {
      await api.playSpotifyOnSonos(target.id, item.uri, item.name, item.artist || item.owner || '');
      onToast && onToast(`Playing "${item.name}" on ${target.label}`);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 600);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 1800);
    } catch (err) {
      onError && onError(err.message || `Could not play on ${target.label}`);
    } finally {
      setPlayingLibUri(null);
    }
  }

  async function handleConfirmLibJukebox(member) {
    if (!libJukeboxCandidate || savingLibJukebox) return;
    setSavingLibJukebox(true);
    try {
      const res = await api.addJukeboxItem({
        uri: libJukeboxCandidate.uri,
        title: libJukeboxCandidate.title,
        artist: libJukeboxCandidate.artist || '',
        itemType: libJukeboxCandidate.itemType || 'playlist',
        artProxyUrl: libJukeboxCandidate.artProxyUrl || '',
        trackCount: libJukeboxCandidate.trackCount || null,
        previewTracks: [],
        memberId: member.id,
      });
      if (onJukeboxUpdated && Array.isArray(res?.items)) {
        onJukeboxUpdated(res.items);
      }
      const shelfLabel =
        member.role === 'family' || String(member.name || '').toLowerCase() === 'family'
          ? 'Family Shelf'
          : `${member.name}'s Shelf`;
      onToast && onToast(`Added "${libJukeboxCandidate.title}" to ${shelfLabel}`);
      setLibJukeboxCandidate(null);
    } catch (err) {
      onError && onError(err.message || 'Could not add to Jukebox');
    } finally {
      setSavingLibJukebox(false);
    }
  }

  const activeLibItems =
    libraryTab === 'playlists'
      ? library.playlists
      : libraryTab === 'albums'
        ? library.albums
        : library.recent;

  return (
    <section className="sonos-layout" aria-label="Spotify to Sonos">
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">Spotify</h1>
          <span className="secondary">
            {rooms.length > 0
              ? `Ready to cast to ${rooms.length} Sonos speaker${rooms.length === 1 ? '' : 's'}${playingCount > 0 ? ` · ${playingCount} playing` : ''}`
              : 'Discovering Sonos speakers on your Wi-Fi…'}
          </span>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={refreshing}
          onClick={handleRefreshSpeakers}
        >
          <RefreshCw size={17} />
          <span>{refreshing ? 'Refreshing…' : 'Refresh Speakers'}</span>
        </button>
      </div>

      <SpotifyToSonosCard
        standalone
        sonosState={sonosState}
        members={members}
        onRefreshSonos={onRefreshSonos}
        onJukeboxUpdated={onJukeboxUpdated}
        onToast={onToast}
        onError={onError}
      />

      {/* Your Spotify Library (Playlists, Saved Albums, Recently Played from your phone) */}
      <div className="card spotify-card">
        <div className="spotify-header">
          <div className="spotify-title-wrap">
            <div className="spotify-badge" aria-hidden="true">
              <Library size={20} />
            </div>
            <div>
              <h2 className="spotify-title">Your Spotify Library</h2>
              <p className="spotify-sub">
                Your playlists, saved albums, and recently played tracks straight from your Spotify account
              </p>
            </div>
          </div>
          {library.hasLibraryScope && (
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              disabled={library.loading}
              onClick={() => loadLibrary(true)}
            >
              <RefreshCw size={15} />
              <span>{library.loading ? 'Syncing…' : 'Refresh'}</span>
            </button>
          )}
        </div>

        {library.loading && !library.hasLibraryScope ? (
          <div className="spotify-hint">Checking your Spotify Library…</div>
        ) : !library.hasLibraryScope ? (
          <div className="spotify-library-connect">
            <div className="spotify-hint-text">
              <strong>One quick reconnect unlocks your Spotify Library.</strong> Your current Spotify token only has playback access — reconnecting once adds read access to your playlists, saved albums, and recently played music from your phone.
            </div>
            {isParent ? (
              <>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-sage btn-sm"
                    onClick={handleStartReconnect}
                  >
                    <ExternalLink size={15} />
                    <span>1. Open Spotify Sign-In</span>
                  </button>
                </div>
                {connectingUrl && (
                  <form className="spotify-library-connect-form" onSubmit={handleCompleteReconnect}>
                    <input
                      type="text"
                      className="input"
                      value={callbackInput}
                      onChange={(e) => setCallbackInput(e.target.value)}
                      placeholder="2. After approving, copy the 127.0.0.1 URL from the address bar and paste it here…"
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={completingAuth || !callbackInput.trim()}
                    >
                      {completingAuth ? 'Connecting…' : 'Finish Connect'}
                    </button>
                  </form>
                )}
              </>
            ) : (
              <div className="secondary">
                Open the <strong>Spotify</strong> tab on your phone (Parent) to unlock your library in 1 tap.
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="spotify-toolbar">
              <div className="pill-group" role="tablist" aria-label="Spotify Library sections">
                {[
                  { id: 'playlists', label: 'Your Playlists', count: library.playlists.length },
                  { id: 'albums', label: 'Saved Albums', count: library.albums.length },
                  { id: 'recent', label: 'Recently Played', count: library.recent.length },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={libraryTab === tab.id}
                    className={libraryTab === tab.id ? 'pill-tab active' : 'pill-tab'}
                    onClick={() => setLibraryTab(tab.id)}
                  >
                    {tab.label} ({tab.count})
                  </button>
                ))}
              </div>
            </div>

            {activeLibItems.length === 0 ? (
              <div className="spotify-empty">Nothing found in this section yet.</div>
            ) : (
              <div className="spotify-results">
                {activeLibItems.map((item) => {
                  const artUrl = isSafeSpotifyArtUrl(item.artProxyUrl) ? item.artProxyUrl : null;
                  const isBusy = playingLibUri === item.uri;
                  const isExpanded = expandedLibUri === item.uri;
                  const itemType =
                    libraryTab === 'playlists'
                      ? 'playlist'
                      : libraryTab === 'albums'
                        ? 'album'
                        : 'track';
                  const subParts = [];
                  if (libraryTab === 'playlists') {
                    if (item.owner) subParts.push(`By ${item.owner}`);
                    if (item.trackCount) subParts.push(`${item.trackCount} songs`);
                  } else if (libraryTab === 'albums') {
                    if (item.artist) subParts.push(item.artist);
                    if (item.trackCount) subParts.push(`${item.trackCount} songs`);
                  } else {
                    if (item.artist) subParts.push(item.artist);
                    if (item.album) subParts.push(item.album);
                  }
                  const FallbackIcon =
                    libraryTab === 'albums'
                      ? Disc3
                      : libraryTab === 'playlists'
                        ? ListMusic
                        : Music;

                  return (
                    <div
                      key={item.uri}
                      className={isExpanded ? 'spotify-item is-expanded' : 'spotify-item'}
                    >
                      <div className="spotify-item-art">
                        {artUrl ? <img src={artUrl} alt="" loading="lazy" /> : <FallbackIcon size={22} />}
                      </div>
                      <div className="spotify-item-info">
                        <div className="spotify-item-title truncate">{item.name}</div>
                        <div className="spotify-item-sub truncate">
                          {subParts.join(' · ') || 'Spotify'}
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="play-in-tray" role="group" aria-label={`Choose speaker for ${item.name}`}>
                          <span className="play-in-label">Play on:</span>
                          <div className="play-in-options">
                            {playTargets.map((target) => (
                              <button
                                key={target.id}
                                type="button"
                                className={target.isPlaying ? 'play-in-room-btn is-playing' : 'play-in-room-btn'}
                                disabled={Boolean(playingLibUri)}
                                onClick={() => handlePlayLibItem(item, target)}
                              >
                                <Speaker size={14} />
                                <span>{target.label}</span>
                              </button>
                            ))}
                          </div>
                          <button
                            type="button"
                            className="play-in-close"
                            aria-label="Cancel room picker"
                            onClick={() => setExpandedLibUri(null)}
                          >
                            <X size={16} />
                          </button>
                        </div>
                      ) : (
                        <div className="spotify-item-actions">
                          <button
                            type="button"
                            className="btn btn-subtle btn-sm sonos-jukebox-add-btn"
                            onClick={() =>
                              setLibJukeboxCandidate({
                                uri: item.uri,
                                title: item.name,
                                artist: item.artist || item.owner || '',
                                itemType,
                                artProxyUrl: item.artProxyUrl || '',
                                trackCount: item.trackCount || null,
                              })
                            }
                          >
                            <Disc3 size={15} />
                            <span>+ Jukebox</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm spotify-play-btn"
                            disabled={playTargets.length === 0 || Boolean(playingLibUri)}
                            onClick={() => setExpandedLibUri(item.uri)}
                          >
                            <Play size={14} />
                            <span>
                              {isBusy
                                ? 'Starting…'
                                : playTargets.length === 0
                                  ? 'No Room'
                                  : 'Play on'}
                            </span>
                            {!isBusy && playTargets.length > 0 && <ChevronRight size={14} />}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={Boolean(libJukeboxCandidate)}
        title="Add to Whose Jukebox?"
        onClose={() => {
          if (!savingLibJukebox) setLibJukeboxCandidate(null);
        }}
      >
        {libJukeboxCandidate && (
          <div className="jukebox-pick-body">
            <div className="jukebox-pick-preview">
              <div className="jukebox-pick-title">{libJukeboxCandidate.title}</div>
              {libJukeboxCandidate.artist && (
                <div className="jukebox-pick-sub">{libJukeboxCandidate.artist}</div>
              )}
            </div>
            <div className="jukebox-pick-label">Choose a family shelf:</div>
            <div className="jukebox-pick-members">
              {(members || []).map((m) => {
                const cKey = colorKeyFromHex(m.color);
                const shelfLabel =
                  m.role === 'family' || String(m.name || '').toLowerCase() === 'family'
                    ? 'Family Shelf'
                    : `${m.name}'s Shelf`;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="jukebox-pick-member-btn"
                    disabled={savingLibJukebox}
                    onClick={() => handleConfirmLibJukebox(m)}
                  >
                    <span className={`dot dot-${cKey}`} aria-hidden="true" />
                    <span>{shelfLabel}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
