import { displayTrackTitle } from '../services/titleClean.js';
import { allSongActions, songLinkProps } from './songActions.js';
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownToLine, Disc3, FolderOpen, ListMinus, LoaderCircle, UserRound } from 'lucide-react';
import { YOUTUBE_SONG, statusDetails } from './componentUtils.jsx';
import { TileFaceArtwork } from './AsyncArtworkImage.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import {
  getOfflineState,
  isOffline,
  offlineStateAfterError,
  offlineStatusDetails,
  sameOfflineState,
  subscribeOffline,
  toggleOfflineAction,
} from '../services/offlineService.js';
import '../song-tiles.css';
import nextGlyph from '../assets/song-tile/next-arrow.svg';
import playGlyph from '../assets/song-tile/play-arrow.svg';
import likeGlyph from '../assets/song-tile/like-glyph.svg';
import infoGlyph from '../assets/song-tile/info-glyph.svg';
import duplicateGlyph from '../assets/song-tile/duplicate-glyph.svg';
import reviewIcon from '../assets/song-tile/review.svg';
import playlistIcon from '../assets/song-tile/playlist.png';
import plusIcon from '../assets/song-tile/plus.png';
import similarIcon from '../assets/song-tile/sparkles.png';
import downloadIcon from '../assets/song-tile/download.png';
import deleteIcon from '../assets/song-tile/delete.png';

// Room for nine actions down the side, so Delete is always on screen without scrolling.
const MENU_HEIGHT = 520;
const ROW_SLOTS = ['next', 'play', 'queue', 'playlist', 'like', 'similar'];
// Without hover to reveal the labels, the buttons stand in a frame around the cover with a caption under each: six
// across the top, five down the right side, and the rest along the bottom. Nothing overlaps.
const TOUCH_MENU = '(hover: none), (max-width: 768px)';
const TOUCH_CELL = 66;
const CAPTIONS = { next: 'Next', queue: 'Queue', playlist: 'Playlist', similar: 'Similar', info: 'Info', artist: 'Artist', album: 'Album', 'playlist-remove': 'Remove', download: 'Get song', duplicate: 'Duplicate', offline: 'Offline' };
const frameCell = (index, count, inRow) => (inRow ? { gridColumn: 6 - (count - 1 - index), gridRow: 1 } : index < 5 ? { gridColumn: 6, gridRow: index + 2 } : { gridColumn: 6 - (count - 1 - index), gridRow: 7 });

