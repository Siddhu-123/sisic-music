import { displayTrackTitle } from '../services/titleClean.js';
import { useState } from 'react';
import { CheckCircle2, Clock3, ExternalLink, Play, RefreshCw, ShieldAlert, Square, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { formatDurationSeconds, getKnownDurationSeconds, MAX_DOWNLOAD_DURATION_SECONDS } from '../services/downloadPolicy.js';
import { toSafeHttpUrl } from '../services/outboundLinks.js';

function candidateUrl(candidate = {}) {
  const value = candidate.url || candidate.webpage_url || candidate.original_url || '';
  if (/^https?:\/\//i.test(String(value))) return toSafeHttpUrl(String(value));
  const videoId = candidate.videoId || candidate.id || value;
  return videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '';
}

function candidateVideoId(candidate = {}) {
  const direct = String(candidate.videoId || candidate.id || '').trim();
  if (/^[A-Za-z0-9_-]{6,}$/.test(direct)) return direct;
  const source = candidateUrl(candidate);
  try {
    const parsed = new URL(source);
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    const value = parsed.searchParams.get('v') || pathParts[pathParts.length - 1] || '';
    return /^[A-Za-z0-9_-]{6,}$/.test(value) ? value : '';
  } catch {
    return '';
  }
}

function candidateKey(candidate = {}) {
  return String(candidate.candidateId || candidateVideoId(candidate) || candidateUrl(candidate) || candidate.title || 'candidate');
}

function candidatePreviewUrl(candidate) {
  const videoId = candidateVideoId(candidate);
  if (!videoId) return '';
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&start=0&end=20`;
}

function candidateThumbnail(candidate) {
  if (candidate.thumbnail) return toSafeHttpUrl(String(candidate.thumbnail));
  const videoId = candidateVideoId(candidate);
  return videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg` : '';
}

function isYouTubeUrl(value) {
  try {
    const url = new URL(value);
    return ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'].includes(url.hostname.toLowerCase())
      && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch {
    return false;
  }
}

function candidateDuration(value) {
  const seconds = getKnownDurationSeconds({ duration: value });
  return seconds ? formatDurationSeconds(seconds) : '';
}

function candidateReason(candidate) {
  if (candidate.durationLimitExceeded) {
    return `This source is ${candidateDuration(candidate.duration)} long, over the ${formatDurationSeconds(MAX_DOWNLOAD_DURATION_SECONDS)} limit. Picking it approves the download.`;
  }
  if (candidate.selectionStatus === 'safety-filtered') {
    return 'This looked wrong to the automatic check. Play it before you pick it.';
  }
  return candidate.reason || 'Found by searching YouTube.';
}

const JOB_LABELS = {
  queued: 'Waiting for the Mac app', downloading: 'Downloading', done: 'Ready to play', error: 'Failed', failed: 'Failed',
  'needs-review': 'Needs a source', cancelled: 'Cancelled',
};
const QUALITY_LABELS = { approved: 'Approved', rejected: 'Rejected', 'needs-review': 'Not checked yet' };

export function SongReviewPanel({
  song,
  onClose,
  onApprove,
  onRetryStudio,
  onUseYoutubeLink,
  onSelectCandidate,
  onRejectCandidate,
  onTrashRequest,
  busy = false,
}) {
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [hoverPreviewId, setHoverPreviewId] = useState('');
  const [pinnedPreviewId, setPinnedPreviewId] = useState('');
  const [rejectedIds, setRejectedIds] = useState(() => new Set());
  const activePreviewId = pinnedPreviewId || hoverPreviewId;
  const sourceUrl = toSafeHttpUrl(song.sourceUrl || song.selectedSourceUrl || '');
  const job = song.downloadJob;
  const candidates = Array.isArray(job?.reviewCandidates)
    ? job.reviewCandidates
    : (Array.isArray(song.reviewCandidates) ? song.reviewCandidates : []);
  const visibleCandidates = candidates.filter(candidate => !rejectedIds.has(candidateKey(candidate)));
  const songDuration = getKnownDurationSeconds(song);
  const canTrashRequest = Boolean(onTrashRequest && job?.jobId && !['done', 'downloading', 'cancelled'].includes(job.status));
  const dialogRef = useDialogFocus(true, onClose, { canClose: !busy });

  const rejectCandidate = async candidate => {
    try {
      await onRejectCandidate?.(song, candidate);
      setRejectedIds(previous => new Set([...previous, candidateKey(candidate)]));
    } catch {
      // The parent reports the error; keep the candidate visible if persistence failed.
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={event => { if (!busy && event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="song-review-panel" role="dialog" aria-modal="true" aria-labelledby="song-review-title" tabIndex={-1}>
        <div className="panel-header">
          <div>
            <h2 id="song-review-title">{displayTrackTitle(song.track) || 'Choose a source'}</h2>
            <p className="song-review-panel__subtitle">{song.artist}{song.album ? ` · ${song.album}` : ''}</p>
          </div>
          <button type="button" data-dialog-autofocus className="icon-btn" onClick={() => { if (!busy) onClose(); }} disabled={busy} aria-label="Close source review"><X size={20} /></button>
        </div>

        <dl className="facts">
          <div><dt>Status</dt><dd>{JOB_LABELS[job?.status] || (song.driveFileId ? 'Ready to play' : 'Not requested')}</dd></div>
          {song.qualityStatus && <div><dt>Your check</dt><dd>{QUALITY_LABELS[song.qualityStatus] || song.qualityStatus}</dd></div>}
          <div><dt>Drive file</dt><dd>{song.filename || song.driveFileId || 'None yet'}</dd></div>
          {song.sourceTitle && <div><dt>Taken from</dt><dd>{song.sourceTitle}</dd></div>}
          {song.sourceUploader && <div><dt>Uploader</dt><dd>{song.sourceUploader}</dd></div>}
          {song.sourceSelectionMode && <div><dt>Chosen by</dt><dd>{/manual|user/i.test(song.sourceSelectionMode) ? 'You' : 'Automatic match'}</dd></div>}
          {songDuration && <div><dt>Length</dt><dd>{formatDurationSeconds(songDuration)}{songDuration > MAX_DOWNLOAD_DURATION_SECONDS ? ' (over 8 minutes)' : ''}</dd></div>}
          {sourceUrl && (
            <div><dt>Source</dt><dd><a href={sourceUrl} target="_blank" rel="noreferrer">Open it</a></dd></div>
          )}
        </dl>

        {job?.lastError && <p className="song-review-panel__error">{job.lastError}</p>}

        {candidates.length > 0 && (
          <section className="song-review-candidates" aria-labelledby="song-review-candidates-title">
            <div className="song-review-candidates__header">
              <div>
                <h3 id="song-review-candidates-title">Which one is the song?</h3>
                <p>Play the first 20 seconds of each, then pick. Your picks make later matches better.</p>
              </div>
            </div>

            {visibleCandidates.length === 0 ? (
              <div className="song-review-candidates__empty">You rejected every result shown. Search again or paste a YouTube link below.</div>
            ) : (
              <div className="song-review-candidates__list">
                {visibleCandidates.map(candidate => {
                  const key = candidateKey(candidate);
                  const previewUrl = candidatePreviewUrl(candidate);
                  const thumbnail = candidateThumbnail(candidate);
                  const isDurationFiltered = Boolean(candidate.durationLimitExceeded);
                  const isFiltered = candidate.selectionStatus === 'safety-filtered';
                  const isPinnedPreview = pinnedPreviewId === key;
                  const score = Number(candidate.score);
                  return (
                    <article className="song-review-candidate" key={key}>
                      <div
                        className="song-review-candidate__media"
                        tabIndex={previewUrl ? 0 : -1}
                        role={previewUrl ? 'button' : undefined}
                        aria-pressed={isPinnedPreview}
                        onMouseEnter={() => previewUrl && setHoverPreviewId(key)}
                        onMouseLeave={() => setHoverPreviewId('')}
                        onFocus={event => { if (event.target === event.currentTarget && previewUrl) setHoverPreviewId(key); }}
                        onBlur={() => setHoverPreviewId('')}
                        onClick={() => previewUrl && setPinnedPreviewId(current => (current === key ? '' : key))}
                        onKeyDown={event => {
                          if (previewUrl && (event.key === 'Enter' || event.key === ' ')) {
                            event.preventDefault();
                            setPinnedPreviewId(current => (current === key ? '' : key));
                          }
                        }}
                        aria-label={previewUrl ? `Preview ${candidate.title}` : undefined}
                      >
                        {activePreviewId === key && previewUrl ? (
                          <iframe
                            src={previewUrl}
                            title={`Preview of ${candidate.title}`}
                            allow="autoplay; encrypted-media; picture-in-picture"
                          />
                        ) : thumbnail ? (
                          <img src={thumbnail} alt={`Thumbnail for ${candidate.title}`} loading="lazy" />
                        ) : (
                          <div className="song-review-candidate__no-art">YouTube</div>
                        )}
                        <span className={`song-review-candidate__badge ${isFiltered || isDurationFiltered ? 'song-review-candidate__badge--filtered' : ''}`}>
                          {isDurationFiltered ? <Clock3 size={13} /> : isFiltered ? <ShieldAlert size={13} /> : <CheckCircle2 size={13} />}
                          {isDurationFiltered ? 'Over 8 minutes' : isFiltered ? 'Check this one' : 'Possible match'}
                        </span>
                      </div>
                      <div className="song-review-candidate__body">
                        <a
                          className="song-review-candidate__title"
                          href={candidateUrl(candidate)}
                          target="_blank"
                          rel="noreferrer"
                          onMouseEnter={() => previewUrl && setHoverPreviewId(key)}
                          onMouseLeave={() => setHoverPreviewId('')}
                        >
                          {candidate.title || 'Untitled YouTube result'}
                          <ExternalLink size={13} />
                        </a>
                        <div className="song-review-candidate__meta">
                          {candidate.uploader || candidate.channel || 'Unknown channel'}
                          {candidateDuration(candidate.duration) ? ` · ${candidateDuration(candidate.duration)}` : ''}
                          {Number.isFinite(score) && score > 0 ? ` · ${Math.round(Math.min(1, score) * 100)}% match` : ''}
                        </div>
                        <small>{candidateReason(candidate)}</small>
                        <div className="song-review-candidate__actions">
                          <button type="button" className="btn-primary" onClick={() => onSelectCandidate?.(song, candidate)} disabled={busy || !candidateUrl(candidate)}>
                            <CheckCircle2 size={15} /> Use this source
                          </button>
                          {previewUrl && (
                            <button
                              type="button"
                              className={`panel-action-btn song-review-candidate__preview-btn ${isPinnedPreview ? 'is-active' : ''}`}
                              aria-pressed={isPinnedPreview}
                              onClick={() => setPinnedPreviewId(current => (current === key ? '' : key))}
                            >
                              {isPinnedPreview ? <Square size={14} /> : <Play size={14} />}
                              <span>{isPinnedPreview ? 'Stop preview' : 'Preview 20s'}</span>
                            </button>
                          )}
                          <button type="button" className="panel-action-btn" onClick={() => rejectCandidate(candidate)} disabled={busy}>
                            <ThumbsDown size={15} /> Not this
                          </button>
                          <a className="song-review-candidate__open" href={candidateUrl(candidate)} target="_blank" rel="noreferrer">Open on YouTube</a>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        <div className="song-review-panel__actions">
          {song.driveFileId && (
            <button className="panel-action-btn" onClick={() => onApprove(song)} disabled={busy}>
              <ThumbsUp size={16} />
              <span>The current file is right</span>
            </button>
          )}
          <button className="panel-action-btn" onClick={() => onRetryStudio(song)} disabled={busy}>
            <RefreshCw size={16} />
            <span>{busy ? 'Sending…' : 'Search again'}</span>
          </button>
          {canTrashRequest && (
            <button className="panel-action-btn" onClick={() => onTrashRequest(song)} disabled={busy}>
              <Trash2 size={16} />
              <span>Remove this request</span>
            </button>
          )}
        </div>

        <div className="song-review-panel__link-form">
          <label htmlFor="replacement-youtube-url">Or paste a YouTube link</label>
          <div className="song-review-panel__link-row song-review-panel__youtube">
            <input
              id="replacement-youtube-url"
              type="url"
              placeholder="https://www.youtube.com/watch?v=..."
              value={youtubeUrl}
              onChange={event => setYoutubeUrl(event.target.value)}
              disabled={busy}
            />
            <button type="button" className="btn-primary" onClick={() => onUseYoutubeLink(song, youtubeUrl)} disabled={busy || !isYouTubeUrl(youtubeUrl.trim())}>
              {busy ? 'Replacing…' : 'Use link'}
            </button>
          </div>
          <small>The Mac app downloads it, uploads it to Drive, then removes the old file.</small>
        </div>
      </section>
    </div>
  );
}
