import { memo } from 'react';
import { useSongArtworkUrl } from '../hooks/useSongArtworkUrl.js';

const COVER_IMG_STYLE = { aspectRatio: '1 / 1', objectFit: 'cover' };

export const TileFaceArtwork = memo(function TileFaceArtwork({ song, cover, size = 300 }) {
  const { src, isDefaultCover, onError } = useSongArtworkUrl(song, { size });
  const image = {
    src,
    onError: isDefaultCover ? undefined : onError,
    width: size,
    height: size,
    style: COVER_IMG_STYLE,
    loading: 'lazy',
    fetchPriority: isDefaultCover ? undefined : 'low',
    decoding: 'async',
  };

  return (
    <>
      <div className="tile-face__backdrop" aria-hidden="true">
        <img {...image} alt="" className="tile-face__bg" />
      </div>
      <div className="tile-face__cover">
        {cover ?? (
          <img
            {...image}
            alt={`${song?.track || 'Song'} cover${isDefaultCover ? ' placeholder' : ''}`}
            className="tile-face__cover-img"
          />
        )}
      </div>
    </>
  );
});

export const AsyncArtworkImage = memo(function AsyncArtworkImage({
  song,
  className = '',
  alt,
  size = 300,
  sizes,
  priority = false,
}) {
  const { src, isDefaultCover, onError } = useSongArtworkUrl(song, { size });
  return (
    <img
      src={src}
      onError={isDefaultCover ? undefined : onError}
      alt={alt ?? `${song?.track || 'Song'} cover${isDefaultCover ? ' placeholder' : ''}`}
      className={className}
      width={size}
      height={size}
      sizes={isDefaultCover ? undefined : sizes}
      style={COVER_IMG_STYLE}
      loading={priority ? 'eager' : 'lazy'}
      fetchPriority={priority && !isDefaultCover ? 'high' : 'low'}
      decoding={priority ? 'sync' : 'async'}
    />
  );
});