function sameStringList(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return !a?.length && !b?.length;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSongForCard(prevSong, nextSong) {
  if (prevSong === nextSong) return true;
  if (!prevSong || !nextSong) return false;
  return (
    prevSong.songKey === nextSong.songKey
    && prevSong.id === nextSong.id
    && prevSong.track === nextSong.track
    && prevSong.artist === nextSong.artist
    && prevSong.album === nextSong.album
    && prevSong.genre === nextSong.genre
    && prevSong.coverArtUrl === nextSong.coverArtUrl
    && prevSong.artHue === nextSong.artHue
    && prevSong.driveFileId === nextSong.driveFileId
    && prevSong.videoUrl === nextSong.videoUrl
    && Boolean(prevSong.isDeleted) === Boolean(nextSong.isDeleted)
    && Boolean(prevSong.isDuplicate) === Boolean(nextSong.isDuplicate)
    && prevSong.status === nextSong.status
    && prevSong.syncStatus === nextSong.syncStatus
    && prevSong.embeddingStatus === nextSong.embeddingStatus
    && prevSong.playlistName === nextSong.playlistName
    && prevSong.description === nextSong.description
    && prevSong.lyrics === nextSong.lyrics
    && prevSong.releaseDate === nextSong.releaseDate
    && prevSong.durationSeconds === nextSong.durationSeconds
    && prevSong.downloadJob?.jobId === nextSong.downloadJob?.jobId
    && prevSong.downloadJob?.status === nextSong.downloadJob?.status
    && prevSong.downloadJob?.lastError === nextSong.downloadJob?.lastError
    && sameStringList(prevSong.playlistKeys, nextSong.playlistKeys)
    && sameStringList(prevSong.playlists, nextSong.playlists)
  );
}

function areSongCardPropsEqual(prev, next) {
  return (
    sameSongForCard(prev.song, next.song)
    && Boolean(prev.isLiked) === Boolean(next.isLiked)
    && Boolean(prev.isReadyLoose) === Boolean(next.isReadyLoose)
    && Boolean(prev.isCurrentSong) === Boolean(next.isCurrentSong)
    && Boolean(prev.isPlaying) === Boolean(next.isPlaying)
    && Boolean(prev.isDownloading) === Boolean(next.isDownloading)
    && (prev.activePlaylistName || '') === (next.activePlaylistName || '')
    && Boolean(prev.isSearch) === Boolean(next.isSearch)
    && prev.sourceType === next.sourceType
    && prev.sourceId === next.sourceId
    && prev.searchText === next.searchText
    && prev.songList === next.songList
    && prev.getSongList === next.getSongList
    && prev.onPlay === next.onPlay
    && prev.onPrepare === next.onPrepare
    && prev.onAddToQueue === next.onAddToQueue
    && prev.onPlayNext === next.onPlayNext
    && prev.onAddToPlaylist === next.onAddToPlaylist
    && prev.onRemoveFromPlaylist === next.onRemoveFromPlaylist
    && prev.onDeleteReady === next.onDeleteReady
    && prev.onMarkDuplicate === next.onMarkDuplicate
    && prev.onRestoreDuplicate === next.onRestoreDuplicate
    && prev.onReview === next.onReview
    && prev.onInfo === next.onInfo
    && prev.onMoreLikeThis === next.onMoreLikeThis
    && prev.onToggleLike === next.onToggleLike
    && prev.onGoToArtist === next.onGoToArtist
    && prev.onGoToAlbum === next.onGoToAlbum
    && prev.onGoToGenre === next.onGoToGenre
  );
}
const ACTION_GLYPHS = {
  play: playGlyph,
  next: nextGlyph,
  queue: playlistIcon,
  playlist: plusIcon,
  like: likeGlyph,
  similar: similarIcon,
  info: infoGlyph,
  download: downloadIcon,
  duplicate: duplicateGlyph,
  review: reviewIcon,
  delete: deleteIcon,
};
const ACTION_ICONS = { artist: UserRound, album: Disc3, 'playlist-remove': ListMinus, offline: ArrowDownToLine, restore: FolderOpen };

let reducedMotionQuery = null;
let reducedMotionMatches = false;
function getPrefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  if (!reducedMotionQuery) {
    reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionMatches = Boolean(reducedMotionQuery.matches);
    reducedMotionQuery.addEventListener?.('change', event => {
      reducedMotionMatches = Boolean(event.matches);
    });
  }
  return reducedMotionMatches;
}

export function TileFace({ song, statusText, statusTitle, title = displayTrackTitle(song.track), subtitle = song.artist, cover, children }) {
  return (
    <div className="tile-face">
      <TileFaceArtwork song={song} cover={cover} size={300} />
      {children}
      <div className="tile-face__meta">
        <p className="tile-face__title" title={title}>{title}</p>
        <div className="tile-face__subrow">
          <p className="tile-face__artist" title={subtitle}>{subtitle}</p>
          {statusText ? <p className="tile-face__status" title={statusTitle}>{statusText}</p> : null}
        </div>
      </div>
    </div>
  );
}

