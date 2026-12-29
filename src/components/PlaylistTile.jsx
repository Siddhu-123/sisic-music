import { memo } from 'react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { TileFace } from './SongCard.jsx';
import { albumGroupKey } from '../services/libraryGroups.js';
import { countOf } from '../utils/format.js';
import { parseFiniteNumber } from '../services/matchCalibration.js';

export const PlaylistTile = memo(function PlaylistTile({ playlist, songs, onOpen, kind = 'Playlist' }) {
  const artSong = songs[0] || {
    songKey: playlist.playlistKey,
    track: playlist.name,
    artist: '',
  };
  const parsedCount = parseFiniteNumber(playlist.count);
  const count = parsedCount !== null
    ? parsedCount
    : (Array.isArray(playlist.songKeys) ? playlist.songKeys.length : null);
  const subtitle = count !== null ? countOf(count, 'song') : '';
  // Four songs of one album would show one cover four times.
  const albums = new Set(songs.slice(0, 4).map(song => { const key = albumGroupKey(song); return key && !key.includes('::') ? key : song.songKey; }));
  const cover = albums.size >= 4 ? (
    <div className="playlist-tile__mosaic">
      {songs.slice(0, 4).map(song => (
        <AsyncArtworkImage
          key={song.songKey}
          song={song}
          className="playlist-tile__mosaic-img"
          size={150}
          alt=""
        />
      ))}
    </div>
  ) : undefined;

  return (
    <button
      type="button"
      className="song-card song-card--group25 playlist-tile"
      onClick={onOpen}
      aria-label={`Open ${kind === 'Playlist' ? 'playlist' : kind === 'Artist' ? 'artist' : 'album'} ${playlist.name}`}
    >
      <div className="song-card__primary">
        <TileFace
          song={artSong}
          title={playlist.name}
          subtitle={subtitle}
          statusText={kind}
          cover={cover}
        />
      </div>
    </button>
  );
});
