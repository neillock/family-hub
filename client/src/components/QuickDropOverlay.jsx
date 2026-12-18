import React, { useMemo, useState } from 'react';
import {
  Check,
  Disc3,
  ExternalLink,
  Image,
  Link2,
  ListChecks,
  Music,
  Pin,
  Play,
  ShoppingCart,
  Smartphone,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react';
import { api } from '../api';
import { isSafeLocalArtUrl, isSafePhotoUrl } from '../utils';

function isSafeExternalHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function QuickDropOverlay({
  drop,
  members = [],
  sonosState,
  settings,
  onDismiss,
  onPlayStarted,
  onJukeboxUpdated,
  onRefreshBootstrap,
  onRefreshPhotos,
  onOpenScreensaver,
  onToast,
  onError,
}) {
  const [busyAction, setBusyAction] = useState(null);
  const [addedShelfMember, setAddedShelfMember] = useState(null);

  const rooms = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const r of sonosState?.rooms || []) {
      const cid = r.coordinatorId || r.id;
      if (seen.has(cid)) continue;
      seen.add(cid);
      const coord = (sonosState?.rooms || []).find((x) => x.id === cid) || r;
      list.push(coord);
    }
    return list;
  }, [sonosState]);

  const defaultRoomId = useMemo(() => {
    const defName = String(settings?.defaultSonosRoom || '').toLowerCase();
    const match = rooms.find((r) => r.name.toLowerCase() === defName) || rooms[0];
    return match?.id || '';
  }, [rooms, settings?.defaultSonosRoom]);

  const [selectedRoomId, setSelectedRoomId] = useState('');
  const effectiveRoomId = selectedRoomId || defaultRoomId;

  if (!drop) return null;

  const artUrl = isSafeLocalArtUrl(drop.artProxyUrl) ? drop.artProxyUrl : null;
  const photoUrl = isSafePhotoUrl(drop.photoUrl) ? drop.photoUrl : null;
  const safeHref = isSafeExternalHttpUrl(drop.url) ? drop.url : null;

  async function handlePlaySpotifyNow() {
    if (!effectiveRoomId) {
      onError?.('No Sonos speaker found on the network');
      return;
    }
    setBusyAction('play');
    try {
      await api.playSpotifyOnSonos(effectiveRoomId, drop.uri, drop.title, drop.artist);
      onToast?.(`Playing "${drop.title}" on Sonos`);
      onPlayStarted?.({
        roomId: effectiveRoomId,
        item: {
          title: drop.title,
          artist: drop.artist,
          uri: drop.uri,
          artProxyUrl: drop.artProxyUrl || '',
        },
      });
      onDismiss?.();
    } catch (err) {
      onError?.(err.message || 'Could not start playback on Sonos');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddToJukeboxShelf(member) {
    setBusyAction(`shelf-${member.id}`);
    try {
      const res = await api.addJukeboxItem({
        title: drop.title,
        artist: drop.artist || '',
        uri: drop.uri,
        itemType: drop.itemType || 'album',
        artProxyUrl: drop.artProxyUrl || '',
        trackCount: drop.trackCount ?? null,
        memberId: member.id,
      });
      if (onJukeboxUpdated && Array.isArray(res?.items)) {
        onJukeboxUpdated(res.items);
      }
      setAddedShelfMember(member.name);
      onToast?.(`Added "${drop.title}" to ${member.name}'s shelf!`);
      onRefreshBootstrap?.();
    } catch (err) {
      onError?.(err.message || 'Could not add to Jukebox shelf');
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePinNote(text) {
    setBusyAction('pin');
    try {
      await api.createNote({
        text: text.slice(0, 220),
        pinned: true,
        color: '#FEF3C7',
      });
      onRefreshBootstrap?.();
      onToast?.('Pinned to Family Board!');
      onDismiss?.();
    } catch (err) {
      onError?.(err.message || 'Could not pin note');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddListItem(listType, text) {
    setBusyAction(`list-${listType}`);
    try {
      await api.createListItem({
        listType,
        text: text.slice(0, 140),
        category: 'Shared',
      });
      onRefreshBootstrap?.();
      onToast?.(listType === 'grocery' ? 'Added to Shopping List!' : 'Added to To-Do List!');
      onDismiss?.();
    } catch (err) {
      onError?.(err.message || 'Could not add to list');
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="drop-overlay" role="dialog" aria-modal="true" aria-label="Shared from phone">
      <div className="drop-card">
        <div className="drop-card-head">
          <div className="drop-sender-pill">
            <Smartphone size={15} />
            <span>Shared from {drop.sender || 'iPhone'}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onDismiss}
            aria-label="Dismiss"
          >
            <X size={18} />
          </button>
        </div>

        {/* 1. SPOTIFY QUICK CHOICE */}
        {drop.type === 'spotify' && (
          <div className="drop-body">
            <div className="drop-media-row">
              <div className="drop-art-box">
                {artUrl ? <img src={artUrl} alt="" /> : <Music size={34} />}
              </div>
              <div className="drop-media-meta">
                <div className="drop-kind-tag">
                  <Disc3 size={13} />
                  <span>Spotify {drop.itemType || 'Music'}</span>
                </div>
                <h3 className="drop-title">{drop.title}</h3>
                {drop.artist && <p className="drop-sub">{drop.artist}</p>}
              </div>
            </div>

            {rooms.length > 0 && (
              <div className="drop-room-row">
                <span className="drop-label">Speaker:</span>
                <div className="drop-pill-wrap">
                  {rooms.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`drop-chip ${effectiveRoomId === r.id ? 'active' : ''}`}
                      onClick={() => setSelectedRoomId(r.id)}
                    >
                      {r.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="drop-primary-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
                onClick={handlePlaySpotifyNow}
              >
                <Play size={17} />
                <span>{busyAction === 'play' ? 'Starting…' : 'Play Now on Sonos'}</span>
              </button>
            </div>

            {members.length > 0 && (
              <div className="drop-shelf-section">
                <div className="drop-label">
                  {addedShelfMember ? (
                    <span className="drop-ok-inline">
                      <Check size={14} /> Added to {addedShelfMember}&apos;s Jukebox shelf
                    </span>
                  ) : (
                    'Or add to a Jukebox shelf:'
                  )}
                </div>
                <div className="drop-pill-wrap">
                  {members.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="drop-chip"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleAddToJukeboxShelf(m)}
                    >
                      <span className="drop-member-dot" style={{ background: m.color }} />
                      <span>{busyAction === `shelf-${m.id}` ? 'Adding…' : m.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 2. PHOTO ADDED TO SCREENSAVER */}
        {drop.type === 'photo' && (
          <div className="drop-body">
            <div className="drop-photo-preview">
              {photoUrl ? <img src={photoUrl} alt={drop.title || 'Shared photo'} /> : <Image size={40} />}
            </div>
            <div className="drop-ok-banner">
              <Sparkles size={16} />
              <span>Photo added to your Screensaver gallery!</span>
            </div>
            <div className="drop-primary-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  onRefreshPhotos?.();
                  onDismiss?.();
                  onOpenScreensaver?.();
                }}
              >
                <Image size={16} />
                <span>View Screensaver</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  onRefreshPhotos?.();
                  onDismiss?.();
                }}
              >
                <span>Done</span>
              </button>
            </div>
          </div>
        )}

        {/* 3. WEB LINK */}
        {drop.type === 'link' && (
          <div className="drop-body">
            <div className="drop-kind-tag">
              <Link2 size={13} />
              <span>{drop.host || 'Web Link'}</span>
            </div>
            <h3 className="drop-title">{drop.title || drop.host}</h3>
            {safeHref && <p className="drop-url-preview">{safeHref}</p>}

            <div className="drop-primary-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
                onClick={() =>
                  handlePinNote(
                    drop.title && drop.title !== drop.host
                      ? `${drop.title} — ${drop.url}`
                      : drop.url
                  )
                }
              >
                <Pin size={16} />
                <span>Pin to Board</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={Boolean(busyAction)}
                onClick={() =>
                  handleAddListItem(
                    'todo',
                    drop.title && drop.title !== drop.host ? `${drop.title} (${drop.host})` : drop.url
                  )
                }
              >
                <ListChecks size={16} />
                <span>Add to To-Do</span>
              </button>
              {safeHref && (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost"
                >
                  <ExternalLink size={16} />
                  <span>Open</span>
                </a>
              )}
            </div>
          </div>
        )}

        {/* 4. QUICK NOTE / LIST ITEM */}
        {drop.type === 'note' && (
          <div className="drop-body">
            <div className="drop-kind-tag">
              <StickyNote size={13} />
              <span>Quick Note</span>
            </div>
            <div className="drop-note-quote">{drop.text}</div>
            <div className="drop-primary-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
                onClick={() => handlePinNote(drop.text)}
              >
                <Pin size={16} />
                <span>Pin to Board</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={Boolean(busyAction)}
                onClick={() => handleAddListItem('grocery', drop.text)}
              >
                <ShoppingCart size={16} />
                <span>Shopping List</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={Boolean(busyAction)}
                onClick={() => handleAddListItem('todo', drop.text)}
              >
                <ListChecks size={16} />
                <span>To-Do List</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