function SongCardMenu({
  song,
  statusText,
  statusTitle,
  menuId,
  menuOpen,
  menuPhase,
  menuPosition,
  cardRef,
  menuDialogRef,
  closeMenu,
  updateMenuPosition,
  runAction,
  playSong,
  onPlayNext,
  onAddToQueue,
  onAddToPlaylist,
  onRemoveFromPlaylist,
  activePlaylistName = '',
  onToggleLike,
  onMoreLikeThis,
  onInfo,
  onGoToArtist,
  onGoToAlbum,
  onPrepare,
  onMarkDuplicate,
  onRestoreDuplicate,
  onReview,
  onDeleteReady,
  isLiked,
  isDownloading,
  offlineUi,
  onToggleOffline,
}) {
  const positionFrameRef = useRef(null);
  // The finger that held the tile is still down when the menu opens; lifting it must not count as a tap.
  const pressedInsideRef = useRef(false);
  const menuRef = useDialogFocus(menuOpen, closeMenu, { canClose: menuOpen });

  useEffect(() => {
    menuDialogRef.current = menuRef;
    return () => { menuDialogRef.current = null; };
  }, [menuRef, menuDialogRef]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const handlePointerDownOutside = event => {
      if (!cardRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) closeMenu();
    };
    document.addEventListener('pointerdown', handlePointerDownOutside);
    // Back, or a link to another page: the tile this menu belongs to is gone.
    window.addEventListener('hashchange', closeMenu);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside);
      window.removeEventListener('hashchange', closeMenu);
    };
  }, [menuOpen, cardRef, menuRef, closeMenu]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const reposition = () => {
      window.cancelAnimationFrame(positionFrameRef.current);
      positionFrameRef.current = window.requestAnimationFrame(updateMenuPosition);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.cancelAnimationFrame(positionFrameRef.current);
    };
  }, [menuOpen, updateMenuPosition]);

  const handleMenuKeyDown = event => {
    const items = [...(menuRef.current?.querySelectorAll('[role="menuitem"]:not(:disabled)') || [])];
    if (!items.length) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement);
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (currentIndex + 1 + items.length) % items.length
          : (currentIndex - 1 + items.length) % items.length;
    items[nextIndex].focus();
  };

  const actionItems = allSongActions(song, {
    onPlay: playSong, onPlayNext, onAddToQueue, onAddToPlaylist, onToggleLike, onMoreLikeThis, onInfo, onGoToArtist, onGoToAlbum,
    onRemoveFromPlaylist, onPrepare, onToggleOffline, onMarkDuplicate, onRestoreDuplicate, onReview, onDelete: onDeleteReady,
  }, { isLiked, isDownloading, offline: offlineUi, playlistName: activePlaylistName }).map(item => ({ ...item, glyph: ACTION_GLYPHS[item.slot], Icon: ACTION_ICONS[item.slot] }));

  // Lit buttons are what the song already is; pressing one takes it back.
  const lit = { like: isLiked && 'Liked', offline: offlineUi.status === 'saved' && 'Saved' };
  const captionOf = ({ slot, label }) => lit[slot] || (slot === 'offline' && offlineUi.failed && 'Retry') || (slot === 'offline' && offlineUi.busy && label.replace('Saving ', '')) || CAPTIONS[slot] || label;

  const renderAction = (item, index, group) => {
    const Icon = item.Icon;
    return <button key={item.slot} type="button" role="menuitem" className={`song-prototype-action song-prototype-action--${item.slot}${item.danger ? ' is-danger' : ''}${lit[item.slot] ? ' is-lit' : ''}`} style={frameCell(index, group.length, ROW_SLOTS.includes(item.slot))} data-dialog-autofocus={item.slot === 'play' || undefined} onClick={event => runAction(event, item.action)} disabled={!menuOpen || item.disabled} aria-label={item.label} title={item.title || item.label}>
      <span className="song-prototype-action__icon">
        {item.glyph && <span className="song-prototype-action__glyph" style={{ '--glyph': `url("${item.glyph}")` }} aria-hidden="true" />}
        {Icon && <Icon className="song-prototype-action__restore" size={22} strokeWidth={2.5} aria-hidden="true" />}
      </span>
      <span className="song-prototype-action__label">{item.label}</span>
      <span className="song-prototype-action__caption" aria-hidden="true">{captionOf(item)}</span>
      {item.busy && <LoaderCircle className="song-prototype-spinner" size={18} aria-label="Downloading" />}
    </button>;
  };

  return createPortal(
    <div className={`song-prototype-portal is-${menuPhase}`} role="presentation" onPointerDownCapture={() => { pressedInsideRef.current = true; }} onClickCapture={event => { if (!pressedInsideRef.current && event.detail) event.stopPropagation(); }} style={menuPosition ? { '--menu-left': `${menuPosition.left}px`, '--menu-top': `${menuPosition.top}px`, '--menu-scale': menuPosition.scale } : undefined}>
      <div
        ref={menuRef}
        id={menuId}
        className="song-prototype-stage"
        role="menu"
        aria-label={`Actions for ${displayTrackTitle(song.track)}`}
        tabIndex={-1}
        onClick={event => event.stopPropagation()}
        onKeyDown={handleMenuKeyDown}
        onContextMenu={event => event.preventDefault()}
      >
        <div className="song-prototype-art" onClick={closeMenu}>
          <TileFace song={song} statusText={statusText} statusTitle={statusTitle} subtitle={<a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a>} />
        </div>
        <div className="song-prototype-actions" inert={!menuOpen}>
          <div className="song-prototype-actions__row">{actionItems.filter(item => ROW_SLOTS.includes(item.slot)).map(renderAction)}</div>
          <div className="song-prototype-actions__column">{actionItems.filter(item => !ROW_SLOTS.includes(item.slot)).map(renderAction)}</div>
        </div>
      </div>
      <button className="song-prototype-scrim" aria-label="Close actions" onClick={closeMenu} tabIndex={-1} />
    </div>,
    document.body,
  );
}

