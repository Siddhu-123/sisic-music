import { useEffect, useState } from 'react';
import { displayTrackTitle } from '../services/titleClean.js';
import { fetchDiscover } from '../services/discover.js';
import { tellStory } from '../services/songStory.js';

const lookUp = song => fetchDiscover('details', {
  title: displayTrackTitle(song.track || ''), artist: song.artist || '', album: song.album || '',
  about: [song.sourceTitle, song.sourceUploader, song.filename].filter(Boolean).join(' ').slice(0, 300), seconds: Math.round(Number(song.sourceDuration || song.durationSeconds) || 0),
});

/** Catalogue facts for a song. `state`: loading, found, missing or failed. */
export function useCatalogue(song) {
  const [answer, setAnswer] = useState({});
  const [attempt, setAttempt] = useState(0);
  const key = song.songKey || song.track;
  useEffect(() => {
    let active = true;
    const save = next => { if (active) setAnswer(previous => ({ ...(previous.key === key ? previous : {}), key, ...next })); };
    save({ state: 'loading' });
    lookUp(song).then(found => {
      save(found.found ? { state: 'found', ...found } : { state: 'missing' });
      // Credits come from a slow, often busy source, so they join when they arrive and are left out when they don't.
      if (found.track?.isrc) return fetchDiscover('credits', { isrc: found.track.isrc }).then(save);
      return undefined;
    }).catch(() => { if (active) setAnswer(previous => (previous.state === 'found' && previous.key === key ? previous : { key, state: 'failed' })); });
    return () => { active = false; };
    // The song object is rebuilt on every library change; its key says when it is another song.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return [answer.key === key ? answer : { state: 'loading' }, () => setAttempt(count => count + 1)];
}

const splitNames = artist => (/^unknown artist$/i.test(artist || '') ? [] : String(artist || '').split(/\s*(?:,|&|;|\bfeat\.?\b|\bft\.?\b)\s*/i).filter(Boolean));

/** The real-life story from Wikipedia, asked once the catalogues have given the song's proper names. */
export function useStory(song, { state, track, album }) {
  const query = state === 'loading' ? '' : JSON.stringify({
    title: displayTrackTitle(track?.title || song.track || ''), album: song.album || album?.title || '',
    artists: [...new Set([...splitNames(song.artist), ...(track?.artists || [])])].slice(0, 6), year: Number(String(album?.released || track?.released || song.releaseDate || '').slice(0, 4)) || 0,
  });
  const [story, setStory] = useState({});
  useEffect(() => {
    if (!query) return undefined;
    let active = true;
    const show = part => { if (active) setStory({ query, ...part }); };
    tellStory(JSON.parse(query), show).catch(() => { if (active) setStory(previous => ({ ...(previous.query === query ? previous : { query }), failed: true })); });
    return () => { active = false; };
  }, [query]);
  return query && story.query === query ? story : {};
}
