import React, { useEffect, useRef, useState } from 'react';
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

const SHELF_CARD_MIN = 172;

/**
 * A titled shelf of cards that never scrolls sideways: wide screens show one full row of whole
 * cards, phones the first `phoneLimit` in two columns, and "Show all" opens the rest in place.
 */
export function CompactShelf({ title, subtitle, action, items, renderItem, phoneLimit = 4, minCard = SHELF_CARD_MIN, className = 'shelf-grid', expandable = true, children }) {
  const compact = useCompactLayout();
  const [expanded, setExpanded] = useState(false);
  const [columns, setColumns] = useState(5);
  const gridRef = useRef(null);
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const gap = 20;
      setColumns(Math.max(2, Math.min(8, Math.floor((entry.contentRect.width + gap) / (minCard + gap)))));
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, [minCard]);
  const limit = compact ? phoneLimit : columns;
  const canExpand = expandable && items.length > limit;
  const shown = canExpand && !expanded ? items.slice(0, limit) : items;
  return (
    <section className="shelf">
      <header className="shelf__head">
        <div>
          {title && <h2>{title}</h2>}
          {subtitle && <p>{subtitle}</p>}
        </div>
        {action || (canExpand && (
          <button type="button" className="text-btn" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
            {expanded ? 'Show fewer' : `Show all ${items.length}`}
          </button>
        ))}
      </header>
      {children}
      <div ref={gridRef} className={className} style={compact ? undefined : { '--shelf-columns': columns }}>{shown.map(renderItem)}</div>
    </section>
  );
}
