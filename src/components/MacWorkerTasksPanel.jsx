import { useState } from 'react';
import { displayTrackTitle } from '../services/titleClean.js';
import { CheckCircle2, RefreshCw } from 'lucide-react';
import { countOf } from '../utils/format.js';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { friendlyJobError, workerTaskStatus } from './componentUtils.jsx';
import { useDriveUser } from '../hooks/useDriveUser.js';
import { awaitsLongDownloadConfirmation, canActOnJob, filterWorkerTasks, jobNeedsRequesterDecision } from '../services/jobOwnership.js';

export function MacWorkerTasksPanel({ tasks = [], playableSongs = [], onOpenReadySong, canonicalRecordCount = null, onRetry, onReview, onRefresh }) {
  const user = useDriveUser();
  const [filter, setFilter] = useState('mine');
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => { setRefreshing(true); try { await onRefresh?.(); } finally { setRefreshing(false); } };
  const visibleTasks = filterWorkerTasks(tasks, user?.permissionId, filter);
  const queuedCount = visibleTasks.filter(task => task.workerJob?.status === 'queued').length;
  const activeCount = visibleTasks.filter(task => task.workerJob?.status === 'downloading').length;
  const reviewCount = visibleTasks.filter(task => task.workerJob?.status === 'needs-review').length;
  const attentionCount = visibleTasks.length - queuedCount - activeCount - reviewCount;
  const summary = [
    activeCount && `${activeCount.toLocaleString()} downloading`,
    queuedCount && `${queuedCount.toLocaleString()} queued`,
    reviewCount && `${reviewCount.toLocaleString()} need a source`,
    attentionCount && `${attentionCount.toLocaleString()} stopped`,
  ].filter(Boolean).join(', ');

  return (
    <section className="block" aria-label="Mac worker tasks">
      <header className="block__head block__head--requests">
        <div>
          <h2>Requests</h2>
          <p>
            {summary ? `${summary}.` : 'Nothing waiting.'}
            {Number.isFinite(canonicalRecordCount) && ` ${countOf(canonicalRecordCount, 'song')} requested so far.`}
          </p>
        </div>
        <div className="button-row">
          <div className="segmented" role="group" aria-label="Filter download requests">
            <button type="button" aria-pressed={filter === 'mine'} onClick={() => setFilter('mine')}>Mine</button>
            <button type="button" aria-pressed={filter === 'everyone'} onClick={() => setFilter('everyone')}>Everyone</button>
          </div>
          <button type="button" className="icon-btn" onClick={refresh} disabled={refreshing} aria-label="Refresh requests" title="Refresh"><RefreshCw size={20} className={refreshing ? 'is-spinning' : undefined} /></button>
        </div>
      </header>

      <div className="task-list">
        {visibleTasks.length === 0 ? (
          <div className="empty-state is-short"><CheckCircle2 size={40} /><h3>{tasks.length === 0 ? 'All caught up' : 'None of these are yours'}</h3>{tasks.length > 0 && <p>Choose Everyone to see them all.</p>}</div>
        ) : visibleTasks.map(task => {
          const job = task.workerJob || {};
          const readySong = playableSongs.find(song => song.songKey === task.songKey) || (task.driveFileId ? task : null);
          const status = workerTaskStatus(job);
          const needsReview = job.status === 'needs-review';
          const needsConfirmation = awaitsLongDownloadConfirmation(job);
          const readOnly = jobNeedsRequesterDecision(job) && !canActOnJob(job, user?.permissionId);
          const retryable = ['failed', 'error', 'blocked'].includes(job.status) || (job.status === 'done' && !job.uploadedFileId);
          return (
            <article className="task-row" key={job.jobId || task.songKey}>
              <AsyncArtworkImage song={task.track ? task : { ...task, track: job.track, artist: job.artist }} size={96} alt="" className="task-row__art" />
              <div className="task-row__copy">
                <strong>{displayTrackTitle(task.track || job.track) || 'Untitled'}</strong>
                <span>{task.artist || job.artist || 'Unknown artist'}{job.requester ? `, asked for by ${job.requester.displayName || 'someone else'}` : ''}</span>
                {job.sourceFileId && <small>From your file{job.sourceFileName ? ` ${job.sourceFileName}` : ''}</small>}
                {job.lastError && <small className="task-row__error">{friendlyJobError(job.lastError)}</small>}
                {readOnly && <small>Only the person who asked can decide this one.</small>}
              </div>
              <span className="task-row__status" data-tone={status.tone}>{status.label}</span>
              <div className="task-row__actions">
              {readySong && <a className="panel-action-btn" href={`#/ready?panel=info&info-songKey=${encodeURIComponent(readySong.songKey)}`} onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onOpenReadySong?.(readySong); } }}>Open song</a>}
              {(needsReview || needsConfirmation) && <button className="panel-action-btn" disabled={readOnly} onClick={() => { if (!readOnly) onReview?.(task); }} type="button">{needsReview ? 'Choose a source' : 'Check length'}</button>}
              {retryable && <button className="panel-action-btn" disabled={readOnly} onClick={() => { if (!readOnly) onRetry?.(task); }} type="button">Try again</button>}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
