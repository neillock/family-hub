import React from 'react';

export function Toast({ toast }) {
  if (!toast) return null;
  return (
    <div className={toast.type === 'error' ? 'toast error' : 'toast'} role="status" aria-live="polite">
      {toast.message}
    </div>
  );
}
