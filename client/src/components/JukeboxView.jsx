import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Disc3,
  Music,
  Pencil,
  Play,
  Plus,
  Search,
  Speaker,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { colorKeyFromHex, isSafeLocalArtUrl } from '../utils';
import { Modal } from './Modal';

function shelfTitleForMember(member) {
  if (!member) return 'Family Shelf';
  if (member.role === 'family' || String(member.name || '').toLowerCase() === 'family') {
    return 'Family Shelf';
  }
  const name = String(member.name || '').trim();
  return name.endsWith('s') ? `${name}' Shelf` : `${name}'s Shelf`;
}

export function JukeboxView({
  items = [],
  members = [],
  loading = false,
  sonosState,
  settings,
  isParent = true,
  jukeboxSession = null,
  addRequest = null,
  onSetItems,
  onPlayCd,
  onOpenDeck,
  onToast,
  onError,
}) {
  const rooms = sonosState?.rooms || [];
  const defaultRoom = useMemo(() => {
    const defName = String(settings?.defaultSonosRoom || 'Dining Room').toLowerCase();
    return rooms.find((r) => r.name.toLowerCase() === defName) || rooms[0] || null;
  }, [rooms, settings?.defaultSonosRoom]);

  const familyMember = useMemo(
    () =>
      (members || []).find((m) => m.role === 'family') ||
      (members || []).find((m) => String(m.name || '').toLowerCase() === 'family') ||
      (members || [])[0] ||
      null,
    [members]
  );

  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [selectedShelfFilter, setSelectedShelfFilter] = useState('all'); // 'all' | memberId
  const [playingId, setPlayingId] = useState(null);
  const [editMode, setEditMode] = useState(false);
  const [removingId, setRemovingId] = useState(null);
  const [movingId, setMovingId] = useState(null);
  const [reordering, setReordering] = useState(false);

  // Add CD Spotify Search modal (Parent phone)
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addTargetMemberId, setAddTargetMemberId] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchTab, setSearchTab] = useState('albums'); // 'albums' | 'playlists' | 'tracks'
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState(null);
  const [addingUri, setAddingUri] = useState(null);
  const searchTimerRef = useRef(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    if (!selectedRoomId && defaultRoom?.id) {
      setSelectedRoomId(defaultRoom.id);
    }
  }, [defaultRoom?.id, selectedRoomId]);

  useEffect(() => {
    if (addTargetMemberId === null && familyMember?.id) {
      setAddTargetMemberId(familyMember.id);
    }
  }, [familyMember?.id, addTargetMemberId]);

  useEffect(() => {
    if (!addRequest?.ts) return;
    setEditMode(false);
    setAddTargetMemberId(addRequest.memberId ?? familyMember?.id ?? null);
    setAddModalOpen(true);
  }, [addRequest?.ts, addRequest?.memberId, familyMember?.id]);

  const targetRoom =
    rooms.find((r) => r.id === selectedRoomId) || defaultRoom || null;

  const effectiveAddMemberId = addTargetMemberId ?? familyMember?.id ?? null;

  // URIs already on the selected target member's shelf
  const savedUriSetForTarget = useMemo(
    () =>
      new Set(
        (items || [])
          .filter((it) => Number(it.memberId ?? familyMember?.id) === Number(effectiveAddMemberId))
          .map((it) => it.uri)
      ),
    [items, effectiveAddMemberId, familyMember?.id]
  );

  // Build ordered per-family-member shelves
  const memberShelves = useMemo(() => {
    const memberList = Array.isArray(members) ? members : [];
    const byMemberId = new Map();
    for (const m of memberList) {
      byMemberId.set(Number(m.id), []);
    }
    const fallbackId = familyMember ? Number(familyMember.id) : null;
    for (const item of items || []) {
      const mId =
        item.memberId !== null && item.memberId !== undefined && byMemberId.has(Number(item.memberId))
          ? Number(item.memberId)
          : fallbackId;
      if (mId !== null && byMemberId.has(mId)) {
        byMemberId.get(mId).push(item);
      } else if (memberList.length > 0) {
        byMemberId.get(Number(memberList[0].id)).push(item);
      }
    }

    return memberList.map((m) => ({
      member: m,
      colorKey: colorKeyFromHex(m.color),
      title: shelfTitleForMember(m),
      items: byMemberId.get(Number(m.id)) || [],
    }));
  }, [members, items, familyMember]);

  // Show all non-empty shelves on tablet; Parents also see empty shelves when filtering or adding
  const visibleShelves = useMemo(() => {
    if (selectedShelfFilter !== 'all') {
      return memberShelves.filter((s) => Number(s.member.id) === Number(selectedShelfFilter));
    }
    const nonEmpty = memberShelves.filter((s) => s.items.length > 0);
    if (isParent) {
      // Put populated shelves first, then empty shelves so parents can easily stock each person's shelf
      const empty = memberShelves.filter((s) => s.items.length === 0);
      return [...nonEmpty, ...empty];
    }
    return nonEmpty;
  }, [memberShelves, selectedShelfFilter, isParent]);

  // Deduplicated unique speaker groups for compact speaker selector
  const roomOptions = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const r of rooms) {
      const coordId = r.coordinatorId || r.id;
      if (seen.has(coordId)) continue;
      seen.add(coordId);
      const coord = rooms.find((x) => x.id === coordId) || r;
      const label =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 1
          ? coord.memberNames.join(' + ')
          : coord.name;
      out.push({ id: coord.id, label, isPlaying: coord.transportState === 'PLAYING' });
    }
    return out;
  }, [rooms]);

  // Auto-suggest Spotify search after 3 characters
  useEffect(() => {
    if (!addModalOpen) return undefined;
    const q = searchQuery.trim();
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    if (q.length < 3) {
      if (q.length === 0) setSearchResults(null);
      return undefined;
    }
    searchTimerRef.current = setTimeout(() => {
      runSpotifySearch(q);
    }, 320);
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [searchQuery, addModalOpen]);

  function openAddModalForMember(memberId) {
    setEditMode(false);
    setAddTargetMemberId(memberId ?? familyMember?.id ?? null);
    setAddModalOpen(true);
  }

  async function runSpotifySearch(rawQuery) {
    const q = String(rawQuery ?? searchQuery).trim();
    if (!q) return;
    const seq = ++searchSeqRef.current;
    setSearching(true);
    try {
      const res = await api.searchSpotify(q, 8);
      if (seq === searchSeqRef.current) {
        setSearchResults(res);
        setSearchTab((prev) => {
          const cur = res?.[prev] || [];
          if (cur.length > 0) return prev;
          if ((res?.playlists || []).length > 0) return 'playlists';
          if ((res?.albums || []).length > 0) return 'albums';
          if ((res?.tracks || []).length > 0) return 'tracks';
          return prev;
        });
      }
    } catch (err) {
      if (seq === searchSeqRef.current) {
        onError(err.message || 'Spotify search failed');
      }
    } finally {
      if (seq === searchSeqRef.current) {
        setSearching(false);
      }
    }
  }

  async function handleAddCd(candidate, itemType) {
    if (addingUri) return;
    setAddingUri(candidate.uri);
    try {
      const res = await api.addJukeboxItem({
        title: candidate.name,
        artist: candidate.artist || candidate.owner || '',
        uri: candidate.uri,
        itemType,
        artProxyUrl: candidate.artProxyUrl || '',
        trackCount: candidate.trackCount || null,
        previewTracks: candidate.previewTracks || [],
        memberId: effectiveAddMemberId,
      });
      if (res && Array.isArray(res.items)) {
        onSetItems(res.items);
      }
      const targetMem = members.find((m) => Number(m.id) === Number(effectiveAddMemberId));
      onToast(
        `Added "${candidate.name}" to ${shelfTitleForMember(targetMem)}`
      );
    } catch (err) {
      onError(err.message || 'Could not add CD to Jukebox');
    } finally {
      setAddingUri(null);
    }
  }

  async function handleMoveCd(item, nextMemberId) {
    if (movingId) return;
    setMovingId(item.id);
    try {
      const res = await api.updateJukeboxItem(item.id, { memberId: Number(nextMemberId) });
      if (res && Array.isArray(res.items)) {
        onSetItems(res.items);
      }
      const targetMem = members.find((m) => Number(m.id) === Number(nextMemberId));
      onToast(`Moved "${item.title}" to ${shelfTitleForMember(targetMem)}`);
    } catch (err) {
      onError(err.message || 'Could not move CD');
    } finally {
      setMovingId(null);
    }
  }

  async function handleShiftCd(shelfItems, index, delta) {
    const nextIndex = index + delta;
    if (reordering || nextIndex < 0 || nextIndex >= shelfItems.length) return;
    const reorderedShelf = [...shelfItems];
    const [moved] = reorderedShelf.splice(index, 1);
    reorderedShelf.splice(nextIndex, 0, moved);

    // Build global orderedIds preserving all other shelves in order
    const shelfIdSet = new Set(shelfItems.map((it) => it.id));
    const reorderedQueue = [...reorderedShelf];
    const nextGlobal = (items || []).map((it) =>
      shelfIdSet.has(it.id) ? reorderedQueue.shift() : it
    );

    // Optimistic immediate UI update
    onSetItems(nextGlobal);
    setReordering(true);
    try {
      const res = await api.reorderJukeboxItems(nextGlobal.map((it) => it.id));
      if (res && Array.isArray(res.items)) {
        onSetItems(res.items);
      }
    } catch (err) {
      onError(err.message || 'Could not save shelf order');
    } finally {
      setReordering(false);
    }
  }

  async function handleRemoveCd(item, e) {
    e.stopPropagation();
    if (removingId) return;
    setRemovingId(item.id);
    try {
      const res = await api.deleteJukeboxItem(item.id);
      if (res && Array.isArray(res.items)) {
        onSetItems(res.items);
      }
      onToast(`Removed "${item.title}"`);
    } catch (err) {
      onError(err.message || 'Could not remove CD');
    } finally {
      setRemovingId(null);
    }
  }

  async function handleSelectCd(item) {
    if (editMode || playingId) return;
    // If this CD is already loaded in the player, just jump back to the CD player without restarting the album!
    if (jukeboxSession?.item?.id === item.id) {
      onOpenDeck();
      return;
    }
    const roomId = targetRoom?.id || '';
    const previousTrackKey = `${targetRoom?.track?.title || ''}::${targetRoom?.track?.artProxyUrl || ''}`;
    setPlayingId(item.id);
    // Optimistically open & spin the CD deck immediately (0 ms) using the already-cached shelf artwork
    onPlayCd({
      seq: 0,
      roomId,
      item,
      optimistic: true,
      previousTrackKey,
    });
    try {
      const res = await api.playJukeboxItem(item.id, roomId);
      onPlayCd({
        seq: res.activeSession?.seq || 0,
        roomId: res.roomId || roomId,
        item: res.item || item,
        optimistic: false,
        confirmed: true,
        previousTrackKey,
      });
    } catch (err) {
      onError(err.message || `Could not play "${item.title}"`);
    } finally {
      setPlayingId(null);
    }
  }

  const activeSessionRoom = jukeboxSession
    ? rooms.find((r) => r.id === jukeboxSession.roomId || r.coordinatorId === jukeboxSession.roomId)
    : rooms.find((r) => r.transportState === 'PLAYING') || null;
  const activeSessionPlaying = activeSessionRoom?.transportState === 'PLAYING';
  const canOpenPlayer = Boolean(jukeboxSession || activeSessionPlaying);

  const currentResultList =
    searchTab === 'albums'
      ? searchResults?.albums || []
      : searchTab === 'playlists'
        ? searchResults?.playlists || []
        : searchResults?.tracks || [];
  const currentResultType =
    searchTab === 'albums' ? 'album' : searchTab === 'playlists' ? 'playlist' : 'track';

  return (
    <section className="jukebox-layout" aria-label="CD Jukebox">
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">Jukebox</h1>
          <span className="secondary">
            {items.length === 0
              ? 'Scrollable CD shelves for every family member'
              : `${items.length} CD${items.length === 1 ? '' : 's'} across family shelves · tap any cover to play`}
          </span>
        </div>

        <div className="view-actions">
          {canOpenPlayer && (
            <button
              type="button"
              className="btn btn-cd-spinning"
              onClick={onOpenDeck}
            >
              <Disc3 size={18} className={activeSessionPlaying ? 'cd-icon-spin' : ''} />
              <span>{activeSessionPlaying ? 'Open Jukebox' : 'Jukebox'}</span>
            </button>
          )}
          {items.length > 0 && (
            <button
              type="button"
              className={editMode ? 'btn btn-secondary btn-sm' : 'btn btn-subtle btn-sm'}
              onClick={() => setEditMode((v) => !v)}
            >
              <Pencil size={16} />
              <span>{editMode ? 'Done' : 'Organise'}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() =>
              openAddModalForMember(
                selectedShelfFilter !== 'all' ? selectedShelfFilter : familyMember?.id
              )
            }
          >
            <Plus size={18} />
            <span>Add CD</span>
          </button>
        </div>
      </div>

      {/* Play On Speaker Bar */}
      {roomOptions.length > 0 && (
        <div className="jukebox-speaker-bar">
          <span className="jukebox-speaker-label">
            <Speaker size={15} />
            <span>Play on:</span>
          </span>
          <div className="jukebox-speaker-chips">
            {roomOptions.map((opt) => {
              const selected = targetRoom?.id === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={selected ? 'jukebox-room-chip is-selected' : 'jukebox-room-chip'}
                  onClick={() => setSelectedRoomId(opt.id)}
                >
                  {opt.isPlaying && <span className="sonos-live-dot" aria-hidden="true" />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Family Member Shelf Filter Pills */}
      {memberShelves.length > 1 && items.length > 0 && (
        <div className="member-chips" role="tablist" aria-label="Filter Jukebox shelves by family member">
          <button
            type="button"
            role="tab"
            aria-selected={selectedShelfFilter === 'all'}
            className={selectedShelfFilter === 'all' ? 'member-chip active-all' : 'member-chip'}
            onClick={() => setSelectedShelfFilter('all')}
          >
            All Shelves ({items.length})
          </button>
          {memberShelves
            .filter((s) => isParent || s.items.length > 0)
            .map((shelf) => {
              const active = Number(selectedShelfFilter) === Number(shelf.member.id);
              return (
                <button
                  key={shelf.member.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={
                    active
                      ? `member-chip chip-active-${shelf.colorKey}`
                      : 'member-chip'
                  }
                  onClick={() =>
                    setSelectedShelfFilter(active ? 'all' : Number(shelf.member.id))
                  }
                >
                  <span className={`dot dot-${shelf.colorKey}`} aria-hidden="true" />
                  <span>{shelf.member.name}</span>
                  {shelf.items.length > 0 && (
                    <span className="shelf-chip-count">{shelf.items.length}</span>
                  )}
                </button>
              );
            })}
        </div>
      )}

      {/* Per-Member Scrollable Physical CD Shelves */}
      {loading && items.length === 0 ? (
        <div className="card empty-state">Loading Jukebox shelves…</div>
      ) : items.length === 0 && !isParent ? (
        <div className="card jukebox-empty">
          <div className="jukebox-empty-disc" aria-hidden="true">
            <Disc3 size={42} />
          </div>
          <h2>Family CD Shelves Are Ready</h2>
          <p className="secondary">
            Open Jukebox on your phone (Parent) to add albums &amp; playlists to each family member’s shelf.
          </p>
        </div>
      ) : (
        <div className="jukebox-shelves-stack">
          {visibleShelves.map((shelf) => (
            <div key={shelf.member.id} className="jukebox-member-shelf">
              <div className="jukebox-shelf-head">
                <div className="jukebox-shelf-title-wrap">
                  <span className={`dot dot-${shelf.colorKey}`} aria-hidden="true" />
                  <h2 className="jukebox-shelf-title">{shelf.title}</h2>
                  <span className="jukebox-shelf-count">
                    {shelf.items.length} CD{shelf.items.length === 1 ? '' : 's'}
                  </span>
                </div>
                {isParent && (
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={() => openAddModalForMember(shelf.member.id)}
                  >
                    <Plus size={15} />
                    <span>Add to {shelf.member.name}</span>
                  </button>
                )}
              </div>

              {shelf.items.length === 0 ? (
                <div className="jukebox-shelf-empty-row">
                  <span className="secondary">
                    No CDs on {shelf.title} yet.
                  </span>
                  {isParent && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openAddModalForMember(shelf.member.id)}
                    >
                      <Plus size={15} />
                      <span>Add CD</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="cd-shelf-rack">
                  <div className="cd-shelf-scroll" role="list" aria-label={shelf.title}>
                    {shelf.items.map((item, idx) => {
                      const artUrl = isSafeLocalArtUrl(item.artProxyUrl) ? item.artProxyUrl : null;
                      const isCurrentlySpinning = jukeboxSession?.item?.id === item.id;
                      const isStarting = playingId === item.id;
                      return (
                        <div
                          key={item.id}
                          role="listitem"
                          className={
                            isCurrentlySpinning
                              ? 'cd-case-card cd-shelf-item is-spinning'
                              : editMode
                                ? 'cd-case-card cd-shelf-item is-editing'
                                : 'cd-case-card cd-shelf-item'
                          }
                        >
                          <button
                            type="button"
                            className="cd-case-btn"
                            disabled={Boolean(playingId)}
                            onClick={() => handleSelectCd(item)}
                            aria-label={`Play ${item.title}${item.artist ? ` by ${item.artist}` : ''}`}
                          >
                            <div className="cd-jewel-cover">
                              <div className="cd-jewel-spine" aria-hidden="true" />
                              {artUrl ? (
                                <img src={artUrl} alt="" className="cd-jewel-img" />
                              ) : (
                                <div className="cd-jewel-placeholder">
                                  <Music size={34} />
                                </div>
                              )}
                              <div className="cd-jewel-gloss" aria-hidden="true" />
                              {isCurrentlySpinning && (
                                <div className="cd-case-live-badge">
                                  <Disc3
                                    size={13}
                                    className={activeSessionPlaying ? 'cd-icon-spin' : ''}
                                  />
                                  <span>{activeSessionPlaying ? 'Playing' : 'Loaded'}</span>
                                </div>
                              )}
                              {isStarting && (
                                <div className="cd-case-loading">
                                  <Disc3 size={28} className="cd-icon-spin" />
                                  <span>Loading…</span>
                                </div>
                              )}
                              {!editMode && !isStarting && (
                                <div className="cd-case-play-hint" aria-hidden="true">
                                  <Play size={17} />
                                </div>
                              )}
                            </div>

                            <div className="cd-case-meta">
                              <div className="cd-case-title truncate">{item.title}</div>
                              <div className="cd-case-artist truncate">
                                {item.artist || item.itemType}
                              </div>
                            </div>
                          </button>

                          {editMode && (
                            <div className="cd-case-edit-controls">
                              <button
                                type="button"
                                className="cd-case-remove-btn"
                                disabled={removingId === item.id}
                                aria-label={`Remove ${item.title}`}
                                onClick={(e) => handleRemoveCd(item, e)}
                              >
                                <Trash2 size={15} />
                              </button>
                              <div className="cd-case-reorder-row">
                                <button
                                  type="button"
                                  className="btn btn-subtle btn-sm cd-reorder-btn"
                                  disabled={reordering || idx === 0}
                                  aria-label={`Move ${item.title} left`}
                                  onClick={() => handleShiftCd(shelf.items, idx, -1)}
                                >
                                  <ChevronLeft size={16} />
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-subtle btn-sm cd-reorder-btn"
                                  disabled={reordering || idx === shelf.items.length - 1}
                                  aria-label={`Move ${item.title} right`}
                                  onClick={() => handleShiftCd(shelf.items, idx, 1)}
                                >
                                  <ChevronRight size={16} />
                                </button>
                              </div>
                              <select
                                className="select cd-case-move-select"
                                aria-label={`Move ${item.title} to shelf`}
                                value={item.memberId ?? familyMember?.id ?? ''}
                                disabled={movingId === item.id}
                                onChange={(e) => handleMoveCd(item, e.target.value)}
                              >
                                {members.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {m.name}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>
                      );
                    })}

                    <div role="listitem" className="cd-case-card cd-shelf-item cd-shelf-add-card">
                      <button
                        type="button"
                        className="cd-shelf-add-btn"
                        onClick={() => openAddModalForMember(shelf.member.id)}
                        aria-label={`Add more to ${shelf.title}`}
                      >
                        <div className="cd-shelf-add-cover">
                          <Plus size={30} />
                        </div>
                        <div className="cd-case-meta">
                          <div className="cd-case-title">Add more to shelf</div>
                          <div className="cd-case-artist truncate">{shelf.title}</div>
                        </div>
                      </button>
                    </div>
                  </div>
                  <div className="cd-shelf-ledge" aria-hidden="true" />
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Parent Modal: Search Spotify & Pin CDs to Any Member's Shelf */}
      <Modal
        open={addModalOpen}
        title="Add CD to Shelf"
        large
        onClose={() => setAddModalOpen(false)}
      >
        {members.length > 0 && (
          <div className="field">
            <div className="field-label">Put on Shelf</div>
            <div className="member-chips">
              {members.map((m) => {
                const cKey = colorKeyFromHex(m.color);
                const selected = Number(effectiveAddMemberId) === Number(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={selected}
                    className={selected ? `member-chip chip-active-${cKey}` : 'member-chip'}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setAddTargetMemberId(Number(m.id))}
                  >
                    <span className={`dot dot-${cKey}`} aria-hidden="true" />
                    <span>{m.name}</span>
                    {selected && <Check size={14} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <form
          className="jukebox-search-form"
          onSubmit={(e) => {
            e.preventDefault();
            runSpotifySearch(searchQuery);
          }}
        >
          <div className="jukebox-search-input-wrap">
            <Search size={18} className="muted" />
            <input
              type="text"
              className="input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search albums, artists, playlists — or paste a Spotify playlist link…"
            />
            {searchQuery && (
              <button
                type="button"
                className="btn btn-subtle btn-icon"
                aria-label="Clear search"
                onClick={() => {
                  setSearchQuery('');
                  setSearchResults(null);
                }}
              >
                <X size={16} />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={searching || !searchQuery.trim()}
          >
            {searching ? 'Searching…' : 'Search'}
          </button>
        </form>

        <div className="jukebox-search-tabs" role="tablist">
          {[
            { id: 'albums', label: `Albums${searchResults?.albums ? ` (${searchResults.albums.length})` : ''}` },
            { id: 'playlists', label: `Playlists${searchResults?.playlists ? ` (${searchResults.playlists.length})` : ''}` },
            { id: 'tracks', label: `Songs${searchResults?.tracks ? ` (${searchResults.tracks.length})` : ''}` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={searchTab === tab.id}
              className={searchTab === tab.id ? 'member-chip active-all' : 'member-chip'}
              onClick={() => setSearchTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="jukebox-search-results">
          {searching && !searchResults ? (
            <div className="empty-state">Searching Spotify…</div>
          ) : !searchResults ? (
            <div className="empty-state">
              Pick a family member above and search Spotify to pin CD covers straight onto their shelf.
            </div>
          ) : currentResultList.length === 0 ? (
            <div className="empty-state">No matching {searchTab} found.</div>
          ) : (
            currentResultList.map((cand) => {
              const artUrl = isSafeLocalArtUrl(cand.artProxyUrl) ? cand.artProxyUrl : null;
              const alreadySaved = savedUriSetForTarget.has(cand.uri);
              const busy = addingUri === cand.uri;
              return (
                <div key={cand.uri} className="jukebox-search-row">
                  <div className="jukebox-search-art">
                    {artUrl ? <img src={artUrl} alt="" /> : <Music size={20} />}
                  </div>
                  <div className="jukebox-search-info">
                    <div className="jukebox-search-name truncate">{cand.name}</div>
                    <div className="jukebox-search-sub truncate">
                      {cand.artist || cand.owner || ''}
                      {cand.trackCount ? ` · ${cand.trackCount} tracks` : ''}
                    </div>
                    {Array.isArray(cand.previewTracks) && cand.previewTracks.length > 0 && (
                      <div className="jukebox-search-preview truncate">
                        {cand.previewTracks.slice(0, 3).join(' · ')}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={alreadySaved ? 'btn btn-subtle btn-sm' : 'btn btn-primary btn-sm'}
                    disabled={busy || alreadySaved}
                    onClick={() => handleAddCd(cand, currentResultType)}
                  >
                    {alreadySaved ? (
                      <>
                        <Check size={15} />
                        <span>On Shelf</span>
                      </>
                    ) : busy ? (
                      <span>Adding…</span>
                    ) : (
                      <>
                        <Plus size={15} />
                        <span>Add CD</span>
                      </>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </Modal>
    </section>
  );
}
