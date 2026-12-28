import { buildRouteHash, metadataPath } from '../hooks/useHashRoute.js';

// Common labels, order and availability for every song action surface.
export function songActions(song, handlers, isLiked = false) {
  return [
    ['play', 'Play', 'onPlay'],
    ['next', 'Play next', 'onPlayNext'],
    ['queue', 'Add to queue', 'onAddToQueue'],
    ['playlist', 'Add to playlist', 'onAddToPlaylist'],
    ['like', isLiked ? 'Unlike' : 'Like', 'onToggleLike'],
    ['similar', 'Similar songs', 'onMoreLikeThis'],
    ['info', 'Song info', 'onInfo'],
    ['artist', 'Go to artist', 'onGoToArtist'],
    ['album', 'Go to album', 'onGoToAlbum'],
  ].map(([slot, label, key]) => ({
    slot,
    label,
    action: handlers[key],
    disabled: !handlers[key] || (slot === 'artist' && !song?.artist) || (slot === 'album' && !song?.album),
  }));
}

/**
 * Everything that can be done with a song: the common actions, then what concerns its file. Tiles and the song menu both
 * show this list, so no place can miss one.
 */
export function allSongActions(song, handlers, { isLiked = false, isDownloading = false, offline = {}, playlistName = '' } = {}) {
  const { onRemoveFromPlaylist, onPrepare, onToggleOffline, onMarkDuplicate, onRestoreDuplicate, onReview, onDelete } = handlers;
  const deleted = Boolean(song.isDeleted), inDrive = Boolean(song.driveFileId) && !deleted;
  return [
    ...songActions(song, handlers, isLiked).filter(item => !(item.disabled && ['artist', 'album'].includes(item.slot)) && !(deleted && ['play', 'next', 'queue'].includes(item.slot))),
    onRemoveFromPlaylist && { slot: 'playlist-remove', label: playlistName ? `Remove from ${playlistName}` : 'Remove from playlist', action: onRemoveFromPlaylist, danger: true },
    onPrepare && !inDrive && { slot: 'download', label: deleted ? 'Get it again' : 'Save to Drive', action: onPrepare, disabled: isDownloading, busy: isDownloading },
    inDrive && { slot: 'offline', label: offline.actionLabel, title: (offline.failed && offline.badgeTitle) || offline.actionLabel, action: onToggleOffline, disabled: offline.busy, busy: offline.busy, danger: offline.failed },
    onMarkDuplicate && !onRestoreDuplicate && !deleted && { slot: 'duplicate', label: 'Mark as duplicate', action: onMarkDuplicate },
    onRestoreDuplicate && !deleted && { slot: 'restore', label: 'Restore', action: onRestoreDuplicate },
    onReview && { slot: 'review', label: 'Fix source', action: onReview },
    { slot: 'delete', label: 'Delete', action: onDelete, disabled: !inDrive, danger: true },
  ].filter(Boolean);
}

export function songLinkProps(type, song, onNavigate) {
  return {
    className: 'song-metadata-link',
    href: buildRouteHash(metadataPath(type, song)),
    onPointerDown: event => event.stopPropagation(),
    // Enter opens the link, not the tile around it. Other keys (Escape above all) must still reach the page.
    onKeyDown: event => { if (event.key === 'Enter') event.stopPropagation(); },
    onClick: event => {
      event.stopPropagation();
      if (onNavigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
        event.preventDefault();
        onNavigate(song);
      }
    },
  };
}
