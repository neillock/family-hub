import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Keyboard, X } from 'lucide-react';

function isTextInputElement(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag !== 'INPUT') return false;
  const type = String(el.type || 'text').toLowerCase();
  return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset'].includes(type);
}

export function Modal({
  open,
  title,
  onClose,
  large = false,
  headerAction = null,
  children,
}) {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const blurTimerRef = useRef(null);

  useEffect(() => {
    if (!open) {
      setKeyboardOpen(false);
      return undefined;
    }
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    };
  }, [open, onClose]);

  if (!open) return null;

  function handleFocusCapture(e) {
    if (!isTextInputElement(e.target)) return;
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    setKeyboardOpen(true);
    const target = e.target;
    setTimeout(() => {
      try {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {
        // Ignore
      }
    }, 180);
  }

  function handleBlurCapture(e) {
    if (!isTextInputElement(e.target)) return;
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => {
      if (!isTextInputElement(document.activeElement)) {
        setKeyboardOpen(false);
      }
    }, 150);
  }

  function dismissKeyboard() {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    setKeyboardOpen(false);
  }

  const panelClass = [
    'modal-panel',
    large ? 'modal-lg' : '',
    keyboardOpen ? 'modal-keyboard-open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const modalNode = (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={panelClass}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
      >
        <div className="modal-header">
          <h2 className="modal-title truncate">{title}</h2>
          <div className="modal-header-actions">
            {keyboardOpen && (
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={dismissKeyboard}
                aria-label="Hide keyboard"
                title="Hide keyboard"
              >
                <Keyboard size={16} />
                <span>Hide</span>
              </button>
            )}
            {headerAction}
            <button
              type="button"
              className="btn btn-subtle btn-icon"
              onClick={onClose}
              aria-label="Close dialog"
            >
              <X size={20} />
            </button>
          </div>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}

export function ConfirmModal({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}) {
  return (
    <Modal open={open} title={title} onClose={onCancel}>
      <p className="secondary">{message}</p>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className={danger ? 'btn btn-danger-solid' : 'btn btn-primary'}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
