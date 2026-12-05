import { useId } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';

export function ConfirmDialog({ message, onConfirm, onClose }) {
  const titleId = useId();
  const messageId = useId();
  const ref = useDialogFocus(true, onClose);
  return (
    <div className="modal-backdrop navigation-confirm" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={ref} className="navigation-confirm__dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={messageId} tabIndex={-1}>
        <h2 id={titleId}>Confirm action</h2>
        <p id={messageId}>{message}</p>
        <div className="navigation-confirm__actions">
          <button data-dialog-autofocus className="panel-action-btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" onClick={onConfirm}>Confirm</button>
        </div>
      </section>
    </div>
  );
}
