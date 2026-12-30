import { useEffect } from 'react';

export function ScreenshotModal({ screenshot, onClose }) {
  useEffect(() => {
    if (!screenshot) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [screenshot, onClose]);

  if (!screenshot) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-box">
        <div className="row-flex" style={{ justifyContent: 'space-between', marginBottom: '12px' }}>
          <strong>{screenshot.title}</strong>
          <button className="btn-secondary btn-sm" type="button" onClick={onClose}>
            Close
          </button>
        </div>
        <img
          src={`/api/screenshot?path=${encodeURIComponent(screenshot.path)}`}
          alt={screenshot.title}
        />
      </div>
    </div>
  );
}
