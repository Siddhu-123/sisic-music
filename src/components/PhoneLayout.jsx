import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useCompactLayout } from '../hooks/useCompactLayout.js';

/** Bottom sheet for phones: a list that would not fit on screen opens here instead of sliding sideways. */
export function PhoneSheet({ open, title, onClose, children }) {
  const dialogRef = useDialogFocus(open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="phone-sheet-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="phone-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={event => event.stopPropagation()}>
        <header className="phone-sheet__header">
          <h2>{title}</h2>
          <button type="button" className="phone-sheet__close" onClick={onClose} aria-label={`Close ${title}`}><X size={18} /></button>
        </header>
        <div className="phone-sheet__body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * A shelf of cards: a sideways rail on wide screens; on phones a two-column grid
 * that shows the first `phoneLimit` items and a "Show all" button for the rest.
 */
export function CompactShelf({ items, renderItem, phoneLimit = 4, className = 'content-rail' }) {
  const compact = useCompactLayout();
  const [expanded, setExpanded] = useState(false);
  const canExpand = compact && items.length > phoneLimit;
  const shown = canExpand && !expanded ? items.slice(0, phoneLimit) : items;
  return (
    <>
      <div className={className}>{shown.map(renderItem)}</div>
      {canExpand && (
        <button type="button" className="shelf-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? 'Show less' : `Show all ${items.length}`}
        </button>
      )}
    </>
  );
}
