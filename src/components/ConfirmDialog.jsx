import { useId } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';

export function ConfirmDialog({ message, title = 'Are you sure?', action = 'Confirm', danger = false, onConfirm, onClose }) {
  const titleId = useId();
  const messageId = useId();
  const ref = useDialogFocus(true, onClose);
  return (
    <div className="modal-backdrop navigation-confirm" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={ref} className="modal-content navigation-confirm__dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={messageId} tabIndex={-1}>
        <div className="modal-header">
          <h2 id={titleId} className="modal-title">{title}</h2>
        </div>
        <p id={messageId} className="navigation-confirm__message">{message}</p>
        <div className="modal-footer navigation-confirm__actions">
          <button type="button" data-dialog-autofocus className="panel-action-btn" onClick={onClose}>Cancel</button>
          <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} onClick={onConfirm}>{action}</button>
        </div>
      </section>
    </div>
  );
}
