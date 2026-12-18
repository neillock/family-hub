import React, { useMemo } from 'react';
import { Shield, Smartphone } from 'lucide-react';
import { generateQrMatrix } from '../utils/qr';
import { Modal } from './Modal';

export function QrCodeModal({ open, onClose }) {
  const adminUrl = useMemo(() => {
    if (typeof window === 'undefined') return 'http://familyhub.local:3456/?tab=settings';
    return `${window.location.origin}/?tab=settings`;
  }, []);

  const qr = useMemo(() => {
    if (!open) return null;
    try {
      return generateQrMatrix(adminUrl);
    } catch {
      return null;
    }
  }, [open, adminUrl]);

  const quiet = 4;
  const viewBoxSize = qr ? qr.size + quiet * 2 : 37;

  return (
    <Modal open={open} title="Phone Settings Admin" onClose={onClose}>
      <div className="qr-modal-body">
        <p className="secondary qr-modal-desc">
          Scan with your phone camera to open Settings &amp; manage Google Calendar, Photos, Lights, and Gemini limits.
        </p>

        {qr && (
          <div className="qr-frame" role="img" aria-label={`QR code for ${adminUrl}`}>
            <svg
              className="qr-svg"
              viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
              shapeRendering="crispEdges"
            >
              <rect x="0" y="0" width={viewBoxSize} height={viewBoxSize} fill="#ffffff" />
              {qr.grid.map((row, r) =>
                Array.from(row).map((bit, c) =>
                  bit ? (
                    <rect
                      key={`${r}-${c}`}
                      x={c + quiet}
                      y={r + quiet}
                      width="1"
                      height="1"
                      fill="#1c1814"
                    />
                  ) : null
                )
              )}
            </svg>
          </div>
        )}

        <div className="qr-url-box">
          <Smartphone size={16} />
          <code>{adminUrl}</code>
        </div>

        <div className="qr-security-note">
          <Shield size={15} />
          <span>Protected by Parent login (stays signed in on your phone for 90 days).</span>
        </div>
      </div>
    </Modal>
  );
}
