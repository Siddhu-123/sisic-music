import { useEffect, useState } from 'react';
import { usePackCover } from '../services/covers.js';
import { sleeveFor } from '../services/sleeves.js';

export function resizeArtworkUrl(url = '', size = 300) {
  if (!url || typeof url !== 'string' || url.startsWith('data:') || url.startsWith('blob:')) return url;
  const safeSize = Math.max(60, Math.round(Number(size) || 300));
  if (/\/\d+x\d+bb\./i.test(url)) {
    return url.replace(/\/\d+x\d+bb\./i, `/${safeSize}x${safeSize}bb.`);
  }
  // The same picture as WebP is about a third smaller.
  if (url.includes('.dzcdn.net/')) return url.replace(/\/\d+x\d+-/, `/${safeSize}x${safeSize}-`).replace(/\.jpg$/, '.webp');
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

/**
 * Resolve a song's artwork URL once per consumer; songs without a cover get their printed sleeve.
 */
export function useSongArtworkUrl(song, { size = 300 } = {}) {
  const [fetchedArt, setFetchedArt] = useState(null);
  const [failedUrl, setFailedUrl] = useState('');
  const packCover = usePackCover(song);
  const songKey = `${song?.songKey || song?.id || ''}:${song?.coverArtUrl || ''}`;

  useEffect(() => {
    let active = true;
    if (!song || packCover) return undefined;
    import('../services/artworkService.js')
      .then(({ getSongArtwork }) => getSongArtwork(song))
      .then(res => {
        if (!active || !res?.coverArtUrl) return;
        if (res.isProcedural) return;
        setFetchedArt({ key: songKey, url: res.coverArtUrl });
      })
      .catch(() => {});
    return () => { active = false; };
  }, [packCover, song, songKey]);

  const ownArt = String(song?.coverArtUrl || '').startsWith('data:image/svg+xml') ? '' : song?.coverArtUrl;
  const candidateUrl = resizeArtworkUrl(packCover || (fetchedArt?.key === songKey ? fetchedArt.url : '') || ownArt, size);
  const activeUrl = candidateUrl && failedUrl !== candidateUrl ? candidateUrl : '';
  const src = activeUrl || sleeveFor(song).url;
  const isDefaultCover = !activeUrl;

  return {
    src,
    isDefaultCover,
    onError: () => {
      if (candidateUrl) setFailedUrl(candidateUrl);
    },
  };
}
