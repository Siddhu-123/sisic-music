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
  ].map(([slot, label, key]) => ({ slot, label, action: handlers[key], disabled: !handlers[key] || (slot === 'artist' && !song.artist) || (slot === 'album' && !song.album) }));
}

export function songLinkProps(type, song, onNavigate) {
  return {
    className: 'song-metadata-link',
    href: buildRouteHash(metadataPath(type, song), undefined, typeof window === 'undefined' ? '' : window.location.hash),
    onPointerDown: event => event.stopPropagation(),
    onKeyDown: event => event.stopPropagation(),
    onClick: event => {
      event.stopPropagation();
      if (onNavigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
        event.preventDefault();
        onNavigate(song);
      }
    },
  };
}
