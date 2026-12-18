import React, { useEffect, useRef, useState } from 'react';
import { Send, Smartphone, Upload, X } from 'lucide-react';
import { api } from '../api';

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read photo'));
    reader.readAsDataURL(file);
  });
}

export function QuickDropModal({ open, defaultTarget = 'all', onClose, onToast, onError }) {
  const [content, setContent] = useState('');
  const [sender, setSender] = useState(() => localStorage.getItem('fh_drop_sender') || 'iPhone');
  const [target, setTarget] = useState(defaultTarget || 'all');
  const [targets, setTargets] = useState([]);
  const [sending, setSending] = useState(false);
  const fileRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setTarget(defaultTarget || 'all');
    api
      .getDropTargets()
      .then((res) => {
        setTargets(Array.isArray(res?.targets) ? res.targets : []);
      })
      .catch(() => {
        setTargets([]);
      });
  }, [open, defaultTarget]);

  if (!open) return null;

  async function handleSendText(e) {
    e.preventDefault();
    if (!content.trim() || sending) return;
    setSending(true);
    try {
      localStorage.setItem('fh_drop_sender', sender.trim() || 'iPhone');
      const res = await api.sendQuickDrop({
        content: content.trim(),
        sender: sender.trim() || 'iPhone',
        target: target.trim() || 'all',
      });
      setContent('');
      onToast?.(`Beamed ${res.drop?.type || 'item'} to tablet!`);
      onClose?.();
    } catch (err) {
      onError?.(err.message || 'Could not send to Hub');
    } finally {
      setSending(false);
    }
  }

  async function handlePhotoPick(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 6 * 1024 * 1024) {
      onError?.('Photo must be under 6 MB');
      return;
    }
    setSending(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      localStorage.setItem('fh_drop_sender', sender.trim() || 'iPhone');
      await api.sendQuickDrop({
        photoDataUrl: dataUrl,
        title: file.name.replace(/\.[^.]+$/, ''),
        sender: sender.trim() || 'iPhone',
        target: target.trim() || 'all',
      });
      onToast?.('Photo beamed to Screensaver!');
      onClose?.();
    } catch (err) {
      onError?.(err.message || 'Could not upload photo');
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  return (
    <div className="drop-overlay" role="dialog" aria-modal="true" aria-label="Quick Drop to Tablet">
      <div className="drop-card">
        <div className="drop-card-head">
          <div className="drop-sender-pill">
            <Smartphone size={15} />
            <span>Quick Drop to Wall Tablet</span>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form className="drop-body" onSubmit={handleSendText}>
          <p className="desc" style={{ margin: 0 }}>
            Paste a <strong>Spotify link</strong>, <strong>web link</strong>, or <strong>quick note</strong> — or pick a <strong>photo</strong> to beam straight to the tablet.
          </p>

          <div className="form-row">
            <div className="form-field">
              <label htmlFor="qdrop-sender">Your Name</label>
              <input
                id="qdrop-sender"
                type="text"
                value={sender}
                onChange={(e) => setSender(e.target.value)}
                placeholder="e.g. Alex"
              />
            </div>
            <div className="form-field">
              <label htmlFor="qdrop-target">Target Tablet</label>
              <select
                id="qdrop-target"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="all">All Wall Tablets</option>
                {targets.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name}{t.model ? ` (${t.model})` : ''}
                  </option>
                ))}
                {target &&
                  target !== 'all' &&
                  !targets.some((t) => t.name === target) && (
                    <option value={target}>{target}</option>
                  )}
              </select>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="qdrop-content">Link or Note</label>
            <textarea
              id="qdrop-content"
              rows={3}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste a Spotify URL, recipe link, or note…"
            />
          </div>

          <div className="drop-primary-actions">
            <button type="submit" className="btn btn-primary" disabled={sending || !content.trim()}>
              <Send size={16} />
              <span>{sending ? 'Beaming…' : 'Send to Tablet'}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={sending}
              onClick={() => fileRef.current?.click()}
            >
              <Upload size={16} />
              <span>Beam Photo to Screensaver</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              style={{ display: 'none' }}
              onChange={handlePhotoPick}
            />
          </div>
        </form>
      </div>
    </div>
  );
}
