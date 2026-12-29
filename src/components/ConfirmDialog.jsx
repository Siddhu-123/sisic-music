import { useId } from 'react';
import { AlertTriangle } from 'lucide-react';
import { DialogHeader } from './Dialog.jsx';
import { closeOutside, useDialogFocus } from '../hooks/useDialogFocus.js';

/** The one question the app asks before something that matters. Cancel is chosen first, so a stray Enter changes nothing. */
export function ConfirmDialog({ message, title = 'Are you sure?', action = 'Confirm', danger = false, busy = false, error = '', onConfirm, onClose }) {
  const titleId = useId();
  const messageId = useId();
  const ref = useDialogFocus(true, onClose, { canClose: !busy });
  return (
    <div className="modal-backdrop confirm-backdrop" onMouseDown={closeOutside(busy ? null : onClose)}>
      <section ref={ref} className="modal-content confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={messageId} tabIndex={-1}>
        <DialogHeader title={title} titleId={titleId} />
        <p id={messageId} className="confirm-dialog__message">{message}</p>
        {error && <p className="confirm-dialog__error" role="alert"><AlertTriangle size={16} /> {error}</p>}
        <div className="modal-footer">
          <button type="button" data-dialog-autofocus className="panel-action-btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} onClick={onConfirm} disabled={busy}>{action}</button>
        </div>
      </section>
    </div>
  );
}
