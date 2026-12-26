import { useCallback, useLayoutEffect, useRef } from 'react';

const SETTLE_MS = 600; // a long list needs a moment until it is as tall as it was
let visits = 0;

/** The number of this visit to `path`, kept in the browser's history entry. `known` = we came back to it. */
export function visitOf(history, path) {
  const known = history.state?.sisicVisit;
  if (known?.path === path) return { id: known.id, known: true };
  const id = `${Date.now()}-${visits += 1}`;
  history.replaceState({ ...history.state, sisicVisit: { path, id } }, '');
  return { id, known: false };
}

/** For the box a page scrolls in: a page opens at its top, going back to one it lies where it was left. What a new `query` finds starts at the top. */
export function useScrollPlace(path, query = '') {
  const ref = useRef(null);
  const places = useRef(new Map());
  const visit = useRef('');
  const shown = useRef(null);
  const onScroll = useCallback(event => { if (event.target === event.currentTarget) places.current.set(visit.current, event.target.scrollTop); }, []);

  useLayoutEffect(() => {
    const box = ref.current;
    const { id } = visitOf(window.history, path);
    const top = shown.current === path ? 0 : places.current.get(id) || 0; // on the page already shown only the query changed
    visit.current = id;
    shown.current = path;
    if (!box) return undefined;
    box.scrollTop = top;
    if (!top) return undefined;
    let frame = 0;
    const until = performance.now() + SETTLE_MS;
    const stop = () => { cancelAnimationFrame(frame); box.removeEventListener('pointerdown', stop); box.removeEventListener('wheel', stop); };
    const settle = () => {
      if (Math.abs(box.scrollTop - top) > 1) box.scrollTop = top;
      if (performance.now() < until) frame = requestAnimationFrame(settle); else stop();
    };
    box.addEventListener('pointerdown', stop, { passive: true });
    box.addEventListener('wheel', stop, { passive: true });
    frame = requestAnimationFrame(settle);
    return stop;
  }, [path, query]);

  return { ref, onScroll };
}
