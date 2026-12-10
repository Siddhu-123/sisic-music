import { exceedsDownloadDuration } from './downloadPolicy.js';

export function canActOnJob(job, permissionId) {
  if (job?.requester == null) return true;
  return Boolean(permissionId && job.requester.permissionId === permissionId);
}

export function awaitsLongDownloadConfirmation(job = {}) {
  return !job.allowLongDownload
    && !['done', 'downloading', 'cancelled'].includes(job.status)
    && Boolean(job.durationLimitExceeded || exceedsDownloadDuration(job));
}

export function jobNeedsRequesterDecision(job = {}) {
  return job.status === 'needs-review' || awaitsLongDownloadConfirmation(job);
}

// Include legacy jobs in Mine so either user can resolve them.
export function filterWorkerTasks(tasks, permissionId, filter = 'mine') {
  return filter === 'everyone' ? tasks : tasks.filter(task => canActOnJob(task.workerJob, permissionId));
}
