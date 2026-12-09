import { useState } from 'react';
import { Laptop, RefreshCw } from 'lucide-react';
import { workerTaskStatus } from './componentUtils.jsx';
import { useDriveUser } from '../hooks/useDriveUser.js';
import { awaitsLongDownloadConfirmation, canActOnJob, filterWorkerTasks, jobNeedsRequesterDecision } from '../services/jobOwnership.js';

export function MacWorkerTasksPanel({ tasks = [], canonicalRecordCount = 0, onRetry, onReview, onRefresh }) {
  const user = useDriveUser();
  const [filter, setFilter] = useState('mine');
  const visibleTasks = filterWorkerTasks(tasks, user?.permissionId, filter);
  const queuedCount = visibleTasks.filter(task => task.workerJob?.status === 'queued').length;
  const activeCount = visibleTasks.filter(task => task.workerJob?.status === 'downloading').length;
  const reviewCount = visibleTasks.filter(task => task.workerJob?.status === 'needs-review').length;
  const attentionCount = visibleTasks.length - queuedCount - activeCount - reviewCount;

  return (
    <section className="mac-worker-tasks" aria-label="Mac worker tasks">
      <div className="mac-worker-tasks__header">
        <div>
          <Laptop size={20} />
          <div>
            <h2>Mac worker tasks</h2>
            <p>Canonical Drive queue · {canonicalRecordCount.toLocaleString()} record{canonicalRecordCount === 1 ? '' : 's'}</p>
          </div>
        </div>
        <button className="download-status-row__action" onClick={onRefresh} type="button">
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      <div role="group" aria-label="Filter download requests">
        <button className="download-status-row__action" type="button" aria-pressed={filter === 'mine'} onClick={() => setFilter('mine')}>Mine</button>
        <button className="download-status-row__action" type="button" aria-pressed={filter === 'everyone'} onClick={() => setFilter('everyone')}>Everyone</button>
      </div>

      <div className="mac-worker-tasks__metrics">
        <div><span>Remaining</span><strong>{visibleTasks.length.toLocaleString()}</strong></div>
        <div><span>Queued</span><strong>{queuedCount.toLocaleString()}</strong></div>
        <div><span>Active</span><strong>{activeCount.toLocaleString()}</strong></div>
        <div><span>Needs review</span><strong>{reviewCount.toLocaleString()}</strong></div>
        <div><span>Other attention</span><strong>{attentionCount.toLocaleString()}</strong></div>
      </div>

      <div className="mac-worker-tasks__list">
        {visibleTasks.length === 0 ? (
          <div className="download-status-empty">{tasks.length === 0 ? 'No remaining Mac worker tasks. The queue is caught up.' : 'No requests in this filter. Choose Everyone to see all tasks.'}</div>
        ) : visibleTasks.map(task => {
          const job = task.workerJob || {};
          const status = workerTaskStatus(job);
          const needsReview = job.status === 'needs-review';
          const needsConfirmation = awaitsLongDownloadConfirmation(job);
          const readOnly = jobNeedsRequesterDecision(job) && !canActOnJob(job, user?.permissionId);
          const retryable = ['failed', 'error', 'blocked'].includes(job.status) || (job.status === 'done' && !job.uploadedFileId);
          return (
            <div className="mac-worker-task" key={job.jobId || task.songKey}>
              <div className="mac-worker-task__status" data-tone={status.tone}>{status.label}</div>
              <div className="mac-worker-task__copy">
                <strong>{task.track || job.track || 'Untitled'}</strong>
                <span>{task.artist || job.artist || 'Unknown artist'}</span>
                {job.requester && <small>Requested by {job.requester.displayName || 'another user'}</small>}
                <small>{job.sourceFileId ? `Imported source${job.sourceFileName ? ` · ${job.sourceFileName}` : ''}` : 'yt-dlp source'}{job.expectedFilename ? ` · ${job.expectedFilename}` : ''}</small>
                {job.lastError && <small className="mac-worker-task__error">{job.lastError}</small>}
                {readOnly && <small>Only the requester can review, confirm, or cancel this request.</small>}
              </div>
              {(needsReview || needsConfirmation) && <button className="download-status-row__action" disabled={readOnly} onClick={() => { if (!readOnly) onReview?.(task); }} type="button">{needsReview ? 'Review sources' : 'Review long download'}</button>}
              {retryable && <button className="download-status-row__action" disabled={readOnly} onClick={() => { if (!readOnly) onRetry?.(task); }} type="button">Retry</button>}
            </div>
          );
        })}
      </div>
    </section>
  );
}
