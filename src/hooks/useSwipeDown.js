import { useEffect, useRef } from 'react';

// Places where a downward drag already means something: the record, sliders and scrolling lists.
const BUSY = '.turntable__top, .pitch, .deck-panel__words, .turnover, .sleeve, .putaway, .drawer-layer, input, [role="slider"], .expanded-player__lyrics, .playback-settings';
const CLOSE_AFTER = 110;

/** Touch: drag the full-screen page down from its top to close it. */
export function useSwipeDown(ref, active, onClose) {
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const page = ref.current;
    if (!active || !page) return undefined;
    let start = null;
    let offset = 0;
    const settle = () => {
      start = null;
      if (!offset) return;
      offset = 0;
      page.style.transition = 'transform .2s ease-out';
      page.style.transform = '';
    };
    const onStart = event => {
      start = event.touches.length === 1 && page.scrollTop <= 0 && !event.target.closest(BUSY)
        ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
      page.style.transition = '';
    };
    const onMove = event => {
      if (!start) return;
      const down = event.touches[0].clientY - start.y;
      const across = Math.abs(event.touches[0].clientX - start.x);
      if (!offset && (down < 8 || across > down)) {
        if (down < -8 || across > 8) start = null;
        return;
      }
      if (event.cancelable) event.preventDefault();
      offset = Math.max(0, down);
      page.style.transform = `translateY(${offset}px)`;
    };
    const onEnd = () => {
      if (offset > CLOSE_AFTER) onCloseRef.current?.();
      else settle();
      start = null;
    };
    page.addEventListener('touchstart', onStart, { passive: true });
    page.addEventListener('touchmove', onMove, { passive: false });
    page.addEventListener('touchend', onEnd);
    page.addEventListener('touchcancel', settle);
    return () => {
      page.removeEventListener('touchstart', onStart);
      page.removeEventListener('touchmove', onMove);
      page.removeEventListener('touchend', onEnd);
      page.removeEventListener('touchcancel', settle);
    };
  }, [ref, active]);
}