export const SongCard = memo(function SongCard({
  song,
  onPlay,
  songList,
  getSongList,
  isSearch,
  sourceType,
  sourceId,
  searchText,
  onPrepare,
  onAddToQueue,
  onPlayNext,
  onAddToPlaylist,
  onRemoveFromPlaylist,
  activePlaylistName = '',
  onDeleteReady,
  onMarkDuplicate,
  onRestoreDuplicate,
  onReview,
  onInfo,
  onDragToDrive,
  onMoreLikeThis,
  onToggleLike,
  onGoToArtist,
  onGoToAlbum,
  onGoToGenre,
  isLiked = false,
  isReadyLoose = false,
  isCurrentSong,
  isPlaying = false,
  isDownloading,
}) {
  const playSong = selected => onPlay(selected, getSongList ? getSongList() : songList, { isSearch, sourceType, sourceId, searchText });
  const [offlineState, setOfflineState] = useState(() => getOfflineState(song));
  useEffect(() => {
    let active = true;
    const apply = () => {
      const next = getOfflineState(song);
      if (active) setOfflineState(prev => (sameOfflineState(prev, next) ? prev : next));
      return next;
    };
    const refresh = (revalidateSaved = false) => {
      const next = apply();
      if ((next.status === 'idle' || (revalidateSaved && next.status === 'saved')) && song?.driveFileId) {
        isOffline(song).then(() => { if (active) apply(); }).catch(() => {});
      }
    };
    refresh(false);
    const unsubscribe = subscribeOffline(changedFileId => {
      if (changedFileId && changedFileId !== song?.driveFileId) return;
      refresh(true);
    });
    return () => { active = false; unsubscribe(); };
  }, [song]);
  const toggleOffline = async () => {
    try {
      await toggleOfflineAction(song, offlineState.status);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const next = offlineStateAfterError(song, error);
      setOfflineState(prev => (sameOfflineState(prev, next) ? prev : next));
    }
  };
  // Mouse only: on a touch screen holding a tile opens its menu, which has the same action.
  const canDragToDrive = Boolean(onDragToDrive && song.videoUrl && !song.driveFileId && window.matchMedia('(pointer: fine)').matches);
  const offlineUi = offlineStatusDetails(offlineState);
  const status = statusDetails(song);
  const statusText = [
    offlineUi.badgeText,
    status.label === 'Ready' ? '' : status.label,
    song.syncStatus && song.syncStatus !== 'done' ? `Sync ${song.syncStatus}` : '',
    song.embeddingStatus && song.embeddingStatus !== 'done' ? `Embedding ${song.embeddingStatus}` : '',
  ].filter(Boolean).join(' · ');
  const statusTitle = offlineUi.badgeTitle || song.downloadJob?.lastError || statusText;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuPhase, setMenuPhase] = useState('opening');
  const [menuPosition, setMenuPosition] = useState(null);
  const [dragOffset, setDragOffset] = useState(0);
  const menuId = useId();
  const cardRef = useRef(null);
  const triggerRef = useRef(null);
  const departingMenuRef = useRef(null);
  const menuDialogRef = useRef(null);
  const longPressTimerRef = useRef(null);
  const longPressTriggeredRef = useRef(false);
  const menuCloseTimerRef = useRef(null);
  const menuSettleTimerRef = useRef(null);
  const openingFramesRef = useRef([]);
  const menuOpenRef = useRef(false);
  const wasMenuMountedRef = useRef(false);
  const pointerRef = useRef({ active: false, startX: 0, offset: 0, swiped: false });

  const cancelOpeningFrames = useCallback(() => {
    openingFramesRef.current.forEach(frame => window.cancelAnimationFrame(frame));
    openingFramesRef.current = [];
  }, []);

  const closeMenu = useCallback(() => {
    if (!menuOpenRef.current) return;
    departingMenuRef.current = menuDialogRef.current?.current;
    menuOpenRef.current = false;
    setMenuOpen(false);
    cancelOpeningFrames();
    window.clearTimeout(menuSettleTimerRef.current);
    setMenuPhase('closing');
    window.clearTimeout(menuCloseTimerRef.current);
    // Figma: Variant3 -> Default is a 0.3s ease-out dissolve.
    menuCloseTimerRef.current = window.setTimeout(() => setMenuMounted(false), getPrefersReducedMotion() ? 0 : 300);
  }, [cancelOpeningFrames]);

  const clearLongPress = () => {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = null;
  };
  const runAction = (event, action) => {
    event.stopPropagation();
    if (!menuOpenRef.current) return;
    closeMenu();
    action?.(song);
  };

  const updateMenuPosition = useCallback(() => {
    if (!cardRef.current) return;
    const rect = cardRef.current.getBoundingClientRect();
    if (window.matchMedia(TOUCH_MENU).matches) {
      const height = TOUCH_CELL * 7;
      const scale = Math.min((window.innerWidth - 16) / 352, (window.innerHeight - 40) / height, 1);
      const middle = rect.left + (rect.width - (352 * scale)) / 2;
      setMenuPosition({
        left: window.innerWidth <= 768 ? (window.innerWidth - (352 * scale)) / 2 : Math.max(8, Math.min(middle, window.innerWidth - (352 * scale) - 8)),
        top: Math.max(12, Math.min(rect.top - (TOUCH_CELL * scale), window.innerHeight - (height * scale) - 28)),
        scale,
      });
      return;
    }
    const viewportScale = Math.min((window.innerWidth - 16) / 352, (window.innerHeight - 16) / MENU_HEIGHT, 1);
    const cardScale = Math.min(rect.width / 300, rect.height / 336, 1);
    const scale = Math.min(Math.max(cardScale, .84), viewportScale);
    const stageWidth = 352 * scale;
    const stageHeight = MENU_HEIGHT * scale;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - stageWidth - 8));
    const top = Math.max(8, Math.min(rect.top - 52 * scale, window.innerHeight - stageHeight - 8));
    setMenuPosition({ left, top, scale });
  }, []);

  const openMenu = useCallback(() => {
    window.clearTimeout(menuCloseTimerRef.current);
    window.clearTimeout(menuSettleTimerRef.current);
    cancelOpeningFrames();
    menuOpenRef.current = true;
    updateMenuPosition();
    setMenuMounted(true);
    setMenuOpen(true);
    setMenuPhase('opening');
    const firstFrame = window.requestAnimationFrame(() => {
      openingFramesRef.current = openingFramesRef.current.filter(frame => frame !== firstFrame);
      const secondFrame = window.requestAnimationFrame(() => {
        openingFramesRef.current = openingFramesRef.current.filter(frame => frame !== secondFrame);
        if (!menuOpenRef.current) return;
        setMenuPhase('open');
        // Figma: Variant2 -> Variant3 (buttons above the card) right after the 1.022s spring lands.
        menuSettleTimerRef.current = window.setTimeout(() => {
          if (menuOpenRef.current) setMenuPhase('settled');
        }, getPrefersReducedMotion() ? 0 : 1022);
      });
      openingFramesRef.current.push(secondFrame);
    });
    openingFramesRef.current.push(firstFrame);
  }, [cancelOpeningFrames, updateMenuPosition]);

  const handleCardContextMenu = event => {
    event.preventDefault();
    event.stopPropagation();
    openMenu();
  };

  const handleCardKeyDown = event => {
    if (event.defaultPrevented || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
    event.preventDefault();
    openMenu();
  };

  const handlePointerDown = (event) => {
    if (event.target.closest('a, button')) return;
    longPressTriggeredRef.current = false;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true;
      pointerRef.current.active = false;
      setDragOffset(0);
      openMenu();
    }, 480);
    pointerRef.current = { active: isReadyLoose, startX: event.clientX, startY: event.clientY, offset: 0, swiped: false };
  };

  const handlePointerMove = (event) => {
    if (Math.hypot(event.clientX - pointerRef.current.startX, event.clientY - pointerRef.current.startY) > 8) clearLongPress();
    if (!pointerRef.current.active) return;
    const offset = Math.max(-110, Math.min(110, event.clientX - pointerRef.current.startX));
    if (Math.abs(offset) > 8) pointerRef.current.swiped = true;
    pointerRef.current.offset = offset;
    setDragOffset(offset);
  };

  const handlePointerUp = () => {
    clearLongPress();
    if (longPressTriggeredRef.current) {
      pointerRef.current.active = false;
      setDragOffset(0);
      return;
    }
    if (!pointerRef.current.active) return;
    const offset = pointerRef.current.offset || dragOffset;
    pointerRef.current.active = false;
    setDragOffset(0);
    if (offset <= -72) onDeleteReady?.(song);
    if (offset >= 72) onAddToPlaylist?.(song);
  };

  useEffect(() => () => {
    clearLongPress();
    window.clearTimeout(menuCloseTimerRef.current);
    window.clearTimeout(menuSettleTimerRef.current);
    cancelOpeningFrames();
  }, [cancelOpeningFrames]);

  useEffect(() => {
    if (menuMounted) {
      wasMenuMountedRef.current = true;
      return undefined;
    }
    if (!wasMenuMountedRef.current) return undefined;
    wasMenuMountedRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      const activeElement = document.activeElement;
      const trigger = triggerRef.current;
      if (activeElement === document.body || !activeElement?.isConnected || activeElement === trigger || departingMenuRef.current?.contains(activeElement)) {
        trigger?.focus();
      }
      departingMenuRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [menuMounted]);


  return (
    <>
      <article
        ref={cardRef}
        className={`song-card song-card--group25 ${isCurrentSong ? 'song-card--active' : ''} ${isReadyLoose ? 'song-card--swipeable' : ''} ${menuOpen ? 'song-card--actions-open' : ''} ${menuMounted && menuPhase !== 'closing' ? 'song-card--prototype-hidden' : ''}`}
        style={isReadyLoose && dragOffset ? { transform: `translateX(${dragOffset}px)` } : undefined}
        draggable={canDragToDrive}
        onDragStart={canDragToDrive ? event => {
          event.dataTransfer.setData(YOUTUBE_SONG, song.songKey);
          event.dataTransfer.effectAllowed = 'copy';
          window.setTimeout(() => onDragToDrive({ song, over: false }));
        } : undefined}
        onDragEnd={canDragToDrive ? () => onDragToDrive(null) : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { clearLongPress(); pointerRef.current.active = false; pointerRef.current.swiped = true; setDragOffset(0); }}
        onContextMenu={handleCardContextMenu}
      >
      <div
        role="button"
        tabIndex={0}
        className="song-card__primary"
        ref={triggerRef}
        onClick={() => {
          if (pointerRef.current.swiped || longPressTriggeredRef.current) return;
          playSong(song);
        }}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          handleCardKeyDown(event);
          if (!event.defaultPrevented && ['Enter', ' '].includes(event.key)) { event.preventDefault(); playSong(song); }
        }}
        aria-label={`${song.isDeleted ? 'Get again:' : isCurrentSong ? 'Resume' : 'Play'} ${displayTrackTitle(song.track)} by ${song.artist}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
      >
        <TileFace song={song} statusText={statusText} statusTitle={statusTitle} subtitle={<>
          <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a>
          {song.album && <> · <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></>}
          {song.genre && <> · <a {...songLinkProps('genre', song, onGoToGenre)}>{song.genre}</a></>}
        </>}>
          {isCurrentSong && (
            <div className={`song-card__playing-bars ${isPlaying ? '' : 'song-card__playing-bars--paused'}`}><span /><span /><span /></div>
          )}
        </TileFace>
      </div>
      </article>
      {menuMounted && (
        <SongCardMenu
          song={song}
          statusText={statusText}
          statusTitle={statusTitle}
          menuId={menuId}
          menuOpen={menuOpen}
          menuPhase={menuPhase}
          menuPosition={menuPosition}
          cardRef={cardRef}
          menuDialogRef={menuDialogRef}
          closeMenu={closeMenu}
          updateMenuPosition={updateMenuPosition}
          runAction={runAction}
          playSong={playSong}
          onPlayNext={onPlayNext}
          onAddToQueue={onAddToQueue}
          onAddToPlaylist={onAddToPlaylist}
          onRemoveFromPlaylist={onRemoveFromPlaylist}
          activePlaylistName={activePlaylistName}
          onToggleLike={onToggleLike}
          onMoreLikeThis={onMoreLikeThis}
          onInfo={onInfo}
          onGoToArtist={onGoToArtist}
          onGoToAlbum={onGoToAlbum}
          onPrepare={onPrepare}
          onMarkDuplicate={onMarkDuplicate}
          onRestoreDuplicate={onRestoreDuplicate}
          onReview={onReview}
          onDeleteReady={onDeleteReady}
          isLiked={isLiked}
          isDownloading={isDownloading}
          offlineUi={offlineUi}
          onToggleOffline={toggleOffline}
        />
      )}
    </>
  );
}, areSongCardPropsEqual);
