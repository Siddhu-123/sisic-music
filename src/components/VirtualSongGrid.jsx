import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { showMore } from '../utils/format.js';
import {
  calculateColumnCount,
  computeVirtualSlice,
  mountedIndexes,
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
  const [focusedKey, setFocusedKey] = useState(null);
  const mounted = useRef([]);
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

  // The card with the keyboard stays mounted however far the list is scrolled, or the keyboard would lose its place.
  const handleFocusIn = useCallback(event => {
    const card = [...(gridRef.current?.children || [])].findIndex(item => item.contains(event.target));
    if (card >= 0) setFocusedKey(mounted.current[card] ?? null);
  }, []);

  // Going on inside the list, or to another window, is not leaving: a card let go now would take the next button with it.
  const handleFocusOut = useCallback(event => {
    if (!gridRef.current?.contains(event.relatedTarget) && document.hasFocus()) setFocusedKey(null);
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
    });
  }, [songs.length, columns, rowHeight, rowGap, scrollTop, viewportHeight, containerTop, overscanRows]);

  const { startIndex, endIndex, totalHeight, topOffset } = virtualSlice;
  const focusedIndex = useMemo(() => (focusedKey == null ? -1 : songs.findIndex((song, index) => keyExtractor(song, index) === focusedKey)), [songs, focusedKey, keyExtractor]);
  const indexes = mountedIndexes({ startIndex, endIndex }, focusedIndex, songs.length);
  const outside = indexes.filter(index => index < startIndex || index >= endIndex).join();

  // Outside the slice a card lies at its own place in the list, where the grid would have put it.
  useIsomorphicLayoutEffect(() => {
    mounted.current = indexes.map(index => keyExtractor(songs[index], index));
  });
  useIsomorphicLayoutEffect(() => {
    if (!outside || !gridRef.current) return undefined;
    const width = (containerWidth - ((columns - 1) * rowGap)) / columns;
    const all = [...gridRef.current.children], places = outside.split(',').map(Number), before = places.filter(index => index < startIndex).length;
    const cards = [...all.slice(0, before), ...all.slice(all.length - (places.length - before))];
    cards.forEach((card, i) => Object.assign(card.style, {
      position: 'absolute', width: `${width}px`, left: `${(places[i] % columns) * (width + rowGap)}px`,
      top: `${(Math.floor(places[i] / columns) * (rowHeight + rowGap)) - topOffset}px`,
    }));
    return () => cards.forEach(card => Object.assign(card.style, { position: '', width: '', left: '', top: '' }));
  }, [outside, startIndex, containerWidth, columns, rowGap, rowHeight, topOffset]);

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
        {indexes.map(index => {
          const song = songs[index];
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
            {remainingCount > 0 ? showMore(remainingCount) : 'Show more'}
          </button>
        </div>
      )}
    </div>
  );
}
