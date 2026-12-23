import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  calculateColumnCount,
  computeVirtualSlice,
} from './virtualGridMath.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

// Keep in sync with .song-card.song-card--group25 (max-width: 300px; aspect-ratio: 300 / 336) in song-tiles.css.
const CSS_CARD_MAX_WIDTH = 300;
const CSS_CARD_ASPECT_RATIO = 336 / 300;

function computeCssRowHeight(containerWidth, columns, gap, fallbackRowHeight) {
  if (!containerWidth || containerWidth <= 0) return fallbackRowHeight;
  const safeCols = Math.max(1, columns);
  const safeGap = Math.max(0, gap);
  const trackWidth = (containerWidth - Math.max(0, safeCols - 1) * safeGap) / safeCols;
  const cardWidth = Math.min(CSS_CARD_MAX_WIDTH, Math.max(0, trackWidth));
  if (cardWidth <= 0) return fallbackRowHeight;
  return Math.round(cardWidth * CSS_CARD_ASPECT_RATIO);
}

function getScrollParent(node) {
  if (!node || typeof window === 'undefined') return null;
  let current = node.parentElement;
  while (current) {
    const { overflowY } = window.getComputedStyle(current);
    if (overflowY === 'auto' || overflowY === 'scroll') return current;
    current = current.parentElement;
  }
  return window;
}

