import { useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';

export function DeletePlaylistModal({
  isOpen,
  playlist,
  onClose,
  onConfirm,
  isDeleting = false,
  error = '',
}) {
  const cancelBtnRef = useRef(null);
  const dialogRef = useDialogFocus(Boolean(isOpen && playlist), onClose, { canClose: !isDeleting });

  if (!isOpen || !playlist) return null;

  return (
    <div
      className="modal-backdrop delete-playlist-overlay"
      onClick={() => { if (!isDeleting) onClose(); }}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className="modal-content delete-playlist-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-playlist-title"
        aria-describedby="delete-playlist-desc"
        tabIndex={-1}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="delete-playlist-title" className="modal-title">Delete {playlist.name}?</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={isDeleting}
            aria-label="Close dialog"
          >
            <X size={20} />
          </button>
        </div>

        <div className="delete-playlist-body">
          <p id="delete-playlist-desc">The playlist goes for good. Its songs stay in your library.</p>
          {error && (
            <div className="delete-playlist-error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="panel-action-btn"
            data-dialog-autofocus
            onClick={onClose}
            disabled={isDeleting}
            autoFocus
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={() => onConfirm(playlist)}
            disabled={isDeleting}
          >
            {isDeleting ? 'Deleting…' : 'Delete playlist'}
          </button>
        </div>
      </div>
    </div>
  );
}
