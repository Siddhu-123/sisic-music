import { displayTrackTitle } from '../services/titleClean.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Play, Plus, X, ListPlus } from 'lucide-react';
import { findSimilarSongs } from '../services/tasteEmbeddingService.js';
import { getSongKey } from '../songIdentity.js';
import { loadPreferredSongVectors, gemmaNeighbors } from '../services/gemmaVectors.js';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useSongMenu } from '../hooks/useSongMenu.js';

export function RecommendationsModal({ isOpen, onClose, targetSong, librarySongs = [], onPlaySong, onAddToQueue, onRecommendationShown }) {
  const dialogRef = useDialogFocus(Boolean(isOpen && targetSong), onClose);
  const songMenu = useSongMenu();
  const seedKey = targetSong ? (targetSong.songKey || getSongKey(targetSong)) : '';
  // Lookup result is tagged with its seed so a quick A -> B switch never shows or logs A's list for B.
  const [gemmaLookup, setGemmaLookup] = useState({ seedKey: '', recommendations: null });
  useEffect(() => {
    let cancelled = false;
    if (!seedKey) return () => { cancelled = true; };
    const songsByKey = new Map(librarySongs.map(song => [song.songKey || getSongKey(song), song]));
    loadPreferredSongVectors(seedKey).then(({ rows }) => {
      if (cancelled) return;
      if (!rows.some(row => row.songKey === seedKey)) { setGemmaLookup({ seedKey, recommendations: null }); return; }
      // Filter to library songs before taking the top 12 so the list is not short.
      const libraryRows = rows.filter(row => row.songKey === seedKey || songsByKey.has(row.songKey));
      const recommendations = gemmaNeighbors(seedKey, libraryRows, 12)
        .map(row => ({ ...songsByKey.get(row.songKey), similarityScore: row.similarityScore }));
      setGemmaLookup({ seedKey, recommendations });
    }).catch(() => { if (!cancelled) setGemmaLookup({ seedKey, recommendations: null }); });
    return () => { cancelled = true; };
  }, [seedKey, librarySongs]);
  const fallbackRecommendations = useMemo(() => {
    if (!targetSong) return [];
    return findSimilarSongs(targetSong, librarySongs, { limit: 12 });
  }, [targetSong, librarySongs]);
  const lookupSettled = gemmaLookup.seedKey === seedKey;
  const recommendations = (lookupSettled && gemmaLookup.recommendations) || fallbackRecommendations;
  // Until the vector lookup settles, an empty fallback means "still looking", not "nothing found".
  const lookingUp = !lookupSettled && recommendations.length === 0;
  const impressionKeys = recommendations.slice(0, 50).map(song => song.songKey || getSongKey(song)).join(',');
  const lastImpressionRef = useRef('');
  useEffect(() => {
    if (!isOpen || !seedKey || !lookupSettled) { if (!isOpen) lastImpressionRef.current = ''; return; }
    const signature = `${seedKey}|${impressionKeys}`;
    if (signature === lastImpressionRef.current) return;
    lastImpressionRef.current = signature;
    onRecommendationShown?.('recommendations-modal', impressionKeys ? impressionKeys.split(',') : [], seedKey);
  }, [isOpen, seedKey, lookupSettled, impressionKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isOpen || !targetSong) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal-content recommendations-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="recommendations-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
            <div>
              <h2 id="recommendations-title" className="modal-title">Similar songs</h2>
              <p className="modal-subtitle">
                {targetSong.track ? <>Closest to {displayTrackTitle(targetSong.track)}{targetSong.artist ? ` by ${targetSong.artist}` : ''}</> : 'Closest to the song you chose'}
              </p>
            </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close recommendations">
            <X size={20} />
          </button>
        </div>

        <div className="recommendations-list">
          {recommendations.length === 0 ? (
            lookingUp
              ? <div className="empty-state" role="status">Finding similar songs…</div>
              : <div className="empty-state">Nothing close to this one in your library yet.</div>
          ) : (
            recommendations.map((song) => {
              // Cosine similarity mapped directly; (s + 1) / 2 showed unrelated songs as a 50%+ match.
              // Missing score shows a dash, never a fake 0%. It is a similarity score, not a calibrated match rate.
              const score = Number(song.similarityScore);
              const similarLabel = song.similarityScore == null || !Number.isFinite(score)
                ? '—'
                : `${Math.round(Math.max(0, Math.min(1, score)) * 100)}%`;
              return (
                <div key={song.songKey} className="recommendation-card" {...songMenu.hold(song, () => { onPlaySong(song); onClose(); })}>
                  <AsyncArtworkImage song={song} size={96} sizes="48px" alt="" className="recommendation-card__art" />
                  <div className="recommendation-info">
                    <div className="recommendation-track">{displayTrackTitle(song.track)}</div>
                    <div className="recommendation-artist">{song.artist}</div>
                  </div>
                  <div className="recommendation-meta">
                    <span className="similarity-badge" title="How close the two songs sound, from 0 to 100">{similarLabel}{similarLabel !== '—' && <span> similar</span>}</span>
                    <div className="recommendation-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => { onAddToQueue(song); }}
                        aria-label={`Add ${displayTrackTitle(song.track)} to queue`}
                        title="Add to queue"
                      >
                        <Plus size={16} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn recommendation-card__play"
                        onClick={() => { onPlaySong(song); onClose(); }}
                        aria-label={`Play ${displayTrackTitle(song.track)}`}
                        title="Play song"
                      >
                        <Play size={16} fill="currentColor" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="panel-action-btn"
            onClick={() => {
              recommendations.forEach(s => onAddToQueue(s));
              onClose();
            }}
          >
            <ListPlus size={16} /> Add all to queue
          </button>
          <button type="button" className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
