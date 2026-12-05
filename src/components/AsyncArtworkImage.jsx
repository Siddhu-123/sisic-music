import { memo } from 'react';
import { useSongArtworkUrl } from '../hooks/useSongArtworkUrl.js';

const COVER_IMG_STYLE = { aspectRatio: '1 / 1', objectFit: 'cover' };

export const TileFaceArtwork = memo(function TileFaceArtwork({ song, cover, size = 300 }) {
  const { src, isDefaultCover, onError } = useSongArtworkUrl(song, { size, defaultCover: true });
  const bgClass = isDefaultCover ? 'tile-face__bg artwork-default-cover' : 'tile-face__bg';
  const coverClass = isDefaultCover ? 'tile-face__cover-img artwork-default-cover' : 'tile-face__cover-img';
  const coverAlt = isDefaultCover ? `${song?.track || 'Song'} cover placeholder` : `${song?.track || 'Song'} cover`;

  return (
    <>
      <div className="tile-face__backdrop" aria-hidden="true">
        <div className="tile-face__layer tile-face__layer--single">
          <img
            src={src}
            onError={isDefaultCover ? undefined : onError}
            alt=""
            className={bgClass}
            width={size}
            height={size}
            style={COVER_IMG_STYLE}
            loading="lazy"
            fetchPriority={isDefaultCover ? undefined : 'low'}
            decoding="async"
          />
          <span className="tile-face__vignette" />
        </div>
      </div>
      <div className="tile-face__cover">
        {cover ?? (
          <img
            src={src}
            onError={isDefaultCover ? undefined : onError}
            alt={coverAlt}
            className={coverClass}
            width={size}
            height={size}
            style={COVER_IMG_STYLE}
            loading="lazy"
            fetchPriority={isDefaultCover ? undefined : 'low'}
            decoding="async"
          />
        )}
      </div>
    </>
  );
});

export const AsyncArtworkImage = memo(function AsyncArtworkImage({
  song,
  className = '',
  fallbackSize = 24,
  alt = '',
  size = 300,
  sizes,
  priority = false,
  defaultCover = false,
}) {
  const { src, isDefaultCover, onError } = useSongArtworkUrl(song, { size, defaultCover });
  const hue = song?.track ? song.track.charCodeAt(0) % 360 : 200;

  if (src) {
    return (
      <img
        src={src}
        onError={isDefaultCover ? undefined : onError}
        alt={alt || `${song?.track || 'Song'} cover${isDefaultCover ? ' placeholder' : ''}`}
        className={isDefaultCover ? `${className} artwork-default-cover` : className}
        width={size}
        height={size}
        sizes={isDefaultCover ? undefined : sizes}
        style={COVER_IMG_STYLE}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority && !isDefaultCover ? 'high' : 'low'}
        decoding="async"
      />
    );
  }

  return (
    <div
      className={`${className} artwork-fallback`}
      role="img"
      aria-label={alt || `${song?.track || 'Song'} cover placeholder`}
      style={{
        aspectRatio: '1 / 1',
        background: `linear-gradient(135deg, hsl(${hue}, 70%, 35%), hsl(${(hue + 60) % 360}, 70%, 20%))`,
      }}
    >
      <span style={{ fontSize: `${fallbackSize}px` }}>♪</span>
    </div>
  );
});