export function VirtualSongGrid({
  songs = [],
  renderSong,
  keyExtractor = song => song?.songKey || song?.id || song?.driveFileId,
  className = 'songs-grid',
  minColumnWidth = 180,
  gap = 20,
  estimatedRowHeight = 282,
  overscanRows = 2,
  hasMore = false,
  onLoadMore,
  remainingCount = 0,
}) {
  const containerRef = useRef(null);
  const gridRef = useRef(null);
  const [layoutMetrics, setLayoutMetrics] = useState(() => ({
    containerWidth: 0,
    scrollTop: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
    containerTop: 0,
    tracks: null,
  }));
  const [pinnedIndex, setPinnedIndex] = useState(-1);
  const loadingMoreRef = useRef(false);

  // Attach ResizeObserver + scroll/resize listeners without synchronous layout reads on mount.
  // ResizeObserver delivers container width after browser layout with zero forced reflow.
  useIsomorphicLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return undefined;

    const scrollParent = getScrollParent(node);
    let rafId = null;

    const readMetrics = (widthOverride, tracks) => {
      const current = containerRef.current;
      if (!current) return;
      const width = widthOverride ?? (current.clientWidth || 0);
      const isWin = !scrollParent || scrollParent === window;
      const currentScrollTop = isWin ? window.scrollY || document.documentElement.scrollTop : scrollParent.scrollTop;
      const currentViewportHeight = isWin ? window.innerHeight : scrollParent.clientHeight;
      const nodeRect = current.getBoundingClientRect();
      const parentTop = isWin ? 0 : scrollParent.getBoundingClientRect().top;
      const relativeTop = nodeRect.top - parentTop + currentScrollTop;

      setLayoutMetrics(prev => {
        if (
          Math.abs(prev.containerWidth - width) < 1 &&
          Math.abs(prev.scrollTop - currentScrollTop) < 1 &&
          Math.abs(prev.viewportHeight - currentViewportHeight) < 1 &&
          Math.abs(prev.containerTop - relativeTop) < 1 &&
          (!tracks || (prev.tracks?.columns === tracks.columns && prev.tracks?.gap === tracks.gap))
        ) {
          return prev;
        }
        return {
          containerWidth: width,
          scrollTop: currentScrollTop,
          viewportHeight: currentViewportHeight,
          containerTop: relativeTop,
          tracks: tracks || prev.tracks,
        };
      });

      // Auto-paginate when scrolled near bottom; release lock only after load settles or timeout safety net
      if (hasMore && typeof onLoadMore === 'function' && !loadingMoreRef.current) {
        const scrollBottom = currentScrollTop + currentViewportHeight;
        const containerBottom = relativeTop + (current.offsetHeight || 0);
        if (scrollBottom >= containerBottom - 600) {
          loadingMoreRef.current = true;
          Promise.resolve(onLoadMore()).finally(() => {
            requestAnimationFrame(() => { loadingMoreRef.current = false; });
          });
        }
      }
    };

    const scheduleMetrics = (widthOverride) => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        readMetrics(widthOverride);
      });
    };

    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(entries => {
        const lastEntry = entries[entries.length - 1];
        const width = lastEntry?.contentRect?.width;
        if (!(width > 0)) return;
        // Phones and tablets set their own column count in CSS; layout is fresh here, so reading it is free.
        const style = gridRef.current && window.getComputedStyle(gridRef.current);
        const columns = style?.gridTemplateColumns?.split(' ').filter(track => track.endsWith('px')).length;
        readMetrics(width, columns ? { columns, gap: parseFloat(style.rowGap) || 0 } : null);
      });
      observer.observe(node);
    } else {
      scheduleMetrics();
    }

    const handleScroll = () => scheduleMetrics();
    if (scrollParent) scrollParent.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll, { passive: true });

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      if (scrollParent) scrollParent.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
    };
  }, [hasMore, onLoadMore]);

  // Keep focused card mounted even during rapid scrolling
  const handleFocusIn = useCallback(event => {
    const card = event.target.closest('.song-card');
    if (card && containerRef.current) {
      const allCards = containerRef.current.querySelectorAll('.song-card');
      const idx = Array.prototype.indexOf.call(allCards, card);
      if (idx >= 0) setPinnedIndex(idx);
    }
  }, []);

  const handleFocusOut = useCallback(() => {
    setPinnedIndex(-1);
  }, []);

  const { containerWidth, scrollTop, viewportHeight, containerTop, tracks } = layoutMetrics;
  const rowGap = tracks?.gap ?? gap;

  const columns = useMemo(() => {
    return tracks?.columns || calculateColumnCount(containerWidth, minColumnWidth, gap);
  }, [containerWidth, minColumnWidth, gap, tracks]);

  const cssRowHeight = useMemo(() => {
    return computeCssRowHeight(containerWidth, columns, rowGap, estimatedRowHeight);
  }, [containerWidth, columns, rowGap, estimatedRowHeight]);
  // The CSS estimate is exact for the standard card; other layouts (mobile, rails) are corrected by
  // one measurement after paint (not in a layout effect, so it never forces a synchronous reflow).
  const [measured, setMeasured] = useState(null);
  const hasSongs = songs.length > 0;
  useEffect(() => {
    if (!containerWidth) return undefined;
    const id = requestAnimationFrame(() => {
      const card = gridRef.current?.firstElementChild;
      const height = card ? Math.round(card.getBoundingClientRect().height) : 0;
      if (height > 100) setMeasured(prev => (prev && prev.width === containerWidth && Math.abs(prev.height - height) <= 4 ? prev : { width: containerWidth, height }));
    });
    return () => cancelAnimationFrame(id);
  }, [containerWidth, columns, hasSongs]);
  const rowHeight = measured && measured.width === containerWidth && Math.abs(measured.height - cssRowHeight) > 4 ? measured.height : cssRowHeight;

  const virtualSlice = useMemo(() => {
    return computeVirtualSlice({
      totalItems: songs.length,
      columns,
      rowHeight,
      gap: rowGap,
      scrollTop,
      viewportHeight,
      containerTop,
      overscanRows,
      pinnedIndex,
    });
  }, [songs.length, columns, rowHeight, rowGap, scrollTop, viewportHeight, containerTop, overscanRows, pinnedIndex]);

  const { startIndex, endIndex, totalHeight, topOffset } = virtualSlice;
  const visibleSongs = useMemo(() => {
    return songs.slice(startIndex, endIndex);
  }, [songs, startIndex, endIndex]);

  return (
    <div
      ref={containerRef}
      className="virtual-song-grid-container"
      style={{
        position: 'relative',
        width: '100%',
        minHeight: `${totalHeight}px`,
      }}
      onFocus={handleFocusIn}
      onBlur={handleFocusOut}
    >
      <div
        ref={gridRef}
        className={className}
        style={{
          transform: topOffset > 0 ? `translateY(${topOffset}px)` : undefined,
          willChange: 'transform',
        }}
      >
        {visibleSongs.map((song, i) => {
          const index = startIndex + i;
          return (
            <React.Fragment key={keyExtractor(song, index)}>
              {renderSong(song, index)}
            </React.Fragment>
          );
        })}
      </div>

      {hasMore && (
        <div style={{ marginTop: '24px', textAlign: 'center' }}>
          <button
            type="button"
            className="load-more-btn"
            onClick={onLoadMore}
          >
            Show more {remainingCount > 0 ? `(${remainingCount} remaining)` : ''}
          </button>
        </div>
      )}
    </div>
  );
}
