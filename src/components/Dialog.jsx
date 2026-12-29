import { useId } from 'react';
import { X } from 'lucide-react';
import { closeOutside, useDialogFocus } from '../hooks/useDialogFocus.js';

/** The bar at the top of every dialog and side panel: what it is, and the cross that closes it. */
export function DialogHeader({ title, titleId, subtitle, onClose, busy = false, closes = title }) {
  return (
    <header className="dialog-header">
      <div>
        <h2 id={titleId}>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {onClose && <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label={`Close ${closes.charAt(0).toLowerCase()}${closes.slice(1)}`} title="Close"><X size={20} /></button>}
    </header>
  );
}

/** A dialog in the middle of the page, or a sheet from the bottom on a phone. `busy` keeps it open until the work is done. */
export function Dialog({ title, subtitle, className = '', onClose, busy = false, children }) {
  const titleId = useId();
  const ref = useDialogFocus(true, onClose, { canClose: !busy });
  return (
    <div className="modal-backdrop" onMouseDown={closeOutside(busy ? null : onClose)}>
      <section ref={ref} className={`modal-content ${className}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <DialogHeader title={title} titleId={titleId} subtitle={subtitle} onClose={onClose} busy={busy} />
        {children}
      </section>
    </div>
  );
}

/** Stands where a dialog or side panel will be while its code loads. */
export function DialogLoading({ side = false }) {
  if (side) return <div className="queue-panel view-loading" role="status">Loading…</div>;
  return <div className="modal-backdrop"><div className="modal-content view-loading" role="status">Loading…</div></div>;
}
