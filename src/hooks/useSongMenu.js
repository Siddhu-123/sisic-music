import { createContext, useContext, useEffect, useRef } from 'react';

/** Opens the song menu: (song, play). `play` is what Play does there; null for the song that already plays. */
export const SongMenuContext = createContext(null);

const HOLD_MS = 480; // as on the tiles

/** `hold(song, play)` gives a row the tiles' ways to the menu: hold, right-click, or the menu key. `onOpen` runs first. */
export function useSongMenu({ onOpen } = {}) {
  const openMenu = useContext(SongMenuContext);
  const open = openMenu && ((song, play) => { onOpen?.(); openMenu(song, play); });
  const press = useRef({});
  useEffect(() => () => clearTimeout(press.current.timer), []);
  const stop = () => clearTimeout(press.current.timer);
  const hold = (song, play) => (open ? {
    onPointerDown: event => {
      stop();
      press.current = { x: event.clientX, y: event.clientY, held: false };
      if (event.button) return;
      const now = press.current;
      now.timer = setTimeout(() => { now.held = true; open(song, play); }, HOLD_MS);
    },
    onPointerMove: event => { if (Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) stop(); },
    onPointerUp: stop,
    onPointerCancel: stop,
    // The click at the end of a hold is no tap. Clicks from the keyboard have no detail.
    onClickCapture: event => {
      if (!press.current.held || !event.detail) return;
      press.current.held = false;
      event.preventDefault();
      event.stopPropagation();
    },
    // Android sends this for a hold as well.
    onContextMenu: event => {
      event.preventDefault();
      event.stopPropagation();
      stop();
      if (press.current.held) return;
      press.current.held = event.button !== 2;
      open(song, play);
    },
    onKeyDown: event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      open(song, play);
    },
  } : {});
  return { open, hold };
}
