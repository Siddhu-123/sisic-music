import { memo, useCallback, useEffect, useState } from 'react';
import { defaultCoverFor } from '../assets/default-covers/index.js';

const RESOLVED_CACHE_LIMIT = 256;
const resolvedArtworkCache = new Map();
let artworkServicePromise = null;

function loadArtworkService() {
  if (!artworkServicePromise) {
    artworkServicePromise = import('../services/artworkService.js');
  }
  return artworkServicePromise;
}

function rememberResolved(key, entry) {
  if (!key || !entry) return entry;
  resolvedArtworkCache.delete(key);
  resolvedArtworkCache.set(key, entry);
  while (resolvedArtworkCache.size > RESOLVED_CACHE_LIMIT) {
    resolvedArtworkCache.delete(resolvedArtworkCache.keys().next().value);
  }
  return entry;
}

function resizeArtworkUrl(url = '', size = 300) {
  if (!url || typeof url !== 'string' || url.startsWith('data:') || url.startsWith('blob:')) return url;
  const safeSize = Math.max(60, Math.round(Number(size) || 300));
  // Apple / iTunes: /600x600bb.jpg -> /240x240bb.jpg
  if (/\/\d+x\d+bb\./i.test(url)) {
    return url.replace(/\/\d+x\d+bb\./i, `/${safeSize}x${safeSize}bb.`);
  }
  // Google User Content / Drive thumbnail: =s600 or =w600-h600
  if (url.includes('googleusercontent.com') || url.includes('drive.google.com')) {
    if (/=s\d+/i.test(url)) {
      return url.replace(/=s\d+/i, `=s${safeSize}`);
    }
    if (/=w\d+-h\d+/i.test(url)) {
      return url.replace(/=w\d+-h\d+/i, `=w${safeSize}-h${safeSize}`);
    }
    if (url.includes('googleusercontent.com') && !url.includes('=')) {
      return `${url}=s${safeSize}`;
    }
  }
  return url;
}

function useResolvedArtwork(song, { size = 300, defaultCover = false } = {}) {
  const [fetchedArt, setFetchedArt] = useState(null);
  const [failedUrl, setFailedUrl] = useState('');
  const rawCover = song?.coverArtUrl || '';
  const idPart = song?.songKey || song?.id || '';
  const songKey = `${idPart}:${rawCover}`;
  const ownArt = defaultCover && String(rawCover).startsWith('data:image/svg+xml') ? '' : rawCover;
  const cached = songKey !== ':' ? resolvedArtworkCache.get(songKey) : null;
  const track = song?.track || '';
  const artist = song?.artist || '';
  const album = song?.album || '';

  useEffect(() => {
    if (!idPart && !track && !artist) return undefined;
    if (ownArt && !String(ownArt).startsWith('data:image/svg+xml')) return undefined;
    if (resolvedArtworkCache.has(songKey)) return undefined;
    let active = true;
    loadArtworkService()
      .then(({ getSongArtwork }) => getSongArtwork({
        songKey: song?.songKey || '',
        id: song?.id,
        track,
        artist,
        album,
        coverArtUrl: rawCover,
      }))
      .then(res => {
        if (!res?.coverArtUrl) return;
        const entry = { url: res.coverArtUrl, isProcedural: Boolean(res.isProcedural) };
        rememberResolved(songKey, entry);
        if (!active) return;
        if (defaultCover && entry.isProcedural) return;
        setFetchedArt({ key: songKey, url: entry.url });
      })
      .catch(() => {});
    return () => { active = false; };
  }, [songKey, idPart, ownArt, rawCover, track, artist, album, defaultCover, song?.songKey, song?.id]);

  const cachedUrl = cached && !(defaultCover && cached.isProcedural) ? cached.url : '';
  const resolvedUrl = (fetchedArt?.key === songKey ? fetchedArt.url : '') || cachedUrl || ownArt;
  const artUrl = resizeArtworkUrl(resolvedUrl, size);
  const hasRealArt = Boolean(artUrl && failedUrl !== artUrl);
  const onError = useCallback(() => {
    if (artUrl) setFailedUrl(artUrl);
  }, [artUrl]);

  return {
    artUrl: hasRealArt ? artUrl : '',
    defaultSrc: defaultCover ? defaultCoverFor(song) : '',
    onError,
  };
}

const BACKDROP_LEVELS = [0, 1, 2, 3];
const COVER_IMG_STYLE = { aspectRatio: '1 / 1', objectFit: 'cover' };

export const TileFaceArtwork = memo(function TileFaceArtwork({ song, cover, size = 300 }) {
  const { artUrl, defaultSrc, onError } = useResolvedArtwork(song, { size, defaultCover: true });
  const imgSrc = artUrl || defaultSrc;
  const isDefault = !artUrl;
  const bgClass = isDefault ? 'tile-face__bg artwork-default-cover' : 'tile-face__bg';
  const coverClass = isDefault ? 'tile-face__cover-img artwork-default-cover' : 'tile-face__cover-img';
  const coverAlt = isDefault ? `${song?.track || 'Song'} cover placeholder` : `${song?.track || 'Song'} cover`;

  return (
    <>
      <div className="tile-face__backdrop" aria-hidden="true">
        {BACKDROP_LEVELS.map(level => (
          <div key={level} className={`tile-face__layer tile-face__layer--${level}`}>
            <img
              src={imgSrc}
              onError={isDefault ? undefined : onError}
              alt=""
              className={bgClass}
              width={size}
              height={size}
              style={COVER_IMG_STYLE}
              loading="lazy"
              fetchPriority={isDefault ? undefined : 'low'}
              decoding="async"
            />
            <span className="tile-face__vignette" />
          </div>
        ))}
      </div>
      <div className="tile-face__cover">
        {cover ?? (
          <img
            src={imgSrc}
            onError={isDefault ? undefined : onError}
            alt={coverAlt}
            className={coverClass}
            width={size}
            height={size}
            style={COVER_IMG_STYLE}
            loading="lazy"
            fetchPriority={isDefault ? undefined : 'low'}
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
  const { artUrl, defaultSrc, onError } = useResolvedArtwork(song, { size, defaultCover });
  const hue = song?.track ? song.track.charCodeAt(0) % 360 : 200;

  if (artUrl) {
    return (
      <img
        src={artUrl}
        onError={onError}
        alt={alt || `${song?.track || 'Song'} cover`}
        className={className}
        width={size}
        height={size}
        sizes={sizes}
        style={{ aspectRatio: '1 / 1', objectFit: 'cover' }}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : 'low'}
        decoding="async"
      />
    );
  }

  if (defaultCover) {
    return (
      <img
        src={defaultSrc}
        alt={alt || `${song?.track || 'Song'} cover placeholder`}
        className={`${className} artwork-default-cover`}
        width={size}
        height={size}
        style={{ aspectRatio: '1 / 1', objectFit: 'cover' }}
        loading="lazy"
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
