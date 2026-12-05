import React from 'react';

export function ToastContainer({ toasts, onDismiss }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-container" aria-live="polite">
      {toasts.map(t => (
        <div key={t.id} className="toast">
          <span className="toast__message">{t.message}</span>
          {t.actionLabel && t.onAction && (
            <button
              type="button"
              className="toast__action"
              onClick={() => {
                onDismiss?.(t.id);
                t.onAction();
              }}
            >
              {t.actionLabel}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
